// Client for the game: screens, forms, network messages and host role.

import {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  createSupabase,
} from "../shared/supabase.js";
import { initTheme } from "../shared/theme.js";
import { Room } from "./net.js";
import { Host, GAME, itemLabel, teamLabel, roleLabel } from "./rules.js?v=6";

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
let joinMode = "main";
let inviteCode = "";
let packModalOpen = false;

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

function activeActor(g) {
  if (!g) return null;
  if (g.phase === "clue") return seatIn(g, g.activeTeam, "master");
  if (g.phase === "guess") return seatIn(g, g.activeTeam, "ally");
  return null;
}

function packTitle(g) {
  const id = g?.wordPackId || g?.settings?.packId;
  return packMap.get(id)?.title || id || "—";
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

function presenceIds() {
  return new Set(presence.map((player) => player.id));
}

function netHostIdOf(g = game) {
  return g?.netHostId || g?.hostId || null;
}

function isHostMissing() {
  if (!game) return false;
  const netHostId = netHostIdOf(game);
  if (host && netHostId === me.id) return false;
  if (!netHostId) return true;
  if (netHostId === me.id) return false;
  return !presenceIds().has(netHostId);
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
    if (!data || !data.state) return null;
    if ((data.state.netHostId || data.state.hostId) !== me.id) return null;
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

function setInvite(code) {
  inviteCode = code || "";
  joinMode = inviteCode ? "invite" : "main";
  $("invite-code").textContent = inviteCode;
  $("join-invite").classList.toggle("hidden", !inviteCode);
  $("join-invite-actions").classList.toggle("hidden", !inviteCode);
  $("join-main").classList.toggle("hidden", !!inviteCode);
  $("join-code-row").classList.add("hidden");
  $("btn-join-toggle").classList.remove("hidden");
}

function openCodeEntry() {
  if (inviteCode) return;
  joinMode = "code";
  $("join-code-row").classList.remove("hidden");
  $("btn-join-toggle").classList.add("hidden");
  $("room-code").focus();
}

function showJoinCode(code) {
  setInvite("");
  if (!code) return;
  joinMode = "code";
  $("room-code").value = code;
  $("join-code-row").classList.remove("hidden");
  $("btn-join-toggle").classList.add("hidden");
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
  closePackModal();
  clearInputs();

  roomCode = code;
  $("screen-join").classList.add("hidden");
  $("screen-game").classList.remove("hidden");
  history.replaceState(null, "", "?room=" + code);
  setStatus("connecting");

  const stored = readHostStore(code);
  const restoreHost =
    !creating && !!stored && (stored.state?.netHostId || stored.state?.hostId) === me.id;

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
  const self = (game.players || []).find((player) => player.id === me.id);
  if (self?.name && self.name !== me.name) {
    me.name = self.name;
    writeSession("associations:name", me.name);
    try {
      localStorage.setItem("associations:name", me.name);
    } catch {}
    net?.rename(me.name);
  }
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
      const nextNetHost = next.netHostId || next.hostId || null;
      if (pendingRestore && nextNetHost !== me.id) {
        cancelPendingRestore();
        removeHostStore(roomCode);
      }
      if (host && !local) {
        if (nextNetHost && nextNetHost !== me.id) {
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
      if (msg.code === "kicked") {
        leaveRoom({ notify: false }).then(() => joinError("Вас исключили из комнаты."));
        return;
      }
      showError(String(msg.message || "Ошибка."));
      return;
    default:
      if (host) host.receive(msg);
      return;
  }
}

function renamePlayer(targetId, value) {
  const name = String(value || "").trim().slice(0, 16);
  if (!name) {
    toast("Введите имя.");
    return;
  }
  if (!targetId || targetId === me.id) {
    me.name = name;
    writeSession("associations:name", name);
    try {
      localStorage.setItem("associations:name", name);
    } catch {}
    net?.rename(name);
  }
  sendIntent("rename", targetId ? { targetId, name } : { name });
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
  const netHostId = netHostIdOf(game);

  if (netHostId === me.id) {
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

  const hostPresent = netHostId ? ids.has(netHostId) : false;
  if (hostPresent) {
    hostMissingSince = null;
    renderPause();
    return;
  }

  if (hostMissingSince === null) hostMissingSince = Date.now();
  const grace = netHostId ? HOST_GRACE_MS : HOST_LEFT_GRACE_MS;
  if (Date.now() - hostMissingSince < grace) {
    renderPause();
    return;
  }

  const candidates = (game.players || [])
    .filter((player) => ids.has(player.id) && player.id !== netHostId)
    .map((player) => {
      const meta = presence.find((item) => item.id === player.id);
      return { id: player.id, joinedAt: meta?.joinedAt || 0 };
    })
    .sort(
      (a, b) =>
        Number(b.id === game.hostId) - Number(a.id === game.hostId) || byJoin(a, b)
    );

  if (!candidates.length) {
    if (presence.length > 0 && netHostId) {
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
  renderPackModal();
  renderHostBar();
}

function openPackModal() {
  if (!game || game.hostId !== me.id || !packs.length) return;
  if (game.phase === "matchEnd") return;
  packModalOpen = true;
  renderPackModal();
}

function closePackModal() {
  packModalOpen = false;
  $("pack-modal").classList.add("hidden");
}

function renderPackModal() {
  const modal = $("pack-modal");
  modal.classList.toggle("hidden", !packModalOpen);
  if (!packModalOpen) return;
  const box = $("pack-modal-options");
  box.replaceChildren();
  const current = game?.settings?.packId;
  for (const pack of packs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "seg-btn";
    button.classList.toggle("active", pack.id === current);
    button.textContent = pack.title;
    button.disabled = connStatus !== "online" || isHostMissing();
    button.addEventListener("click", () => {
      if (game?.phase === "lobby") {
        sendIntent("setSettings", { settings: { ...game.settings, packId: pack.id } });
      } else {
        sendIntent("setPack", { packId: pack.id });
      }
      closePackModal();
    });
    box.append(button);
  }
}

function renderHostBar() {
  const g = game;
  const phase = g?.phase || "lobby";
  const amHost = !!g && g.hostId === me.id;
  const active = !!g && ["clue", "guess", "wordEnd"].includes(phase);

  const pause = $("btn-pause");
  const showPause = amHost && active && !isHostMissing();
  pause.classList.toggle("hidden", !showPause);
  pause.textContent = g?.manualPause ? "Продолжить" : "Пауза";
  pause.disabled = connStatus !== "online";

  const lobby = $("btn-lobby");
  const showLobby = amHost && !!g && phase !== "lobby";
  lobby.classList.toggle("hidden", !showLobby);
  lobby.disabled = connStatus !== "online";
}

function makeTinyButton(text, cls, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn tiny" + (cls ? " " + cls : "");
  button.textContent = text;
  button.disabled = !canInteract();
  button.addEventListener("click", onClick);
  return button;
}

function hostControls(g, player) {
  const box = document.createElement("div");
  box.className = "host-buttons";
  if (g.hostId !== me.id || player.id === me.id) return box;

  if (
    (g.phase === "lobby" || g.phase === "wordEnd") &&
    player.team &&
    player.role
  ) {
    box.append(
      makeTinyButton("Освободить", "", () =>
        sendIntent("freeSeat", { targetId: player.id })
      )
    );
  }
  box.append(
    makeTinyButton("Имя", "", () => {
      const value = window.prompt("Новое имя:", player.name);
      if (value === null) return;
      renamePlayer(player.id, value);
    }),
    makeTinyButton("Сделать хостом", "", () => {
      if (!window.confirm(`Передать права хоста игроку ${player.name}?`)) return;
      sendIntent("transferHost", { targetId: player.id });
    }),
    makeTinyButton("Кикнуть", "danger", () => {
      if (!window.confirm(`Кикнуть ${player.name}?`)) return;
      sendIntent("kick", { targetId: player.id });
    })
  );
  return box;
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
  const hostMode = !!g && g.hostId === me.id && g.phase === "lobby";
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
      title.className = "seat-title " + (team === 2 ? "team-red" : "team-blue");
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
    if (!player.online) {
      const online = document.createElement("span");
      online.className = "small muted";
      online.textContent = "нет связи";
      row.append(name, online);
    } else {
      row.append(name);
    }
    members.append(row);
  }

  const hostPanel = $("host-panel");
  const hostActions = $("host-actions");
  const others = (g?.players || []).filter((player) => player.id !== me.id);
  const showHostPanel = hostMode && others.length > 0;
  hostPanel.classList.toggle("hidden", !showHostPanel);
  hostActions.replaceChildren();
  if (showHostPanel) {
    for (const player of others) {
      const row = document.createElement("div");
      row.className = "member-row";
      const name = document.createElement("span");
      name.className = "name";
      let label = player.name;
      if (player.team && player.role) {
        label += ` · ${teamLabel(player.team)} · ${roleLabel(player.role)}`;
      } else {
        label += " · без места";
      }
      if (!player.online) label += " · нет связи";
      name.textContent = label;
      row.append(name, hostControls(g, player));
      hostActions.append(row);
    }
  }

  const settings = g?.settings || GAME.defaultSettings;
  const packButton = $("pack-current");
  packButton.textContent = packMap.get(settings.packId)?.title || settings.packId || "—";
  packButton.disabled = !hostMode || !packs.length;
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
  renderSeg(
    $("rotate-options"),
    [
      { value: "1", label: "Каждое слово" },
      { value: "0", label: "Выкл" },
    ],
    settings.rotateRoles ? "1" : "0",
    !hostMode,
    (value) =>
      sendIntent("setSettings", {
        settings: { ...settings, rotateRoles: value === "1" },
      })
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

  $("score-1").textContent = String(scoreOf(g, 1));
  $("score-2").textContent = String(scoreOf(g, 2));
  $("word-info").textContent = `Тема: ${packTitle(g)} · Слово №${g.wordNumber || 0}`;

  const teamTag = $("turn-team");
  const activeTeam = g.activeTeam === 2 ? 2 : 1;
  if (g.phase === "clue" || g.phase === "guess") {
    teamTag.textContent = `Ход: ${teamLabel(activeTeam)}`;
    teamTag.className = `team-tag ${activeTeam === 2 ? "team-red" : "team-blue"}`;
  } else if (g.phase === "wordEnd") {
    const winnerTeam = (g.winningTeam || g.revealedWord?.winningTeam) === 2 ? 2 : 1;
    teamTag.textContent = "Слово угадано";
    teamTag.className = `team-tag ${winnerTeam === 2 ? "team-red" : "team-blue"}`;
  } else {
    teamTag.textContent = "";
    teamTag.className = "team-tag";
  }

  renderSecret();
  renderTimer();

  const actor = activeActor(g);
  if (g.phase === "clue") {
    $("turn-status").textContent = `Мастер ${actor?.name || "—"}: ждём ассоциацию.`;
  } else if (g.phase === "guess") {
    $("turn-status").textContent = `Союзник ${actor?.name || "—"}: ждём отгадку.`;
  } else {
    $("turn-status").textContent = `Очко получает команда «${teamLabel(
      g.winningTeam || g.revealedWord?.winningTeam
    )}».`;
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
  const showViolation = g.phase === "guess" && g.hostId === me.id;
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
  if (showViolation) {
    hints.push("Нарушение заменит слово. Ход останется у этой команды.");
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
    let text = `Очко получает команда «${teamLabel(winner)}».`;
    if (revealed.guessedBy) {
      text = `Команда «${teamLabel(winner)}» · ${revealed.guessedBy.name} назвал(а) слово.`;
      if (revealed.accepted) text += " Засчитано мастерами.";
    }
    $("word-end-winner").textContent = text;
    const roomHost = g.hostId === me.id;
    $("btn-next-word").classList.toggle("hidden", !roomHost);
    $("btn-next-word").disabled =
      !roomHost || connStatus !== "online" || g.paused || isHostMissing();
    $("word-end-note").textContent = roomHost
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
  const member = memberMe(g);
  const master = !!member && member.role === "master" && !!member.team;
  if (!master) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");
  const word = $("secret-word");
  $("secret-label").textContent = "Секретное слово";
  if (mySecret && Number(mySecret.wordNumber) === Number(g.wordNumber)) {
    word.textContent = itemLabel(mySecret);
  } else {
    word.textContent = "…";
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

function nameEditButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "name-edit";
  button.title = "Изменить имя";
  button.setAttribute("aria-label", "Изменить имя");
  button.textContent = "✎";
  button.disabled = connStatus !== "online";
  button.addEventListener("click", () => {
    const value = window.prompt("Новое имя:", me.name);
    if (value === null) return;
    renamePlayer(null, value);
  });
  return button;
}

function renderTeamPlayers(g, team, box) {
  box.replaceChildren();
  const actor = activeActor(g);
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
      if (actor?.id === player.id) {
        const dot = document.createElement("span");
        dot.className = "turn-dot";
        dot.title = "Ходит";
        dot.setAttribute("aria-label", "Ходит");
        row.append(dot);
      }
      row.append(roleEl, nameEl);
      if (player.id === me.id) row.append(nameEditButton());
      if (!player.online) {
        const online = document.createElement("span");
        online.className = "player-online";
        online.textContent = "нет связи";
        row.append(online);
      }
    } else {
      nameEl.textContent = "место свободно";
      row.append(roleEl, nameEl);
    }
    box.append(row);
  }
}

function renderPlayers() {
  const g = game;
  if (!g) return;
  renderTeamPlayers(g, 1, $("team-players-1"));
  renderTeamPlayers(g, 2, $("team-players-2"));

  const unseated = (g.players || []).filter((player) => !player.team || !player.role);
  const unseatedBox = $("play-unseated");
  unseatedBox.classList.toggle("hidden", !unseated.length);
  const unseatedList = $("play-unseated-list");
  unseatedList.replaceChildren();
  for (const player of unseated) {
    const row = document.createElement("div");
    row.className = "player-row" + (player.id === me.id ? " me" : "");
    const nameEl = document.createElement("span");
    nameEl.className = "player-name";
    nameEl.textContent = player.name + (player.id === me.id ? " (вы)" : "");
    row.append(nameEl);
    if (player.id === me.id) row.append(nameEditButton());
    if (!player.online) {
      const online = document.createElement("span");
      online.className = "player-online";
      online.textContent = "нет связи";
      row.append(online);
    }
    unseatedList.append(row);
  }

  const fold = $("host-fold");
  const actions = $("play-host-actions");
  const amHost = g.hostId === me.id;
  fold.classList.toggle("hidden", !amHost);
  actions.replaceChildren();
  if (!amHost) return;

  const gameActions = $("play-game-actions");
  gameActions.replaceChildren();
  const busy = connStatus !== "online" || isHostMissing();
  const pause = document.createElement("button");
  pause.type = "button";
  pause.className = "btn";
  pause.textContent = g.manualPause ? "Продолжить игру" : "Остановить игру";
  pause.disabled = busy;
  pause.addEventListener("click", () =>
    sendIntent("setPause", { paused: !g.manualPause })
  );
  const stop = document.createElement("button");
  stop.type = "button";
  stop.className = "btn danger";
  stop.textContent = "Завершить партию";
  stop.disabled = busy;
  stop.addEventListener("click", () => {
    if (!window.confirm("Завершить партию и вернуть всех в лобби?")) return;
    sendIntent("toLobby");
  });
  gameActions.append(pause, stop);

  const playPack = $("btn-play-pack");
  playPack.textContent = packMap.get(g.settings?.packId)?.title || g.settings?.packId || "—";
  playPack.disabled = busy || !packs.length;
  renderSeg(
    $("play-rotate-options"),
    [
      { value: "1", label: "Каждое слово" },
      { value: "0", label: "Выкл" },
    ],
    g.settings?.rotateRoles ? "1" : "0",
    busy,
    (value) => sendIntent("setRotate", { rotateRoles: value === "1" })
  );

  const others = (g.players || []).filter((player) => player.id !== me.id);
  for (const player of others) {
    const row = document.createElement("div");
    row.className = "member-row";
    const name = document.createElement("span");
    name.className = "name";
    let label = player.name;
    if (player.team && player.role) {
      label += ` · ${teamLabel(player.team)} · ${roleLabel(player.role)}`;
    } else {
      label += " · без места";
    }
    if (!player.online) label += " · нет связи";
    name.textContent = label;
    row.append(name, hostControls(g, player));
    actions.append(row);
  }
}

function renderResults() {
  const g = game;
  const scores = { 1: scoreOf(g, 1), 2: scoreOf(g, 2) };
  const winnerTeam = g.winningTeam || (scores[1] >= scores[2] ? 1 : 2);
  $("results-title").textContent = "Результаты";
  $("results-winner").textContent = `Победила команда «${teamLabel(winnerTeam)}».`;

  const scoreBox = $("results-score");
  scoreBox.replaceChildren();
  for (const team of [1, 2]) {
    const row = document.createElement("div");
    row.className = `results-score-row ${team === 2 ? "team-red" : "team-blue"}`;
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
}

function pauseInfo() {
  if (!game || !["clue", "guess", "wordEnd"].includes(game.phase)) return null;
  const netHostId = netHostIdOf(game);
  if (!host) {
    if (!netHostId) {
      return {
        title: "Пауза",
        text: "Связь с комнатой потеряна. Назначаем нового ведущего…",
      };
    }
    if (netHostId !== me.id && !presenceIds().has(netHostId)) {
      return {
        title: "Пауза",
        text: "Ведущий соединения отключился. Ждём переподключения. Если он не вернётся, игру продолжит новый ведущий.",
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
  if (game.manualPause) {
    const text = lines.length
      ? `Хост поставил игру на паузу. ${lines.join(" ")}`
      : "Хост поставил игру на паузу.";
    return { title: "Пауза", text };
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
  closePackModal();
  try {
    sessionStorage.removeItem("associations:joinedAt");
  } catch {}
  $("screen-game").classList.add("hidden");
  $("screen-join").classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
  setInvite("");
  if (keepCode && code) showJoinCode(code);
  else $("room-code").value = "";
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
    $("btn-join-invite").disabled = true;
  } else {
    supabase = createSupabase();
  }

  $("nickname").value = me.name;

  $("btn-create").addEventListener("click", () => {
    const name = readName();
    if (!name) return;
    startRoom(makeCode(), name, { creating: true });
  });

  $("btn-join-toggle").addEventListener("click", openCodeEntry);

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

  $("btn-join-invite").addEventListener("click", () => {
    const name = readName();
    if (!name || !inviteCode) return;
    if (!/^[A-Z0-9]{4,8}$/.test(inviteCode)) {
      joinError("Код комнаты: 4–8 букв или цифр.");
      return;
    }
    startRoom(inviteCode, name);
  });

  $("room-code").addEventListener("input", (event) => {
    event.target.value = normalizeCode(event.target.value);
  });

  $("room-code").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("btn-join").click();
  });

  $("nickname").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    if (inviteCode) $("btn-join-invite").click();
    else if (joinMode === "code" && $("room-code").value.trim()) $("btn-join").click();
    else $("btn-create").click();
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

  $("btn-start").addEventListener("click", () => sendIntent("start"));
  $("pack-current").addEventListener("click", openPackModal);
  $("btn-play-pack").addEventListener("click", openPackModal);
  $("btn-pack-close").addEventListener("click", closePackModal);
  $("pack-modal").addEventListener("click", (event) => {
    if (event.target === $("pack-modal")) closePackModal();
  });

  $("btn-pause").addEventListener("click", () =>
    sendIntent("setPause", { paused: !game?.manualPause })
  );
  $("btn-lobby").addEventListener("click", () => {
    if (!window.confirm("Вернуть всех в лобби? Партия будет сброшена.")) return;
    sendIntent("toLobby");
  });

  $("btn-rematch").addEventListener("click", () => sendIntent("rematch"));
  $("btn-next-word").addEventListener("click", () => sendIntent("nextWord"));
  $("btn-violation").addEventListener("click", () => {
    if (!window.confirm("Отметить нарушение? Слово заменят новым, ход останется у этой команды."))
      return;
    sendIntent("violation");
  });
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
  if (invited) setInvite(invited);
  else setInvite("");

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
