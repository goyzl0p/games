// Клиент игры: экраны, интерфейс, сетевые сообщения и роль хоста.

import {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  createSupabase,
} from "../shared/supabase.js";
import { initTheme } from "../shared/theme.js";
import { WORD_THEMES } from "./words.js";
import { Room } from "./net.js";
import { Host } from "./host.js";
import { Board } from "./board.js";

const $ = (id) => document.getElementById(id);

const PALETTE = [
  "#111827",
  "#6b7280",
  "#ffffff",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#84cc16",
  "#22c55e",
  "#14b8a6",
  "#0ea5e9",
  "#3b82f6",
  "#6366f1",
  "#a855f7",
  "#ec4899",
  "#78350f",
];

const DURATIONS = [60, 90, 120];

// --- состояние приложения ---

let supabase = null;
let net = null;
let host = null;
let game = null;
let players = [];
let myWord = "";
let roomCode = "";
let connStatus = "connecting";
let lastPhaseKey = "none";
let mySyncAsked = false;
let starting = false;

const me = {
  id: readSession("crocodile:pid", makeId),
  name: localStorage.getItem("crocodile:name") || "",
  joinedAt: Date.now(),
};

const themeInputs = [];

const board = new Board($("board"), {
  onStart: (stroke) =>
    net?.send("stroke-begin", {
      id: stroke.id,
      color: stroke.color,
      width: stroke.width,
    }),
  onPoints: (stroke, points) =>
    net?.send("stroke-points", { id: stroke.id, points }),
  onEnd: (stroke) => net?.send("stroke-end", { id: stroke.id }),
  onFill: (stroke) =>
    net?.send("fill", {
      id: stroke.id,
      color: stroke.color,
      point: [stroke.points[0], stroke.points[1]],
    }),
  onUndo: (len) => net?.send("undo", { len }),
  onClear: () => net?.send("clear", {}),
});

// --- утилиты ---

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

function byJoin(a, b) {
  return (
    (a.joinedAt || 0) - (b.joinedAt || 0) ||
    String(a.id).localeCompare(String(b.id))
  );
}

function nameOf(id) {
  const player = players.find((item) => item.id === id);
  if (player) return player.name;
  return game?.names?.[id] || "Игрок";
}

function colorFor(id) {
  let hash = 0;
  for (let i = 0; i < String(id).length; i += 1) {
    hash = (hash * 31 + String(id).charCodeAt(i)) % 360;
  }
  return `hsl(${hash} 62% 42%)`;
}

function isDrawer() {
  return !!game && game.phase === "drawing" && game.drawerId === me.id;
}

function isHost() {
  return !!host;
}

// --- подключение и роль хоста ---

function onPresence(list) {
  players = list.slice().sort(byJoin);
  syncHostRole();
  host?.onPlayers(players);
  render();
}

function syncHostRole() {
  if (!players.length) return;
  const expected = players[0].id;
  if (expected === me.id) {
    if (!host) {
      host = new Host({
        me,
        getPlayers: () => players,
        baseState: game,
        send: (msg) => net?.send(msg.type, msg),
        deliver: (msg) => handleIncoming(msg, true),
      });
      host.start();
      game = host.state;
    }
  } else if (host) {
    host.destroy();
    host = null;
  }
}

function handleIncoming(msg, local) {
  if (!msg || !msg.type) return;
  if (!local && msg.from === me.id) return;

  switch (msg.type) {
    case "state":
      if (host && !local) return;
      game = msg.state;
      if (!game || game.phase !== "drawing") myWord = "";
      render();
      break;
    case "word":
      if (msg.to === me.id) {
        myWord = msg.word || "";
        renderWord(game);
      }
      break;
    case "chat":
      appendChat(msg);
      break;
    case "guess":
    case "pick":
      host?.receive(msg);
      break;
    case "start":
      if (host) host.startGame();
      break;
    case "restart":
      if (host) host.restart();
      break;
    case "lobby":
      if (host) host.toLobby();
      break;
    case "settings":
      if (host) host.setSettings(msg.settings);
      break;
    case "stroke-begin":
      if (!isDrawer()) board.remoteBegin(msg);
      break;
    case "stroke-points":
      if (!isDrawer()) board.remotePoints(msg);
      break;
    case "stroke-end":
      if (!isDrawer()) board.remoteEnd(msg);
      break;
    case "fill":
      if (!isDrawer()) board.remoteFill(msg);
      break;
    case "undo":
      if (!isDrawer()) board.remoteUndo(msg.len);
      break;
    case "clear":
      if (!isDrawer()) board.remoteClear();
      break;
    case "sync-req":
      if (isDrawer()) sendSync();
      break;
    case "draw-sync":
      if (!isDrawer()) board.loadSync(msg);
      break;
    default:
      break;
  }
}

function sendSync() {
  const strokes = board.snapshot();
  if (!strokes.length) return;

  // Split by stroke count and point count, so one message stays small.
  let chunk = [];
  let points = 0;
  let first = true;
  const flush = () => {
    if (!chunk.length) return;
    net?.send("draw-sync", { strokes: chunk, first });
    first = false;
    chunk = [];
    points = 0;
  };

  for (const stroke of strokes) {
    const size = stroke.points?.length || 0;
    if (chunk.length && (chunk.length >= 40 || points + size > 3000)) flush();
    chunk.push(stroke);
    points += size;
  }
  flush();
}

function askForSync() {
  if (mySyncAsked || !net) return;
  mySyncAsked = true;
  setTimeout(() => {
    if (game?.phase === "drawing" && game.drawerId !== me.id && net) {
      net.send("sync-req", {});
    }
  }, 500);
}

function setStatus(status) {
  if (status) connStatus = status;
  const el = $("status");
  if (connStatus === "online") {
    el.textContent = `онлайн · ${players.length}`;
  } else if (connStatus === "reconnecting") {
    el.textContent = "переподключение…";
  } else if (connStatus === "offline") {
    el.textContent = "нет связи";
  } else {
    el.textContent = "подключение…";
  }
  el.dataset.state = connStatus;
}

// --- экран входа ---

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
    joinError("Введите никнейм.");
    $("nickname").focus();
    return null;
  }
  joinError("");
  return value;
}

async function startRoom(code, name) {
  if (starting) return;
  starting = true;
  joinError("");

  if (!CONFIG_OK) {
    joinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
    starting = false;
    return;
  }

  me.name = name;
  me.joinedAt = Date.now();
  localStorage.setItem("crocodile:name", name);

  const previous = net;
  net = null;
  await previous?.close();

  host?.destroy();
  host = null;
  game = null;
  players = [];
  myWord = "";
  roomCode = code;
  lastPhaseKey = "none";
  mySyncAsked = false;
  board.reset();
  clearChat();

  $("screen-join").classList.add("hidden");
  $("screen-game").classList.remove("hidden");
  window.requestAnimationFrame(() => board.resize());
  history.replaceState(null, "", "?room=" + code);
  setStatus("connecting");
  render();

  net = new Room(supabase, code, me, {
    onMessage: (msg) => handleIncoming(msg, false),
    onPresence,
    onStatus: setStatus,
  });
  net.connect();
  starting = false;
}

// --- интерфейс игры ---

function render() {
  const g = game;
  const drawer = isDrawer();

  $("room-label").textContent = roomCode || "—";
  setStatus();

  const lobby = !g || g.phase === "lobby";
  $("lobby-overlay").classList.toggle("hidden", !lobby);
  $("results-overlay").classList.toggle("hidden", g?.phase !== "results");
  $("choose-overlay").classList.toggle("hidden", g?.phase !== "choosing");
  $("reveal-overlay").classList.toggle("hidden", g?.phase !== "reveal");
  $("tools").classList.toggle("hidden", !drawer);

  board.setInteractive(drawer);

  renderWord(g);
  renderTimer(g);
  renderRound(g);
  renderPlayers();
  if (lobby) renderLobby();
  if (g?.phase === "choosing") renderChoices(g);
  if (g?.phase === "reveal") renderReveal(g);
  if (g?.phase === "results") renderResults(g);

  maybeResetBoard();
}

function renderWord(g) {
  const el = $("word-display");
  el.classList.remove("masked");
  if (!g) {
    el.textContent = "…";
    return;
  }
  if (g.phase === "drawing") {
    if (g.drawerId === me.id) {
      el.textContent = myWord || "…";
    } else {
      el.textContent = g.masked || "";
      el.classList.add("masked");
    }
  } else if (g.phase === "choosing") {
    el.textContent =
      g.drawerId === me.id
        ? "Выбери слово"
        : `${nameOf(g.drawerId)} выбирает слово`;
  } else if (g.phase === "reveal") {
    el.textContent = g.reveal?.word || "";
  } else {
    el.textContent = "";
  }
}

function renderTimer(g) {
  const el = $("timer");
  if (!g || (g.phase !== "drawing" && g.phase !== "choosing")) {
    el.textContent = "";
    el.classList.remove("urgent");
    return;
  }
  el.textContent = `${Math.max(0, g.remaining)}с`;
  el.classList.toggle("urgent", g.phase === "drawing" && g.remaining <= 10);
}

function renderRound(g) {
  const el = $("round-info");
  if (!g) {
    el.textContent = "";
    return;
  }
  if (g.phase === "choosing" || g.phase === "drawing" || g.phase === "reveal") {
    el.textContent = `Круг ${g.roundNo}/${g.settings.rounds} · рисует ${nameOf(
      g.drawerId
    )}`;
  } else if (g.phase === "results") {
    el.textContent = "Игра окончена";
  } else {
    el.textContent = "";
  }
}

function renderPlayers() {
  const box = $("players");
  box.innerHTML = "";
  const g = game;
  const list = players.slice().sort((a, b) => {
    const sa = g?.scores?.[a.id] || 0;
    const sb = g?.scores?.[b.id] || 0;
    return sb - sa || byJoin(a, b);
  });

  for (const player of list) {
    const row = document.createElement("div");
    row.className = "player" + (player.id === me.id ? " me" : "");

    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.style.background = colorFor(player.id);
    avatar.textContent = (player.name || "?").slice(0, 1).toUpperCase();

    const name = document.createElement("span");
    name.className = "player-name";
    name.textContent = player.name;

    const score = document.createElement("span");
    score.className = "player-score";
    score.textContent = String(g?.scores?.[player.id] || 0);

    row.append(avatar, name);

    if (g?.drawerId === player.id && g.phase !== "lobby") {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.title = "Рисует";
      badge.textContent = "✏️";
      row.appendChild(badge);
    }
    if (g?.guessed?.includes(player.id)) {
      const badge = document.createElement("span");
      badge.className = "badge ok";
      badge.title = "Угадал";
      badge.textContent = "✓";
      row.appendChild(badge);
    }
    if (g?.hostId === player.id) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.title = "Хост";
      badge.textContent = "👑";
      row.appendChild(badge);
    }

    row.appendChild(score);
    box.appendChild(row);
  }

  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "muted small";
    empty.textContent = "Пока никого…";
    box.appendChild(empty);
  }
}

let choicesSignature = "";

function renderChoices(g) {
  const signature = `${g.turn}:${(g.choices || []).join("|")}`;
  if (signature !== choicesSignature) {
    choicesSignature = signature;
    const box = $("word-choices");
    box.innerHTML = "";
    if (g.drawerId === me.id) {
      for (const word of g.choices || []) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "choice";
        button.textContent = word;
        button.addEventListener("click", () => pickWord(word));
        box.appendChild(button);
      }
    }
  }
  $("choose-hint").textContent =
    g.drawerId === me.id
      ? `Осталось ${Math.max(0, g.remaining)} сек. Если не выбрать, слово выберется само.`
      : `Ждём ${nameOf(g.drawerId)}… ${Math.max(0, g.remaining)} сек.`;
}

function renderReveal(g) {
  $("reveal-word").textContent = g.reveal?.word || "—";
  const box = $("reveal-gains");
  box.innerHTML = "";
  const gains = g.reveal?.gains || [];
  if (!gains.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Никто не угадал.";
    box.appendChild(empty);
    return;
  }
  for (const gain of gains) {
    const row = document.createElement("div");
    row.className = "gain";
    const name = document.createElement("span");
    name.textContent = gain.name + (gain.role === "drawer" ? " (рисовал)" : "");
    const points = document.createElement("b");
    points.textContent = `+${gain.points}`;
    row.append(name, points);
    box.appendChild(row);
  }
}

function renderLobby() {
  const g = game;
  const settings =
    g?.settings || {
      themes: Object.keys(WORD_THEMES),
      duration: 90,
      rounds: 2,
    };
  const hostMode = isHost();

  $("lobby-info").textContent = g
    ? `Игроков: ${players.length}. Комната ${roomCode}.`
    : "Ждём хоста комнаты…";

  for (const input of themeInputs) {
    input.checked = settings.themes.includes(input.value);
    input.disabled = !hostMode;
  }

  const durations = $("durations");
  for (const button of durations.children) {
    button.classList.toggle(
      "active",
      Number(button.dataset.value) === Number(settings.duration)
    );
    button.disabled = !hostMode;
  }

  const rounds = Math.min(99, Math.max(1, Number(settings.rounds) || 2));
  const roundsInput = $("rounds-input");
  if (document.activeElement !== roundsInput) {
    roundsInput.value = String(rounds);
  }
  roundsInput.disabled = !hostMode;
  $("rounds-minus").disabled = !hostMode || rounds <= 1;
  $("rounds-plus").disabled = !hostMode || rounds >= 99;

  $("btn-start").disabled = !hostMode || players.length < 2;
  if (!hostMode) {
    $("lobby-note").textContent = "Настройками управляет хост комнаты.";
  } else if (players.length < 2) {
    $("lobby-note").textContent =
      "Нужно минимум 2 игрока. Откройте вторую вкладку или позовите друга.";
  } else {
    $("lobby-note").textContent = "Вы хост. Проверьте настройки и нажмите старт.";
  }
}

function renderResults(g) {
  const box = $("results-list");
  box.innerHTML = "";
  for (const [index, item] of (g.results || []).entries()) {
    const row = document.createElement("li");
    const place = document.createElement("span");
    place.className = "place";
    place.textContent = index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `${index + 1}.`;
    const name = document.createElement("span");
    name.className = "res-name";
    name.textContent = item.name;
    if (item.id === me.id) name.textContent += " (ты)";
    const score = document.createElement("b");
    score.textContent = String(item.score);
    row.append(place, name, score);
    box.appendChild(row);
  }
  $("btn-again").disabled = players.length < 2;
  $("btn-lobby").disabled = false;
}

function maybeResetBoard() {
  const key = game ? `${game.turn}:${game.roundNo}:${game.phase}` : "none";
  if (key === lastPhaseKey) return;
  lastPhaseKey = key;
  mySyncAsked = false;
  if (
    !game ||
    game.phase === "lobby" ||
    game.phase === "results" ||
    game.phase === "choosing"
  ) {
    board.reset();
    return;
  }
  if (game.phase === "drawing" && game.drawerId !== me.id) askForSync();
}

// --- чат ---

function clearChat() {
  $("chat-log").innerHTML = "";
}

function appendChat(msg) {
  if (msg.to && msg.to !== me.id) return;
  if (msg.restricted && !isDrawer() && !game?.guessed?.includes(me.id)) return;

  const log = $("chat-log");
  const row = document.createElement("div");
  row.className = "msg";
  if (msg.kind === "system") row.classList.add("system");
  if (msg.kind === "hint") row.classList.add("hint");

  if (msg.kind === "system" || msg.kind === "hint") {
    row.textContent = msg.text || "";
  } else {
    const name = document.createElement("span");
    name.className = "msg-name";
    name.style.color = colorFor(msg.playerId || msg.from || msg.name);
    name.textContent = (msg.name || "Игрок") + ":";
    const text = document.createElement("span");
    text.textContent = " " + (msg.text || "");
    row.append(name, text);
  }

  log.appendChild(row);
  while (log.childElementCount > 200) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;
}

function sendChat(text) {
  const msg = { type: "guess", text };
  if (host) host.receive({ ...msg, from: me.id });
  else net?.send("guess", { text });
}

function pickWord(word) {
  if (host) host.receive({ type: "pick", from: me.id, word });
  else net?.send("pick", { word });
}

// --- настройки лобби ---

function pushSettings(patch) {
  if (!host) return;
  const base = game?.settings || {
    themes: Object.keys(WORD_THEMES),
    duration: 90,
    rounds: 2,
  };
  host.setSettings({ ...base, ...patch });
}

function roundsValue() {
  return Math.min(99, Math.max(1, Number(game?.settings?.rounds) || 2));
}

function applyRounds(value) {
  if (!host) return;
  const next = Math.min(
    99,
    Math.max(1, Math.round(Number(value) || roundsValue()))
  );
  $("rounds-input").value = String(next);
  pushSettings({ rounds: next });
}

function buildThemes() {
  const box = $("themes");
  for (const theme of Object.keys(WORD_THEMES)) {
    const label = document.createElement("label");
    label.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = theme;
    input.addEventListener("change", () => {
      if (!host) return;
      const themes = themeInputs
        .filter((item) => item.checked)
        .map((item) => item.value);
      if (!themes.length) {
        input.checked = true;
        return;
      }
      pushSettings({ themes });
    });
    const text = document.createElement("span");
    text.textContent = theme;
    label.append(input, text);
    box.appendChild(label);
    themeInputs.push(input);
  }
}

function buildSeg(container, values, format, field) {
  for (const value of values) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "seg-btn";
    button.dataset.value = String(value);
    button.textContent = format(value);
    button.addEventListener("click", () => {
      if (!host) return;
      pushSettings({ [field]: value });
    });
    container.appendChild(button);
  }
}

// --- рисование ---

function buildPalette() {
  const box = $("palette");
  for (const color of PALETTE) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "swatch";
    button.style.background = color;
    button.dataset.color = color;
    button.title = color;
    button.addEventListener("click", () => {
      board.setColor(color);
      // Keep the fill tool active: people often pick a fill color after
      // choosing the fill tool. The eraser does not use color, so it
      // switches back to the brush.
      if (board.mode === "eraser") board.setMode("brush");
      updateTools();
    });
    box.appendChild(button);
  }
  $("color-picker").value = board.color;
  updateTools();
}

function updateTools() {
  const mode = board.mode;
  for (const button of $("palette").children) {
    button.classList.toggle("active", button.dataset.color === board.color);
  }

  const custom = $("custom-color");
  custom.style.setProperty("--picked", board.color);
  custom.classList.toggle("active", !PALETTE.includes(board.color));
  $("color-picker").value = board.color;

  for (const button of $("sizes").children) {
    button.classList.toggle(
      "active",
      Number(button.dataset.size) === board.width
    );
  }
  $("btn-eraser").classList.toggle("active", mode === "eraser");
  $("btn-fill").classList.toggle("active", mode === "fill");
}

// --- запуск ---

function init() {
  initTheme();

  if (!CONFIG_OK) {
    joinError("Вставьте SUPABASE_URL и SUPABASE_ANON_KEY в shared/supabase.js.");
    $("btn-create").disabled = true;
    $("btn-join").disabled = true;
  } else {
    supabase = createSupabase();
  }

  $("nickname").value = me.name;
  buildThemes();
  buildSeg($("durations"), DURATIONS, (value) => `${value} сек`, "duration");
  buildPalette();
  updateTools();

  const params = new URLSearchParams(location.search);
  const invited = (params.get("room") || "").toUpperCase();
  if (invited) $("room-code").value = invited;

  $("btn-create").addEventListener("click", () => {
    const name = readName();
    if (!name) return;
    startRoom(makeCode(), name);
  });

  $("btn-join").addEventListener("click", () => {
    const name = readName();
    if (!name) return;
    const code = $("room-code").value.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) {
      joinError("Код комнаты: 4–8 букв или цифр.");
      $("room-code").focus();
      return;
    }
    startRoom(code, name);
  });

  $("room-code").addEventListener("input", (event) => {
    event.target.value = event.target.value
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8);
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

  $("btn-leave").addEventListener("click", leaveRoom);

  $("btn-start").addEventListener("click", () => {
    if (host) host.startGame();
  });

  $("btn-again").addEventListener("click", () => {
    if (host) host.restart();
    else net?.send("restart", {});
  });

  $("btn-lobby").addEventListener("click", () => {
    if (host) host.toLobby();
    else net?.send("lobby", {});
  });

  $("rounds-minus").addEventListener("click", () => applyRounds(roundsValue() - 1));
  $("rounds-plus").addEventListener("click", () => applyRounds(roundsValue() + 1));
  $("rounds-input").addEventListener("input", (event) => {
    if (!host) return;
    const value = parseInt(event.target.value, 10);
    if (Number.isFinite(value) && value >= 1 && value <= 99) {
      pushSettings({ rounds: value });
    }
  });
  $("rounds-input").addEventListener("change", (event) => {
    applyRounds(event.target.value);
  });

  $("chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = $("chat-input").value.trim();
    if (!text) return;
    $("chat-input").value = "";
    sendChat(text);
  });

  $("btn-eraser").addEventListener("click", () => {
    board.setMode(board.mode === "eraser" ? "brush" : "eraser");
    updateTools();
  });

  $("btn-fill").addEventListener("click", () => {
    board.setMode(board.mode === "fill" ? "brush" : "fill");
    updateTools();
  });

  const pickColor = (event) => {
    board.setColor(event.target.value);
    if (board.mode === "eraser") board.setMode("brush");
    updateTools();
  };
  $("color-picker").addEventListener("input", pickColor);
  $("color-picker").addEventListener("change", pickColor);

  $("btn-undo").addEventListener("click", () => board.undo());
  $("btn-clear").addEventListener("click", () => board.clear());

  for (const button of $("sizes").children) {
    button.addEventListener("click", () => {
      board.setWidth(Number(button.dataset.size));
      updateTools();
    });
  }

  window.addEventListener("pagehide", () => {
    net?.close();
  });

  render();
}

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 1800);
}

async function leaveRoom() {
  const closing = net;
  net = null;
  host?.destroy();
  host = null;
  game = null;
  players = [];
  myWord = "";
  roomCode = "";
  lastPhaseKey = "none";
  mySyncAsked = false;
  board.reset();
  clearChat();
  await closing?.close();
  $("screen-game").classList.add("hidden");
  $("screen-join").classList.remove("hidden");
  history.replaceState(null, "", location.pathname);
  connStatus = "connecting";
  setStatus("offline");
  render();
}

init();
