// App glue: join screen, room lifecycle, network role and rendering.

import {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  createSupabase,
} from "../../shared/supabase.js";
import { initTheme } from "../../shared/theme.js";
import { GAME } from "./config.js";
import { validateMap } from "./engine.js";
import { Room } from "./net.js";
import { HostController, packCatalog } from "./host.js";
import {
  initUi,
  render,
  updateTimer,
  setJoinError,
  setInvite,
  toast,
} from "./ui.js";

const CONFIG_OK =
  /^https:\/\/\S+$/i.test(SUPABASE_URL.trim()) &&
  SUPABASE_ANON_KEY.trim().length > 40 &&
  !SUPABASE_URL.includes("YOUR-PROJECT") &&
  !SUPABASE_ANON_KEY.includes("YOUR-ANON");

const HOST_STORE_PREFIX = "triviador:host:";
const HOST_GRACE_MS = 1500;
const NOT_FOUND_MS = 6000;

function readSession(key, make) {
  try {
    let value = sessionStorage.getItem(key);
    if (!value) {
      value = String(make());
      sessionStorage.setItem(key, value);
    }
    return value;
  } catch {
    return String(make());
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const hadTabSession = (() => {
  try {
    return !!sessionStorage.getItem("triviador:pid");
  } catch {
    return false;
  }
})();

const me = {
  id: readSession("triviador:pid", makeId),
  name: readSession(
    "triviador:name",
    () => {
      try {
        return localStorage.getItem("triviador:name") || "";
      } catch {
        return "";
      }
    }
  ),
  joinedAt: Number(readSession("triviador:joinedAt", () => String(Date.now()))) || Date.now(),
};

let supabase = null;
let net = null;
let host = null;
let game = null;
let maps = new Map();
let presence = [];
let roomCode = "";
let connStatus = "connecting";
let clockOffset = 0;
let soloMode = false;
let packsError = "";
let catalog = [];
let hostMissingSince = 0;
let hostWasMissing = false;
let service = null;
let starting = false;
let roomStartedAt = 0;
let joinedAtNotified = 0;
let presenceReady = false;
let lastAutoKey = "";

function persistName(name) {
  me.name = name;
  writeSession("triviador:name", name);
  try {
    localStorage.setItem("triviador:name", name);
  } catch {}
}

async function loadMaps() {
  if (maps.size) return maps;
  for (const item of GAME.maps) {
    const response = await fetch(item.file, { cache: "no-store" });
    if (!response.ok) throw new Error(`Не удалось прочитать карту ${item.file}.`);
    const raw = await response.json();
    const mapData = validateMap(raw);
    maps.set(mapData.id, mapData);
  }
  return maps;
}

function defaultMap() {
  return maps.get(GAME.defaultMapId) || [...maps.values()][0] || null;
}

async function loadHostPacks() {
  const indexResponse = await fetch("./packs/index.json", { cache: "no-store" });
  if (!indexResponse.ok) throw new Error("Не удалось прочитать packs/index.json.");
  const manifest = await indexResponse.json();
  const metas = Array.isArray(manifest?.packs) ? manifest.packs : [];
  if (!metas.length) throw new Error("В packs/index.json нет паков.");
  const packs = [];
  for (const meta of metas) {
    const file = String(meta.file || `${meta.id}.json`);
    const response = await fetch(`./packs/${file}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Не удалось прочитать пак ${file}.`);
    const pack = await response.json();
    if (!pack || pack.id !== meta.id || !Array.isArray(pack.questions)) {
      throw new Error(`Пак ${file} не совпадает с манифестом.`);
    }
    packs.push(pack);
  }
  return {
    manifest,
    packs,
    catalog: packCatalog(manifest),
  };
}

function hostStoreKey(code) {
  return `${HOST_STORE_PREFIX}${code}`;
}

function readHostStore(code) {
  if (!code) return null;
  try {
    const raw = sessionStorage.getItem(hostStoreKey(code));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !data.state) return null;
    if (data.state.hostId !== me.id) return null;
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

function closeNet() {
  const closing = net;
  net = null;
  if (closing) closing.close();
}

function showService(title, text) {
  service = { title, text };
  renderNow();
}

function createHost({ code, solo = false, saved = null, packsInfo }) {
  host = new HostController({
    code,
    me,
    maps,
    packs: packsInfo.packs,
    manifest: packsInfo.manifest,
    solo,
    saved,
    send: (type, data) => {
      if (!solo) net?.send(type, data);
    },
    deliver: (msg) => handleIncoming(msg, true),
  });
  catalog = packsInfo.catalog || catalog;
  host.start();
  if (!solo && presenceReady) host.onPresence(presence);
}

// --- room lifecycle ---

async function startSolo(name) {
  if (starting) return;
  starting = true;
  setJoinError("");
  closeNet();
  if (host) host.destroy();
  host = null;
  game = null;
  presence = [];
  catalog = [];
  packsError = "";
  service = null;
  soloMode = true;
  roomCode = "SOLO";
  connStatus = "online";
  clockOffset = 0;
  hostMissingSince = 0;
  persistName(name || "Игрок");
  history.replaceState(null, "", "?solo");
  renderNow();
  try {
    if (!maps.size) await loadMaps();
    const packsInfo = await loadHostPacks();
    catalog = packsInfo.catalog;
    createHost({ code: "SOLO", solo: true, packsInfo });
    renderNow();
  } catch (error) {
    console.error(error);
    soloMode = false;
    roomCode = "";
    history.replaceState(null, "", location.pathname);
    setJoinError("Не удалось загрузить паки вопросов. Проверьте packs/index.json.");
    renderNow();
  }
  starting = false;
}

async function startRoom(code, name, { creating = false } = {}) {
  if (starting) return;
  starting = true;
  setJoinError("");

  if (!CONFIG_OK) {
    setJoinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
    starting = false;
    return;
  }

  persistName(name);
  if (!me.joinedAt) me.joinedAt = Date.now();
  try {
    if (!sessionStorage.getItem("triviador:joinedAt")) {
      me.joinedAt = Date.now();
      sessionStorage.setItem("triviador:joinedAt", String(me.joinedAt));
    }
  } catch {}

  closeNet();
  if (host) host.destroy();
  host = null;
  game = null;
  presence = [];
  catalog = [];
  packsError = "";
  service = null;
  soloMode = false;
  roomCode = code;
  clockOffset = 0;
  connStatus = "connecting";
  hostMissingSince = 0;
  hostWasMissing = false;
  roomStartedAt = Date.now();
  joinedAtNotified = 0;
  presenceReady = false;
  history.replaceState(null, "", "?room=" + code);

  net = new Room(supabase, code, me, {
    onMessage: (msg) => handleIncoming(msg, false),
    onPresence: handlePresence,
    onStatus: setStatus,
    onReady: handleReady,
  });
  net.connect();
  renderNow();

  const stored = creating ? null : readHostStore(code);
  if (creating || stored) {
    try {
      if (!maps.size) await loadMaps();
      const packsInfo = await loadHostPacks();
      if (roomCode !== code || !net) {
        starting = false;
        return;
      }
      catalog = packsInfo.catalog;
      createHost({ code, saved: creating ? null : stored, packsInfo });
      renderNow();
    } catch (error) {
      console.error(error);
      packsError =
        error?.message || "Не удалось загрузить паки. Проверьте файлы в папке packs.";
      showService("Ошибка паков", packsError);
    }
  }
  starting = false;
}

function sendJoin() {
  if (!net || !roomCode || host || soloMode || service) return;
  net.send("join", {
    name: me.name,
    joinedAt: me.joinedAt,
  });
}

function handleReady() {
  if (!net || !roomCode || host || soloMode) return;
  sendJoin();
}

function handlePresence(list) {
  const items = Array.isArray(list) ? list : [];
  if (items.length) presenceReady = true;
  presence = items.slice().sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
  if (host && !soloMode) host.onPresence(presence);
}

function setStatus(status) {
  if (!status) return;
  connStatus = status;
  renderNow();
}

function applyState(next) {
  if (!next || typeof next !== "object") return;
  game = next;
  if (Number.isFinite(Number(next.serverNow))) {
    clockOffset = Number(next.serverNow) - Date.now();
  }
  if (Array.isArray(next.catalog)) catalog = next.catalog;
  renderNow();
}

function handleIncoming(msg, local) {
  if (!msg || !msg.type) return;
  if (!local && msg.from === me.id) return;
  if (soloMode) {
    if (msg.type === "state") applyState(msg.state);
    return;
  }
  if (msg.type === "error") {
    if (msg.to && msg.to !== me.id) return;
    if (msg.code === "roomFull") {
      showService("Комната заполнена", "В комнате уже достаточно игроков.");
      return;
    }
    if (msg.code === "gameStarted") {
      showService("Игра уже началась", "Подключиться можно только в лобби комнаты.");
      return;
    }
    toast(msg.message || "Ошибка.");
    return;
  }
  if (msg.type === "state") {
    if (host && !local) return;
    if (msg.to && msg.to !== me.id && !local) return;
    if (!host && msg.state?.hostId && msg.from !== msg.state.hostId) return;
    applyState(msg.state);
    return;
  }
  if (host) {
    host.receive(msg);
  }
}

// --- host missing and room checks ---

function presenceHasHost() {
  if (!game?.hostId) return true;
  return presence.some((item) => item.id === game.hostId);
}

function updateHostMissing(now) {
  if (soloMode || host || !game || !roomCode) {
    hostMissingSince = 0;
    hostWasMissing = false;
    return false;
  }
  if (presenceHasHost()) {
    hostMissingSince = 0;
    hostWasMissing = false;
    return false;
  }
  if (!hostMissingSince) hostMissingSince = now;
  hostWasMissing = now - hostMissingSince >= HOST_GRACE_MS;
  return hostWasMissing;
}

function pausedInfo(hostMissing) {
  if (!game || soloMode || host) return null;
  if (game.phase === "lobby" || game.phase === "final") return null;
  if (!hostMissing) return null;
  return {
    title: "Пауза",
    text: "Хост отключился. Игра остановлена. Ждём возвращения хоста.",
  };
}

function selectedMap() {
  const id = game?.settings?.mapId || GAME.defaultMapId;
  return maps.get(id) || defaultMap();
}

function buildView() {
  const online = soloMode || connStatus === "online";
  return {
    inRoom: soloMode || !!roomCode,
    state: game,
    me,
    isHost: !!host,
    solo: soloMode,
    roomCode,
    status: soloMode ? "online" : connStatus,
    statusOnline: online,
    presence,
    clockOffset,
    hostMissing: hostWasMissing,
    pausedInfo: pausedInfo(hostWasMissing),
    service,
    catalog,
    packsError,
    check: game?.check || (host ? host.checkAvailability() : null),
    map: selectedMap(),
    mapOptions: [...maps.values()].map((item) => ({
      id: item.id,
      name: item.name,
      players: item.players,
      regions: item.regions.length,
    })),
    mapPlayers: selectedMap()?.players || GAME.defaultPlayers,
  };
}

let currentView = null;

function renderNow() {
  currentView = buildView();
  render(currentView);
}

// --- actions from UI ---

function sendIntent(type, data = {}) {
  if (host) {
    host.receive({ type, from: me.id, ...data });
    return;
  }
  net?.send(type, data);
}

const actions = {
  onCreate(name) {
    startRoom(makeCode(), name, { creating: true });
  },
  onJoin(name, code) {
    startRoom(code, name);
  },
  onSolo(name) {
    startSolo(name);
  },
  onPick(regionId) {
    sendIntent("pick", { regionId });
  },
  onAnswer(value) {
    sendIntent("answer", { value });
  },
  onReady() {
    sendIntent("ready");
  },
  onSettings(patch) {
    if (!host) return;
    host.setSettings(patch);
  },
  onStart() {
    if (!host) return;
    const state = host.state();
    const check = host.checkAvailability(state?.settings);
    if (!check.ok) {
      toast(`Не хватает вопросов: ${check.missing.join("; ")}.`);
      return;
    }
    host.startMatch();
  },
  onRematch() {
    if (host) host.rematch();
  },
  onToLobby() {
    if (host) host.toLobby();
  },
  async onCopy() {
    if (soloMode || !roomCode) return;
    const url = location.origin + location.pathname + "?room=" + roomCode;
    try {
      await navigator.clipboard.writeText(url);
      toast("Ссылка скопирована");
    } catch {
      window.prompt("Ссылка на комнату:", url);
    }
  },
  onLeave() {
    leaveRoom();
  },
  onServiceHome() {
    leaveRoom({ notify: false, keepCode: false });
  },
};

async function leaveRoom({ notify = true, keepCode = false } = {}) {
  const code = roomCode;
  if (notify && net && !host && !soloMode && game) {
    net.send("leave", {});
    await sleep(70);
  }
  if (host) {
    if (host.solo || notify) host.clearStore();
    host.destroy();
    host = null;
  }
  if (code && !soloMode) removeHostStore(code);
  closeNet();
  game = null;
  presence = [];
  catalog = [];
  packsError = "";
  clockOffset = 0;
  connStatus = "connecting";
  soloMode = false;
  roomCode = "";
  service = null;
  hostMissingSince = 0;
  hostWasMissing = false;
  roomStartedAt = 0;
  joinedAtNotified = 0;
  presenceReady = false;
  history.replaceState(null, "", location.pathname);
  setInvite(keepCode && code ? code : "");
  renderNow();
}

// --- background checks ---

function backgroundCheck() {
  if (!soloMode && roomCode) {
    const now = Date.now();
    const missing = updateHostMissing(now);
    if (net && !host && !service) {
      if (!game && connStatus === "online") {
        if (now - roomStartedAt > NOT_FOUND_MS) {
          showService(
            "Комната не найдена",
            "Проверьте код комнаты или создайте новую комнату."
          );
        } else if (now - joinedAtNotified > 1500) {
          joinedAtNotified = now;
          sendJoin();
        }
      } else if (game && !game.players?.some((player) => player.id === me.id)) {
        if (now - joinedAtNotified > 1500) {
          joinedAtNotified = now;
          sendJoin();
        }
      }
    }
    const key = JSON.stringify({
      status: connStatus,
      presence: presence.map((item) => item.id),
      missing,
      service: service?.title || "",
      host: !!host,
    });
    if (key !== lastAutoKey) {
      lastAutoKey = key;
      renderNow();
    }
  }
  if (currentView) updateTimer(currentView);
  if (game && !soloMode && roomCode && !host) {
    const fresh = buildView();
    const key = JSON.stringify({
      paused: fresh.pausedInfo?.title || "",
      missing: fresh.hostMissing,
      service: fresh.service?.title || "",
    });
    if (key !== backgroundCheck.pauseKey) {
      backgroundCheck.pauseKey = key;
      currentView = fresh;
      render(currentView);
    }
  }
}

async function init() {
  initTheme();
  if (CONFIG_OK) supabase = createSupabase();
  try {
    await loadMaps();
  } catch (error) {
    console.error(error);
  }
  initUi({ map: defaultMap(), handlers: actions });
  document.getElementById("nickname").value = me.name;

  const params = new URLSearchParams(location.search);
  const invited = normalizeCode(params.get("room"));
  const solo = params.has("solo");
  if (invited && !solo) setInvite(invited);
  else setInvite("");

  if (!CONFIG_OK) {
    setJoinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
  }
  renderNow();

  if (solo) {
    startSolo(me.name || "Игрок");
  } else if (
    invited &&
    hadTabSession &&
    me.name &&
    CONFIG_OK &&
    /^[A-Z0-9]{4,8}$/.test(invited)
  ) {
    startRoom(invited, me.name);
  }

  setInterval(backgroundCheck, 250);

  window.addEventListener("pagehide", () => {
    host?.saveSnapshot();
    net?.close();
  });
}

init();
