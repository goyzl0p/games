// Client for the game: screens, forms, network messages and host role.

import {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  createSupabase,
} from "../shared/supabase.js";
import { initTheme } from "../shared/theme.js";
import { Room } from "./net.js";
import { Host, GAME, itemLabel, teamLabel, roleLabel } from "./rules.js";

const $ = (id) => document.getElementById(id);

const HOST_GRACE_MS = 10000;
const HOST_LEFT_GRACE_MS = 400;

let supabase = null;
let net = null;
let host = null;
let game = null;
let presence = [];
let packs = [];
let packMap = new Map();
let packsError = "";
let roomCode = "";
let connStatus = "connecting";
let mySecret = null;
let clockOffset = 0;
let hostMissingSince = null;
let roomFull = false;
let roomNotFound = false;
let joinStartedAt = 0;
let lastActionKey = "";
let starting = false;
let errorTimer = null;
let historyKey = "";
let pendingRestore = null;
let restoreTimer = null;

const hadTabSession = (() => {
  try {
    return !!sessionStorage.getItem("associations:pid");
  } catch {
    return false;
  }
})();

const me = {
  id: readSession("associations:pid", makeId),
  name: readSession("associations:name", () => localStorage.getItem("associations:name") || ""),
  joinedAt: Number(readSession("associations:joinedAt", () => String(Date.now()))) || Date.now(),
};

// --- small helpers ---

function readSession(key, make) {
  try {
    let value = sessionStorage.getItem(key);
    if (!value) {
      value = make();
      sessionStorage.setItem(key, value);
    }
    return value;
  } catch {
    return make();
  }
}

function writeSession(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {}
}

function makeId() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  return "p" + Math.random().toString(36).slice(2, 12);
}

function makeCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint32Array(5);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return code;
}

function normalizeCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
}

function byJoin(a, b) {
  return (
    (a.joinedAt || 0) - (b.joinedAt || 0) ||
    String(a.id).localeCompare(String(b.id))
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scoreOf(g, team) {
  return Number(g?.scores?.[team] ?? g?.scores?.[String(team)] ?? 0) || 0;
}

function memberMe(g = game) {
  return g?.players?.find((player) => player.id === me.id) || null;
}

function isMasterMe() {
  const member = memberMe();
  return !!member && member.role === "master" && !!member.team;
}

function canInteract() {
  return !!game && connStatus === "online" && !roomFull && !roomNotFound;
}

function seatIn(g, team, role) {
  return g?.players?.find((player) => player.team === team && player.role === role) || null;
}

function allSeatsFilled(g) {
  return [
    [1, "master"],
    [1, "ally"],
    [2, "master"],
    [2, "ally"],
  ].every(([team, role]) => !!seatIn(g, team, role));
}

function allSeatedOnline(g) {
  return [
    [1, "master"],
    [1, "ally"],
    [2, "master"],
    [2, "ally"],
  ].every(([team, role]) => {
    const player = seatIn(g, team, role);
    return !!player && !!player.online;
  });
}

function lastActionableGuess(g) {
  const history = g?.history || [];
  const last = history[history.length - 1];
  if (!last || last.kind !== "guess" || last.correct || last.accepted) return null;
  return last;
}

function packTitle(id) {
  if (packMap.has(id)) return packMap.get(id).title;
  if (id === "dota2") return "Герои Dota 2";
  if (id === "geography") return "География";
  return id || "—";
}

function presenceIds() {
  return new Set(presence.map((player) => player.id));
}

function isHostMissing() {
  if (!game) return false;
  if (host && game.hostId === me.id) return false;
  if (!game.hostId) return true;
  if (game.hostId === me.id) return false;
  return !presenceIds().has(game.hostId);
}

// --- host storage ---

function hostStoreKey(code) {
  return `associations:host:${code}`;
}

function saveHostStore(code, data) {
  if (!code) return;
  try {
    sessionStorage.setItem(hostStoreKey(code), JSON.stringify(data));
  } catch {}
}

function readHostStore(code) {
  if (!code) return null;
  try {
    const raw = sessionStorage.getItem(hostStoreKey(code));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !data.state || data.state.hostId !== me.id) return null;
    return data;
  } catch {
    return null;
  }
}

function removeHostStore(code) {
  if (!code) return;
  try {
    sessionStorage.removeItem(hostStoreKey(code));
  } catch {}
}

function cancelPendingRestore() {
  if (restoreTimer) {
    clearTimeout(restoreTimer);
    restoreTimer = null;
  }
  pendingRestore = null;
}

// --- packs ---

function normalizePack(raw) {
  if (!raw || typeof raw !== "object") throw new Error("bad pack");
  const id = String(raw.id || "").trim();
  const title = String(raw.title || id).trim();
  if (!id || !title || !Array.isArray(raw.items) || !raw.items.length) {
    throw new Error("bad pack");
  }
  const items = raw.items.map((item) => {
    if (!item || typeof item.word !== "string" || !item.word.trim()) {
      throw new Error("bad word");
    }
    const clean = {
      word: item.word,
      aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
    };
    if (typeof item.original === "string" && item.original.trim()) {
      clean.original = item.original;
    }
    return clean;
  });
  return { id, title, items };
}

async function loadPacks() {
  try {
    const raws = await Promise.all(
      GAME.packFiles.map(async (file) => {
        const response = await fetch(file, { cache: "no-store" });
        if (!response.ok) throw new Error(file);
        return response.json();
      })
    );
    const loaded = raws.map(normalizePack);
    const map = new Map();
    for (const pack of loaded) {
      if (map.has(pack.id)) throw new Error("duplicate pack");
      map.set(pack.id, pack);
    }
    packs = loaded;
    packMap = map;
    packsError = "";
  } catch {
    packs = [];
    packMap = new Map();
    packsError = "Не удалось загрузить паки. Проверьте файлы в папке packs.";
  }
  updatePacksError();
  if (roomCode) render();
}

function updatePacksError() {
  for (const id of ["packs-error", "packs-error-lobby"]) {
    const el = $(id);
    if (!el) continue;
    el.textContent = packsError;
    el.classList.toggle("hidden", !packsError);
  }
}

// --- join screen ---

const CONFIG_OK =
  /^https:\/\/\S+$/i.test(SUPABASE_URL.trim()) &&
  SUPABASE_ANON_KEY.trim().length > 40 &&
  !SUPABASE_URL.includes("YOUR-PROJECT") &&
  !SUPABASE_ANON_KEY.includes("YOUR-ANON");

function joinError(text) {
  const el = $("join-error");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function readName() {
  const value = $("nickname").value.trim().slice(0, 16);
  if (!value) {
    joinError("Введите имя.");
    $("nickname").focus();
    return null;
  }
  joinError("");
  return value;
}

function clearInputs() {
  for (const id of ["clue-input", "guess-input"]) {
    const el = $(id);
    if (el) el.value = "";
  }
}

function closeService() {
  $("service-overlay").classList.add("hidden");
}

function showService(title, text) {
  $("service-title").textContent = title;
  $("service-text").textContent = text;
  $("service-overlay").classList.remove("hidden");
}

function closeNet() {
  const closing = net;
  net = null;
  if (closing) closing.close();
}

function showRoomFull() {
  if (roomFull) return;
  roomFull = true;
  cancelPendingRestore();
  closeNet();
  closeService();
  showService("Комната заполнена", "В комнате уже четыре игрока.");
  render();
}

function markRoomNotFound() {
  if (roomNotFound) return;
  roomNotFound = true;
  cancelPendingRestore();
  if (host) {
    host.destroy();
    host = null;
  }
  closeNet();
  showService("Комната не найдена", "Проверьте код комнаты или создайте новую комнату.");
  render();
}

// --- room lifecycle ---

function createHost({
  baseState = null,
  savedSecret = null,
  savedRemaining = 0,
  takeover = false,
} = {}) {
  if (host) return;
  const instance = new Host({
    me,
    getPresence: () => presence,
    packs: () => packMap,
    send: (msg) => {
      net?.send(msg.type, msg);
    },
    deliver: (msg) => handleIncoming(msg, true),
    save: (data) => saveHostStore(roomCode, data),
    baseState,
    savedSecret,
    savedRemaining,
    takeover,
  });
  host = instance;
  instance.start();
  if (presence.length) instance.onPresence(presence);
  if (!game) game = instance.state;
  render();
}

function startRoom(code, name, { creating = false } = {}) {
  if (starting) return;
  starting = true;
  joinError("");

  if (!CONFIG_OK) {
    joinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
    starting = false;
    return;
  }

  me.name = name;
  writeSession("associations:name", name);
  try {
    localStorage.setItem("associations:name", name);
  } catch {}
  try {
    if (!sessionStorage.getItem("associations:joinedAt")) {
      me.joinedAt = Date.now();
      sessionStorage.setItem("associations:joinedAt", String(me.joinedAt));
    } else {
      me.joinedAt = Number(sessionStorage.getItem("associations:joinedAt")) || Date.now();
    }
  } catch {
    me.joinedAt = Date.now();
  }

  const previous = net;
  if (host) {
    host.destroy();
    host = null;
  }
  net = null;
  if (previous) previous.close();

  cancelPendingRestore();
  game = null;
  presence = [];
  mySecret = null;
  clockOffset = 0;
  hostMissingSince = null;
  roomFull = false;
  roomNotFound = false;
  lastActionKey = "";
  historyKey = "";
  clearError();
  closeService();
  $("pause-overlay").classList.add("hidden");
  clearInputs();

  roomCode = code;
  $("screen-join").classList.add("hidden");
  $("screen-game").classList.remove("hidden");
  history.replaceState(null, "", "?room=" + code);
  setStatus("connecting");

  const stored = readHostStore(code);
  const restoreHost = !creating && !!stored && stored.state?.hostId === me.id;

  net = new Room(supabase, code, me, {
    onMessage: (msg) => handleIncoming(msg, false),
    onPresence: handlePresence,
    onStatus: setStatus,
    onReady: handleReady,
  });

  if (creating) {
    createHost({});
  } else if (restoreHost) {
    pendingRestore = stored;
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      const data = pendingRestore;
      pendingRestore = null;
      if (!data || game || host) return;
      createHost({
        baseState: data.state,
        savedSecret: data.secret,
        savedRemaining: data.remainingMs,
        takeover: false,
      });
    }, 1200);
  }

  joinStartedAt = Date.now();
  net.connect();
  render();
  starting = false;
}

function sendJoin() {
  if (!net || !roomCode || roomFull || roomNotFound) return;
  net.send("join", {
    playerId: me.id,
    name: me.name,
    joinedAt: me.joinedAt,
  });
}

function handleReady() {
  if (!net || !roomCode) return;
  if (host) {
    host.onReady();
    return;
  }
  sendJoin();
}

function handlePresence(list) {
  presence = (Array.isArray(list) ? list : [])
    .slice()
    .sort(byJoin);
  if (host) host.onPresence(presence);
  render();
}

function applyState(next) {
  if (!next) return;
  game = next;
  if (game.serverNow) clockOffset = game.serverNow - Date.now();
  if (
    mySecret &&
    (!game ||
      !["clue", "guess"].includes(game.phase) ||
      Number(game.wordNumber) !== Number(mySecret.wordNumber))
  ) {
    mySecret = null;
  }
  render();
}

function handleIncoming(msg, local) {
  if (!msg || !msg.type) return;
  if (!local && msg.from === me.id) return;
  if (roomFull || roomNotFound) return;

  switch (msg.type) {
    case "state": {
      const next = msg.state;
      if (!next) return;
      if (pendingRestore && next.hostId !== me.id) {
        cancelPendingRestore();
        removeHostStore(roomCode);
      }
      if (host && !local) {
        if (next.hostId && next.hostId !== me.id) {
          host.destroy();
          host = null;
          removeHostStore(roomCode);
          applyState(next);
        }
        return;
      }
      applyState(next);
      return;
    }
    case "secret":
      if (msg.to !== me.id) return;
      if (!isMasterMe()) return;
      mySecret = {
        word: String(msg.word || ""),
        original: msg.original ? String(msg.original) : null,
        wordNumber: Number(msg.wordNumber) || 0,
      };
      renderSecret();
      return;
    case "error":
      if (msg.to && msg.to !== me.id) return;
      if (msg.code === "roomFull") {
        showRoomFull();
        return;
      }
      showError(String(msg.message || "Ошибка."));
      return;
    default:
      if (host) host.receive(msg);
      return;
  }
}

function sendIntent(type, data = {}) {
  const msg = {
    type,
    playerId: me.id,
    wordNumber: game?.wordNumber ?? 0,
    turnNumber: game?.turnNumber ?? 0,
    ...data,
  };
  if (host) host.receive({ ...msg, from: me.id });
  else net?.send(type, msg);
}

// --- host election ---

function checkTimers() {
  if (!roomCode) return;

  if (!host && net && !roomFull && !roomNotFound) {
    const joined = !!memberMe(game);
    if (!joined && connStatus === "online") {
      const elapsed = Date.now() - joinStartedAt;
      if (elapsed >= 1200) sendJoin();
      if (!game) {
        const others = presence.filter((player) => player.id !== me.id).length;
        if ((elapsed >= 4000 && others === 0) || elapsed >= 15000) {
          markRoomNotFound();
          return;
        }
      }
    }
  }

  if (!game || roomFull || roomNotFound) return;

  if (host) {
    hostMissingSince = null;
    renderPause();
    return;
  }

  const ids = presenceIds();

  if (game.hostId === me.id) {
    const stored = readHostStore(roomCode);
    if (stored) {
      createHost({
        baseState: stored.state,
        savedSecret: stored.secret,
        savedRemaining: stored.remainingMs,
        takeover: false,
      });
    } else {
      createHost({ baseState: game, takeover: true });
    }
    return;
  }

  const hostPresent = game.hostId ? ids.has(game.hostId) : false;
  if (hostPresent) {
    hostMissingSince = null;
    renderPause();
    return;
  }


  if (hostMissingSince === null) hostMissingSince = Date.now();
  const grace = game.hostId ? HOST_GRACE_MS : HOST_LEFT_GRACE_MS;
  if (Date.now() - hostMissingSince < grace) {
    renderPause();
    return;
  }

  const candidates = (game.players || [])
    .filter((player) => ids.has(player.id) && player.id !== game.hostId)
    .map((player) => {
      const meta = presence.find((item) => item.id === player.id);
      return { id: player.id, joinedAt: meta?.joinedAt || 0 };
    })
    .sort(byJoin);

  if (!candidates.length) {
    if (presence.length > 0 && game.hostId) {
      showService("Хост вышел", "Хост покинул комнату. Создайте новую комнату.");
    }
    renderPause();
    return;
  }

  if (candidates[0].id === me.id) {
    hostMissingSince = null;
    createHost({ baseState: game, takeover: true });
  }
}

// --- status and errors ---

function setStatus(status) {
  if (status) connStatus = status;
  updateStatusUi();
  if (roomCode) render();
}

function updateStatusUi() {
  const el = $("status");
  if (connStatus === "online") {
    el.textContent = `онлайн · ${presence.length}`;
    el.dataset.state = "online";
  } else if (connStatus === "reconnecting") {
    el.textContent = "переподключение…";
    el.dataset.state = "offline";
  } else if (connStatus === "offline") {
    el.textContent = "нет связи";
    el.dataset.state = "offline";
  } else {
    el.textContent = "подключение…";
    el.dataset.state = "";
  }

  const banner = $("net-banner");
  const online = connStatus === "online";
  banner.classList.toggle("hidden", online || !roomCode);
  if (!online) {
    banner.textContent =
      connStatus === "connecting" ? "Подключение…" : "Нет связи. Переподключение…";
  }
}

function clearError() {
  if (errorTimer) {
    clearTimeout(errorTimer);
    errorTimer = null;
  }
  for (const id of ["action-error", "lobby-error", "results-error"]) {
    const el = $(id);
    if (!el) continue;
    el.textContent = "";
    el.classList.add("hidden");
  }
}

function showError(text) {
  const target =
    game?.phase === "lobby"
      ? $("lobby-error")
      : game?.phase === "matchEnd"
        ? $("results-error")
        : $("action-error");
  for (const id of ["action-error", "lobby-error", "results-error"]) {
    const el = $(id);
    if (!el) continue;
    if (el !== target) {
      el.textContent = "";
      el.classList.add("hidden");
    }
  }
  target.textContent = text;
  target.classList.remove("hidden");
  toast(text);
  if (errorTimer) clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    errorTimer = null;
    for (const id of ["action-error", "lobby-error", "results-error"]) {
      const el = $(id);
      if (!el) continue;
      el.textContent = "";
      el.classList.add("hidden");
    }
  }, 6000);
}

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 2000);
}

// --- render ---

function render() {
  $("room-label").textContent = roomCode || "—";
  updateStatusUi();

  const phase = game?.phase || "lobby";
  const showLobby = !game || phase === "lobby";
  const showPlay = !!game && ["clue", "guess", "wordEnd"].includes(phase);
  const showResults = !!game && phase === "matchEnd";

  $("lobby-screen").classList.toggle("hidden", !showLobby);
  $("play-screen").classList.toggle("hidden", !showPlay);
  $("results-screen").classList.toggle("hidden", !showResults);

  if (showLobby) renderLobby();
  if (showPlay) renderPlay();
  if (showResults) renderResults();
  renderSeatOverlay();
  renderPause();
}

function renderSeatOverlay() {
  const overlay = $("seat-overlay");
  const g = game;
  const member = memberMe(g);
  const active = !!g && ["clue", "guess", "wordEnd"].includes(g.phase);
  const needsSeat = active && !!member && !member.team && !member.role;
  overlay.classList.toggle("hidden", !needsSeat);
  if (!needsSeat) return;
  const box = $("seat-options");
  box.replaceChildren();
  for (const team of [1, 2]) {
    for (const role of ["master", "ally"]) {
      if (seatIn(g, team, role)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn";
      button.textContent = `${teamLabel(team)} · ${roleLabel(role)}`;
      button.disabled = connStatus !== "online";
      button.addEventListener("click", () => sendIntent("takeSeat", { team, role }));
      box.append(button);
    }
  }
}

function renderLobby() {
  const g = game;
  const hostMode = !!host && !!g && g.phase === "lobby";
  $("lobby-info").textContent = g
    ? `Код комнаты: ${roomCode}. Игроков: ${g.players.length}/4.`
    : "Подключение к комнате…";

  const seats = $("seats");
  seats.replaceChildren();
  for (const team of [1, 2]) {
    for (const role of ["master", "ally"]) {
      const player = seatIn(g, team, role);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "seat";

      const title = document.createElement("span");
      title.className = "seat-title";
      title.textContent = `${teamLabel(team)} · ${roleLabel(role)}`;

      const name = document.createElement("span");
      name.className = "seat-name";

      const action = document.createElement("span");
      action.className = "seat-action";

      if (player) {
        name.textContent = player.name + (player.id === me.id ? " (вы)" : "");
        if (player.id === g.hostId) name.textContent += " · хост";
        if (player.id === me.id) {
          button.classList.add("mine");
          action.textContent = player.online
            ? "Нажмите, чтобы освободить место."
            : "Нет связи. Место сохранено.";
          button.disabled = !canInteract();
          button.addEventListener("click", () => sendIntent("leaveSeat"));
        } else {
          action.textContent = player.online
            ? "Место занято."
            : "Нет связи. Место сохранено.";
          button.disabled = true;
        }
      } else {
        button.classList.add("empty");
        name.textContent = "Свободно";
        action.textContent = "Нажмите, чтобы занять.";
        button.disabled = !canInteract();
        button.addEventListener("click", () => sendIntent("takeSeat", { team, role }));
      }

      button.append(title, name, action);
      seats.append(button);
    }
  }

  const unseated = (g?.players || []).filter((player) => !player.team || !player.role);
  $("members-wrap").classList.toggle("hidden", !unseated.length);
  const members = $("members");
  members.replaceChildren();
  for (const player of unseated) {
    const row = document.createElement("div");
    row.className = "member-row";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = player.name + (player.id === me.id ? " (вы)" : "");
    if (player.id === g?.hostId) name.textContent += " · хост";
    const online = document.createElement("span");
    online.className = "small muted";
    online.textContent = player.online ? "в сети" : "нет связи";
    row.append(name, online);
    members.append(row);
  }

  const settings = g?.settings || GAME.defaultSettings;
  const packOptions = packs.length
    ? packs.map((pack) => ({ value: pack.id, label: pack.title }))
    : [
        { value: "geography", label: "География" },
        { value: "dota2", label: "Герои Dota 2" },
      ];
  renderSeg(
    $("pack-options"),
    packOptions,
    settings.packId,
    !hostMode || !packs.length,
    (value) => sendIntent("setSettings", { settings: { ...settings, packId: value } })
  );
  renderSeg(
    $("score-options"),
    GAME.targetScores.map((value) => ({ value, label: String(value) })),
    Number(settings.targetScore),
    !hostMode,
    (value) => sendIntent("setSettings", { settings: { ...settings, targetScore: value } })
  );
  renderSeg(
    $("timer-options"),
    [30, 60, 90, 0].map((value) => ({
      value,
      label: value ? `${value} сек` : "Без таймера",
    })),
    Number(settings.turnSeconds),
    !hostMode,
    (value) => sendIntent("setSettings", { settings: { ...settings, turnSeconds: value } })
  );

  const start = $("btn-start");
  const ready = !!g && allSeatsFilled(g) && allSeatedOnline(g);
  const packsOk = packMap.size > 0 && !packsError;
  start.disabled = !hostMode || !packsOk || !ready || connStatus !== "online";

  let note = "";
  if (packsError) note = packsError;
  else if (!hostMode) note = "Начать игру и менять настройки может только хост.";
  else if (!g || !allSeatsFilled(g)) {
    note = "Нужны четыре игрока. Заняты должны быть все четыре места.";
  } else if (!allSeatedOnline(g)) {
    note = "Ждём, пока все четыре игрока будут в сети.";
  } else if (!packsOk) {
    note = "Ждём загрузку паков.";
  } else {
    note = "Все готовы. Нажмите «Начать».";
  }
  $("lobby-note").textContent = note;
}

function renderSeg(container, options, activeValue, disabled, onPick) {
  container.replaceChildren();
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "seg-btn";
    button.textContent = option.label;
    button.classList.toggle("active", String(option.value) === String(activeValue));
    button.disabled = !!disabled;
    button.addEventListener("click", () => onPick(option.value));
    container.append(button);
  }
}

function updateActionState(g) {
  const key = g ? `${g.wordNumber}:${g.turnNumber}:${g.phase}` : "";
  if (key !== lastActionKey) {
    lastActionKey = key;
    clearInputs();
    clearError();
  }
}

function renderPlay() {
  const g = game;
  updateActionState(g);

  $("score-1").textContent = `${teamLabel(1)}: ${scoreOf(g, 1)}`;
  $("score-2").textContent = `${teamLabel(2)}: ${scoreOf(g, 2)}`;
  $("word-info").textContent = `Слово №${g.wordNumber || 0}`;
  $("pack-info").textContent = `Пак: ${packTitle(g.settings?.packId)} · до ${
    g.settings?.targetScore || 5
  } очков`;

  renderSecret();
  renderTimer();

  const actor =
    g.phase === "clue"
      ? seatIn(g, g.activeTeam, "master")
      : g.phase === "guess"
        ? seatIn(g, g.activeTeam, "ally")
        : null;
  if (g.phase === "clue") {
    $("turn-status").textContent = `Ход ${teamLabel(g.activeTeam)} · мастер ${
      actor?.name || "—"
    }: ждём ассоциацию.`;
  } else if (g.phase === "guess") {
    $("turn-status").textContent = `Ход ${teamLabel(g.activeTeam)} · союзник ${
      actor?.name || "—"
    }: ждём отгадку.`;
  } else {
    $("turn-status").textContent = `Слово угадано. Очко получает ${teamLabel(
      g.winningTeam || g.revealedWord?.winningTeam
    )}.`;
  }

  const member = memberMe(g);
  const myTeam = member?.team || null;
  const myRole = member?.role || null;
  const activePhase = g.phase === "clue" || g.phase === "guess";
  const canSend = connStatus === "online" && !g.paused && !isHostMissing() && activePhase;

  $("action-zone").classList.toggle("hidden", !activePhase);

  const isClueTurn =
    g.phase === "clue" && myRole === "master" && myTeam === g.activeTeam;
  const isGuessTurn =
    g.phase === "guess" && myRole === "ally" && myTeam === g.activeTeam;

  $("clue-form").classList.toggle("hidden", !isClueTurn);
  $("guess-form").classList.toggle("hidden", !isGuessTurn);
  $("clue-input").disabled = !canSend;
  $("btn-clue").disabled = !canSend;
  $("guess-input").disabled = !canSend;
  $("btn-guess").disabled = !canSend;

  const votes = g.votes || { accept: [], swap: [] };
  const acceptVotes = Array.isArray(votes.accept) ? votes.accept : [];
  const swapVotes = Array.isArray(votes.swap) ? votes.swap : [];
  const isMaster = myRole === "master" && !!myTeam;
  const actionable = lastActionableGuess(g);

  const violation = $("btn-violation");
  const showViolation =
    g.phase === "guess" && !!myTeam && myTeam !== g.activeTeam;
  violation.classList.toggle("hidden", !showViolation);
  violation.disabled = !canSend;

  const accept = $("btn-accept");
  const showAccept = isMaster && activePhase && !!actionable;
  accept.classList.toggle("hidden", !showAccept);
  accept.disabled = !canSend || acceptVotes.includes(me.id);

  const swap = $("btn-swap");
  const showSwap = isMaster && activePhase;
  swap.classList.toggle("hidden", !showSwap);
  swap.disabled = !canSend || swapVotes.includes(me.id);

  const hints = [];
  if (isClueTurn) {
    hints.push("Одно слово без пробелов, до 30 символов. Имена собственные нельзя.");
  } else if (isGuessTurn) {
    hints.push("Один вариант, до 50 символов. Пробелы разрешены.");
  }
  if (showViolation) {
    hints.push("Если в ассоциации есть имя собственное, нажмите «Нарушение».");
  }
  if (isMaster && acceptVotes.includes(me.id) && showAccept) {
    hints.push("Ваш голос за зачёт учтён. Нужен голос второго мастера.");
  }
  if (isMaster && swapVotes.includes(me.id) && showSwap) {
    hints.push("Ваш голос за смену слова учтён. Нужен голос второго мастера.");
  }
  $("action-hint").textContent = hints.join(" ");

  const wordEnd = g.phase === "wordEnd";
  $("word-end-panel").classList.toggle("hidden", !wordEnd);
  if (wordEnd) {
    const revealed = g.revealedWord || {};
    $("word-end-word").textContent = revealed.word ? itemLabel(revealed) : "—";
    const winner = revealed.winningTeam || g.winningTeam;
    let text = `Очко получает ${teamLabel(winner)}.`;
    if (revealed.guessedBy) {
      text = `${teamLabel(winner)} · ${revealed.guessedBy.name} назвал(а) слово.`;
      if (revealed.accepted) text += " Засчитано мастерами.";
    }
    $("word-end-winner").textContent = text;
    $("btn-next-word").classList.toggle("hidden", !host);
    $("btn-next-word").disabled =
      !host || connStatus !== "online" || g.paused || isHostMissing();
    $("word-end-note").textContent = host
      ? "Запустите следующее слово, когда все готовы."
      : "Следующее слово запускает хост.";
  }

  renderHistory();
  renderPlayers();
}

function renderSecret() {
  const card = $("secret-card");
  const g = game;
  if (!g || !["clue", "guess"].includes(g.phase)) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");
  const member = memberMe(g);
  const master = !!member && member.role === "master" && !!member.team;
  const word = $("secret-word");
  if (master) {
    $("secret-label").textContent = "Секретное слово";
    word.classList.remove("muted-word");
    if (mySecret && Number(mySecret.wordNumber) === Number(g.wordNumber)) {
      word.textContent = itemLabel(mySecret);
    } else {
      word.textContent = "…";
    }
  } else {
    $("secret-label").textContent = "Слово";
    word.classList.add("muted-word");
    word.textContent = "Слово знают мастера";
  }
}

function renderTimer() {
  const g = game;
  const el = $("timer");
  if (!g || !["clue", "guess"].includes(g.phase)) {
    el.textContent = "—";
    el.classList.remove("urgent");
    return;
  }
  if (g.paused || isHostMissing()) {
    el.textContent = "Пауза";
    el.classList.remove("urgent");
    return;
  }
  if (!(Number(g.settings?.turnSeconds) > 0)) {
    el.textContent = "Без таймера";
    el.classList.remove("urgent");
    return;
  }
  if (!g.deadline) {
    el.textContent = "—";
    el.classList.remove("urgent");
    return;
  }
  const now = Date.now() + clockOffset;
  const remaining = Math.max(0, g.deadline - now);
  const seconds = Math.ceil(remaining / 1000);
  el.textContent = `${seconds}с`;
  el.classList.toggle("urgent", seconds <= 10);
}

function renderHistory() {
  const g = game;
  const box = $("history");
  const history = Array.isArray(g?.history) ? g.history : [];
  const key = `${g?.wordNumber || 0}:${history.length}:${
    history[history.length - 1]?.cancelled || false
  }:${history[history.length - 1]?.correct || false}`;
  if (key === historyKey) return;
  historyKey = key;
  box.replaceChildren();
  if (!history.length) {
    const empty = document.createElement("p");
    empty.className = "hist-empty";
    empty.textContent = "Ассоциаций пока нет.";
    box.append(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of history) {
    const row = document.createElement("div");
    row.className = "hist-row " + (entry.kind === "clue" ? "clue" : "guess");
    if (entry.kind === "clue" && entry.cancelled) row.classList.add("cancelled");

    const meta = document.createElement("span");
    meta.className = "hist-meta";
    meta.textContent = `${teamLabel(entry.team)} · ${
      entry.kind === "clue" ? "мастер" : "союзник"
    } · ${entry.name || "Игрок"}:`;

    const text = document.createElement("span");
    text.className = "hist-text";
    text.textContent = entry.text || "";
    row.append(meta, text);

    if (entry.kind === "clue" && entry.cancelled) {
      const badge = document.createElement("span");
      badge.className = "hist-badge";
      badge.textContent = "отменена (нарушение)";
      row.append(badge);
    } else if (entry.kind === "guess" && (entry.accepted || entry.correct)) {
      const badge = document.createElement("span");
      badge.className = "hist-badge ok";
      badge.textContent = entry.accepted ? "засчитано" : "верно";
      row.append(badge);
    }
    fragment.append(row);
  }
  box.append(fragment);
  box.scrollTop = box.scrollHeight;
}

function renderPlayers() {
  const g = game;
  const box = $("players");
  if (!g) {
    box.replaceChildren();
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const team of [1, 2]) {
    const block = document.createElement("div");
    block.className = "team-block";
    const heading = document.createElement("h4");
    heading.textContent = teamLabel(team);
    block.append(heading);
    for (const role of ["master", "ally"]) {
      const player = seatIn(g, team, role);
      const row = document.createElement("div");
      row.className = "player-row";
      if (player?.id === me.id) row.classList.add("me");
      if (!player || !player.online) row.classList.add("offline");

      const roleEl = document.createElement("span");
      roleEl.className = "player-role";
      roleEl.textContent = roleLabel(role);

      const nameEl = document.createElement("span");
      nameEl.className = "player-name";

      if (player) {
        let label = player.name + (player.id === me.id ? " (вы)" : "");
        if (g.hostId === player.id) label += " · хост";
        nameEl.textContent = label;
        const online = document.createElement("span");
        online.className = "player-online";
        online.textContent = player.online ? "в сети" : "нет связи";
        row.append(roleEl, nameEl, online);
      } else {
        nameEl.textContent = "место свободно";
        row.append(roleEl, nameEl);
      }
      block.append(row);
    }
    fragment.append(block);
  }

  const unseated = (g.players || []).filter((player) => !player.team || !player.role);
  if (unseated.length) {
    const block = document.createElement("div");
    block.className = "team-block";
    const heading = document.createElement("h4");
    heading.textContent = "Без места";
    block.append(heading);
    for (const player of unseated) {
      const row = document.createElement("div");
      row.className = "player-row" + (player.id === me.id ? " me" : "");
      const nameEl = document.createElement("span");
      nameEl.className = "player-name";
      nameEl.textContent = player.name + (player.id === me.id ? " (вы)" : "");
      const online = document.createElement("span");
      online.className = "player-online";
      online.textContent = player.online ? "в сети" : "нет связи";
      row.append(nameEl, online);
      block.append(row);
    }
    fragment.append(block);
  }

  box.replaceChildren(fragment);
}

function renderResults() {
  const g = game;
  const scores = { 1: scoreOf(g, 1), 2: scoreOf(g, 2) };
  const winnerTeam = g.winningTeam || (scores[1] >= scores[2] ? 1 : 2);
  $("results-title").textContent = "Результаты";
  $("results-winner").textContent = `Победила ${teamLabel(winnerTeam)}.`;

  const scoreBox = $("results-score");
  scoreBox.replaceChildren();
  for (const team of [1, 2]) {
    const row = document.createElement("div");
    row.className = "results-score-row";
    const name = document.createElement("span");
    name.textContent = teamLabel(team) + (team === winnerTeam ? " · победитель" : "");
    const value = document.createElement("b");
    value.textContent = String(scores[team]);
    row.append(name, value);
    scoreBox.append(row);
  }

  $("results-word").textContent = g.revealedWord
    ? `Последнее слово: ${itemLabel(g.revealedWord)}`
    : "";

  const playersBox = $("results-players");
  playersBox.replaceChildren();
  for (const team of [1, 2]) {
    for (const role of ["master", "ally"]) {
      const player = seatIn(g, team, role);
      if (!player) continue;
      const row = document.createElement("div");
      row.textContent = `${teamLabel(team)} · ${roleLabel(role)}: ${player.name}${
        player.id === me.id ? " (вы)" : ""
      }`;
      playersBox.append(row);
    }
  }

  $("btn-rematch").disabled = !canInteract() || isHostMissing();
  $("btn-leave-results").disabled = false;
}

function pauseInfo() {
  if (!game || !["clue", "guess", "wordEnd"].includes(game.phase)) return null;
  if (!host) {
    if (!game.hostId) {
      return {
        title: "Пауза",
        text: "Хост вышел. Назначаем нового хоста…",
      };
    }
    if (game.hostId !== me.id && !presenceIds().has(game.hostId)) {
      return {
        title: "Пауза",
        text: "Хост отключился. Ждём переподключения. Если хост не вернётся, игру продолжит новый хост.",
      };
    }
  }
  if (!game.paused) return null;
  const lines = [];
  for (const [team, role] of [
    [1, "master"],
    [1, "ally"],
    [2, "master"],
    [2, "ally"],
  ]) {
    const player = seatIn(game, team, role);
    if (!player) {
      lines.push(`${teamLabel(team)} · ${roleLabel(role)}: место свободно.`);
    } else if (!player.online) {
      lines.push(`${teamLabel(team)} · ${roleLabel(role)}: ${player.name} не в сети.`);
    }
  }
  if (!lines.length) lines.push("Один из игроков не в сети.");
  return {
    title: "Пауза",
    text: `Игра и таймер остановлены. ${lines.join(" ")}`,
  };
}

function renderPause() {
  const overlay = $("pause-overlay");
  const info = pauseInfo();
  if (!info) {
    overlay.classList.add("hidden");
    return;
  }
  $("pause-title").textContent = info.title;
  $("pause-text").textContent = info.text;
  overlay.classList.remove("hidden");
}

// --- leaving ---

async function leaveRoom({ notify = true, keepCode = false } = {}) {
  cancelPendingRestore();
  const code = roomCode;
  const currentGame = game;
  if (notify && net && code) {
    if (host) {
      host.leave(me.id);
      await sleep(160);
    } else if (currentGame) {
      net.send("leave", {
        playerId: me.id,
        wordNumber: currentGame.wordNumber || 0,
        turnNumber: currentGame.turnNumber || 0,
      });
      await sleep(80);
    }
  }
  if (host) {
    host.destroy();
    host = null;
  }
  if (code) removeHostStore(code);
  const closing = net;
  net = null;
  if (closing) {
    try {
      await closing.close();
    } catch {}
  }

  game = null;
  presence = [];
  mySecret = null;
  clockOffset = 0;
  hostMissingSince = null;
  roomFull = false;
  roomNotFound = false;
  connStatus = "connecting";
  joinStartedAt = 0;
  lastActionKey = "";
  historyKey = "";
  roomCode = "";
  clearError();
  clearInputs();
  closeService();
  $("pause-overlay").classList.add("hidden");
  try {
    sessionStorage.removeItem("associations:joinedAt");
  } catch {}
  $("screen-game").classList.add("hidden");
  $("screen-join").classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
  $("room-code").value = keepCode ? code : "";
  updateStatusUi();
  render();
}

// --- init ---

function init() {
  initTheme();
  updatePacksError();

  if (!CONFIG_OK) {
    joinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
    $("btn-create").disabled = true;
    $("btn-join").disabled = true;
  } else {
    supabase = createSupabase();
  }

  $("nickname").value = me.name;

  $("btn-create").addEventListener("click", () => {
    const name = readName();
    if (!name) return;
    startRoom(makeCode(), name, { creating: true });
  });

  $("btn-join").addEventListener("click", () => {
    const name = readName();
    if (!name) return;
    const code = normalizeCode($("room-code").value);
    if (!/^[A-Z0-9]{4,8}$/.test(code)) {
      joinError("Код комнаты: 4–8 букв или цифр.");
      $("room-code").focus();
      return;
    }
    startRoom(code, name);
  });

  $("room-code").addEventListener("input", (event) => {
    event.target.value = normalizeCode(event.target.value);
  });

  $("room-code").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("btn-join").click();
  });

  $("nickname").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      if ($("room-code").value.trim()) $("btn-join").click();
      else $("btn-create").click();
    }
  });

  $("btn-copy").addEventListener("click", async () => {
    const url = location.origin + location.pathname + "?room=" + roomCode;
    try {
      await navigator.clipboard.writeText(url);
      toast("Ссылка скопирована");
    } catch {
      window.prompt("Ссылка на комнату:", url);
    }
  });

  $("btn-quit").addEventListener("click", () => leaveRoom());
  $("btn-leave-lobby").addEventListener("click", () => leaveRoom());
  $("btn-leave-results").addEventListener("click", () => leaveRoom());

  $("btn-start").addEventListener("click", () => {
    if (!host) return;
    sendIntent("start");
  });

  $("btn-rematch").addEventListener("click", () => sendIntent("rematch"));
  $("btn-next-word").addEventListener("click", () => sendIntent("nextWord"));
  $("btn-violation").addEventListener("click", () => sendIntent("violation"));
  $("btn-accept").addEventListener("click", () => sendIntent("voteAccept"));
  $("btn-swap").addEventListener("click", () => sendIntent("voteSwap"));

  $("clue-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!game || game.phase !== "clue") return;
    const text = $("clue-input").value;
    if (!text.trim()) {
      showError("Введите ассоциацию.");
      $("clue-input").focus();
      return;
    }
    sendIntent("clue", { text });
  });

  $("guess-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!game || game.phase !== "guess") return;
    const text = $("guess-input").value;
    if (!text.trim()) {
      showError("Введите ответ.");
      $("guess-input").focus();
      return;
    }
    sendIntent("guess", { text });
  });

  $("clue-input").addEventListener("input", clearError);
  $("guess-input").addEventListener("input", clearError);

  $("btn-service-home").addEventListener("click", () =>
    leaveRoom({ notify: false, keepCode: true })
  );

  window.addEventListener("pagehide", () => {
    host?.saveSnapshotNow();
    net?.close();
  });

  const params = new URLSearchParams(location.search);
  const invited = normalizeCode(params.get("room"));
  if (invited) $("room-code").value = invited;

  render();
  loadPacks();

  if (invited && hadTabSession && me.name && CONFIG_OK && /^[A-Z0-9]{4,8}$/.test(invited)) {
    startRoom(invited, me.name);
  }

  setInterval(checkTimers, 1000);
  setInterval(renderTimer, 250);
  setInterval(renderPause, 500);
}

init();
