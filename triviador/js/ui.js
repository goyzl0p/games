// Drawing and DOM events. All game rules live in engine.js.

import { GAME } from "./config.js";

const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";

let mapData = null;
let actions = null;
let lastView = null;
let inviteCode = "";
let regionRefs = new Map();
let sentAnswerKey = "";
let sentPickKey = "";
let sentReadyKey = "";
let lastQuestionKey = "";
let localJoinError = "";

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }
  return el;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function initialOf(name) {
  return String(name || "?").trim().slice(0, 1).toUpperCase() || "?";
}

function playerName(state, id) {
  return state.players.find((player) => player.id === id)?.name || "Игрок";
}

function buildMap() {
  const host = $("map");
  host.replaceChildren();
  regionRefs = new Map();
  if (!mapData) return;
  const svg = svgEl("svg", {
    viewBox: mapData.viewBox || "0 0 800 600",
    role: "img",
    "aria-label": mapData.name || "Карта",
  });
  svg.append(
    svgEl("rect", {
      class: "map-sea",
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      rx: 28,
    })
  );
  if (mapData.outline) {
    svg.append(svgEl("path", { class: "map-outline", d: mapData.outline }));
  }
  const pathsLayer = svgEl("g", { class: "map-paths" });
  const pathMap = new Map();
  for (const region of mapData.regions) {
    const g = svgEl("g", { class: "region", "data-region": region.id });
    const path = svgEl("path", { d: region.path, class: "region-path", "data-region": region.id });
    g.append(path);
    pathsLayer.append(g);
    pathMap.set(region.id, path);
  }
  svg.append(pathsLayer);

  const labelsLayer = svgEl("g", { class: "map-labels" });
  for (const region of mapData.regions) {
    const refs = {};
    refs.path = pathMap.get(region.id);
    const hitWidth = region.name.length * 9 + 14;
    refs.hit = svgEl("rect", {
      x: region.labelX - hitWidth / 2,
      y: region.labelY - 16,
      width: hitWidth,
      height: 26,
      rx: 6,
      class: "label-hit",
      "data-region": region.id,
    });
    refs.name = svgEl("text", {
      x: region.labelX,
      y: region.labelY - 8,
      class: "region-name",
      "text-anchor": "middle",
    });
    refs.name.textContent = region.name;
    refs.star = svgEl("text", {
      x: region.labelX,
      y: region.labelY - 24,
      class: "region-star",
      "text-anchor": "middle",
    });
    refs.star.textContent = "★";
    refs.circle = svgEl("circle", {
      cx: region.labelX,
      cy: region.labelY + 13,
      r: 13,
      class: "region-badge",
    });
    refs.initial = svgEl("text", {
      x: region.labelX,
      y: region.labelY + 18,
      class: "region-initial",
      "text-anchor": "middle",
    });
    refs.lives = svgEl("text", {
      x: region.labelX,
      y: region.labelY + 38,
      class: "region-lives",
      "text-anchor": "middle",
    });
    labelsLayer.append(refs.hit, refs.name, refs.star, refs.circle, refs.initial, refs.lives);
    regionRefs.set(region.id, refs);
  }
  svg.append(labelsLayer);
  const compass = svgEl("g", {
    class: "map-compass",
    transform: "translate(742 68)",
  });
  compass.append(
    svgEl("circle", { r: 24, class: "compass-ring" }),
    svgEl("path", { d: "M 0 -19 L 5 0 L 0 19 L -5 0 Z", class: "compass-needle" }),
    svgEl("path", { d: "M -19 0 L 0 5 L 19 0 L 0 -5 Z", class: "compass-cross" })
  );
  const north = svgEl("text", { x: 0, y: -30, class: "compass-n", "text-anchor": "middle" });
  north.textContent = "N";
  compass.append(north);
  svg.append(compass);
  host.append(svg);

  svg.addEventListener("click", (event) => {
    const target = event.target.closest?.("[data-region]");
    if (!target) return;
    handleMapPick(target.getAttribute("data-region"));
  });
}

function handleMapPick(regionId) {
  const view = lastView;
  if (!view?.state || view.state.phase !== "select") return;
  const active = view.state.active;
  const picker = active.pickerId;
  if (picker !== view.me.id) return;
  if (!active.options.includes(regionId)) return;
  const key = `${active.purpose}:${active.startedAt}`;
  if (sentPickKey === key) return;
  sentPickKey = key;
  actions.onPick(regionId);
  render(lastView);
}

function readName(required = true) {
  const value = $("nickname").value.trim().slice(0, 16);
  if (!value && required) {
    setJoinError("Введите имя.");
    $("nickname").focus();
    return null;
  }
  setJoinError("");
  return value || "Игрок";
}

function normalizeCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
}

export function setJoinError(text) {
  localJoinError = text || "";
  const node = $("join-error");
  node.textContent = localJoinError;
  node.classList.toggle("hidden", !localJoinError);
}

export function setInvite(code) {
  inviteCode = normalizeCode(code);
  const invited = !!inviteCode;
  $("invite-code").textContent = inviteCode;
  $("join-invite").classList.toggle("hidden", !invited);
  $("join-invite-actions").classList.toggle("hidden", !invited);
  $("join-main").classList.toggle("hidden", invited);
  $("join-code-row").classList.add("hidden");
  $("btn-join-toggle").classList.remove("hidden");
}

function showToast(text) {
  const node = $("toast");
  node.textContent = text;
  node.classList.remove("hidden");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => node.classList.add("hidden"), 2200);
}

export function toast(text) {
  showToast(text);
}

export function initUi({ map, handlers }) {
  mapData = map;
  actions = handlers;
  buildMap();

  $("btn-join-toggle").addEventListener("click", () => {
    if (inviteCode) return;
    $("join-code-row").classList.remove("hidden");
    $("btn-join-toggle").classList.add("hidden");
    $("room-code").focus();
  });

  $("btn-create").addEventListener("click", () => {
    const name = readName(true);
    if (name) actions.onCreate(name);
  });

  $("btn-join").addEventListener("click", () => {
    const name = readName(true);
    if (!name) return;
    const code = normalizeCode($("room-code").value);
    if (!/^[A-Z0-9]{4,8}$/.test(code)) {
      setJoinError("Код комнаты: 4–8 букв или цифр.");
      $("room-code").focus();
      return;
    }
    actions.onJoin(name, code);
  });

  $("btn-join-invite").addEventListener("click", () => {
    const name = readName(true);
    if (!name) return;
    if (!inviteCode) {
      setJoinError("Нет кода комнаты.");
      return;
    }
    actions.onJoin(name, inviteCode);
  });

  $("btn-solo").addEventListener("click", () => {
    const name = readName(false);
    if (name) actions.onSolo(name);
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
    else if (!$("join-code-row").classList.contains("hidden")) $("btn-join").click();
    else $("btn-create").click();
  });

  for (const id of ["map-select"]) {
    $(id).addEventListener("change", (event) => {
      actions.onSettings({ mapId: event.target.value });
    });
  }

  $("btn-copy").addEventListener("click", () => actions.onCopy());
  $("btn-leave").addEventListener("click", () => actions.onLeave());
  $("btn-service-home").addEventListener("click", () => actions.onServiceHome());
  $("btn-start").addEventListener("click", () => actions.onStart());
  $("btn-rematch").addEventListener("click", () => actions.onRematch());
  $("btn-to-lobby").addEventListener("click", () => actions.onToLobby());

  $("rounds-minus").addEventListener("click", () => {
    const current = Number($("rounds-input").value) || GAME.battleRounds;
    actions.onSettings({ battleRounds: Math.max(1, current - 1) });
  });
  $("rounds-plus").addEventListener("click", () => {
    const current = Number($("rounds-input").value) || GAME.battleRounds;
    actions.onSettings({ battleRounds: Math.min(9, current + 1) });
  });
  $("rounds-input").addEventListener("change", (event) => {
    actions.onSettings({ battleRounds: Number(event.target.value) || GAME.battleRounds });
  });

  for (const [id, field] of [
    ["timer-number", "number"],
    ["timer-choice", "choice"],
    ["timer-select", "select"],
  ]) {
    $(id).addEventListener("change", (event) => {
      const value = Number(event.target.value) || GAME.timers[field];
      actions.onSettings({ timers: { [field]: value } });
    });
  }

  $("number-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = $("answer-input").value.trim().replace(",", ".");
    if (!raw) return;
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      showToast("Введите число.");
      return;
    }
    submitAnswer(value);
  });

  $("btn-ready").addEventListener("click", () => {
    const view = lastView;
    if (!view?.state || view.state.phase !== "reveal") return;
    const key = String(view.state.active.startedAt);
    if (sentReadyKey === key) return;
    sentReadyKey = key;
    actions.onReady();
    render(view);
  });
}

function submitAnswer(value) {
  const view = lastView;
  if (!view?.state || view.state.phase !== "question") return;
  const active = view.state.active;
  const key = questionKey(active);
  if (sentAnswerKey === key) return;
  sentAnswerKey = key;
  actions.onAnswer(value);
  render(view);
}

function questionKey(active) {
  return `${active.purpose}:${active.question.id}:${active.startedAt}`;
}

function renderJoin(view) {
  const inRoom = view.inRoom;
  $("screen-join").classList.toggle("hidden", inRoom);
  $("screen-game").classList.toggle("hidden", !inRoom);
  if (!inRoom) {
    if (view.joinError !== undefined) setJoinError(view.joinError);
    if (view.inviteCode !== undefined) setInvite(view.inviteCode);
  }
}

function renderTopbar(view) {
  $("room-label").textContent = view.solo ? "соло" : view.roomCode || "—";
  $("btn-copy").classList.toggle("hidden", view.solo || !view.roomCode);
  const status = $("status");
  if (view.solo) {
    status.textContent = "соло";
    status.dataset.state = "online";
  } else if (view.status === "online") {
    status.textContent = `онлайн · ${view.presence?.length || 0}`;
    status.dataset.state = "online";
  } else if (view.status === "reconnecting") {
    status.textContent = "переподключение…";
    status.dataset.state = "offline";
  } else if (view.status === "offline") {
    status.textContent = "нет связи";
    status.dataset.state = "offline";
  } else {
    status.textContent = "подключение…";
    status.dataset.state = "";
  }

  const banner = $("net-banner");
  const online = view.solo || view.status === "online";
  banner.classList.toggle("hidden", online || !view.inRoom);
  if (!online) {
    banner.textContent =
      view.status === "connecting" ? "Подключение…" : "Нет связи. Переподключение…";
  }
}

function renderPackList(view) {
  const box = $("pack-list");
  box.replaceChildren();
  const catalog = view.catalog || view.state?.catalog || [];
  const settings = view.state?.settings;
  const selected = new Set(settings?.packIds || []);
  const editable = view.isHost && view.state?.phase === "lobby";
  if (!catalog.length) {
    box.append(el("p", "muted small", "Паки не загружены."));
    return;
  }
  for (const pack of catalog) {
    const label = el("label", "pack-item");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = selected.has(pack.id);
    input.disabled = !editable;
    input.addEventListener("change", () => {
      const next = new Set(selected);
      if (input.checked) next.add(pack.id);
      else next.delete(pack.id);
      actions.onSettings({ packIds: [...next] });
    });
    const text = el("span", "pack-text");
    const title = el("span", "pack-title", pack.title);
    const counts = el(
      "span",
      "pack-counts muted small",
      `${pack.counts?.number || 0} числовых · ${pack.counts?.choice || 0} с вариантами`
    );
    text.append(title, counts);
    label.append(input, text);
    box.append(label);
  }
}

function renderLobby(view) {
  const state = view.state;
  const hostMode = view.isHost && state?.phase === "lobby";
  $("lobby-info").textContent = state
    ? `Код комнаты: ${view.solo ? "соло" : view.roomCode}. Игроков: ${state.players.length}/${view.mapPlayers || 3}.`
    : "Подключение к комнате…";

  const errorNode = $("packs-error-lobby");
  errorNode.textContent = view.packsError || "";
  errorNode.classList.toggle("hidden", !view.packsError);

  const playersBox = $("lobby-players");
  playersBox.replaceChildren();
  for (const player of state?.players || []) {
    const row = el("div", "lobby-player");
    const avatar = el("span", "avatar", initialOf(player.name));
    avatar.style.background = player.color;
    const name = el("span", "player-name", player.name + (player.id === view.me.id ? " (вы)" : ""));
    if (player.bot) name.textContent += " · бот";
    const online = el("span", "muted small", player.online ? "в сети" : "нет связи");
    row.append(avatar, name, online);
    playersBox.append(row);
  }

  renderPackList(view);

  const settings = state?.settings;
  const mapSelect = $("map-select");
  const mapSignature = (view.mapOptions || []).map((item) => item.id).join(",");
  if (mapSelect.dataset.signature !== mapSignature) {
    mapSelect.dataset.signature = mapSignature;
    mapSelect.replaceChildren();
    for (const item of view.mapOptions || []) {
      const option = el("option", "", `${item.name} · ${item.regions} обл.`);
      option.value = item.id;
      mapSelect.append(option);
    }
  }
  mapSelect.value = settings?.mapId || mapSelect.options[0]?.value || "";
  mapSelect.disabled = !hostMode;

  const difficultyBox = $("difficulty-options");
  difficultyBox.replaceChildren();
  for (const [key, item] of Object.entries(GAME.difficulty)) {
    const button = el("button", "seg-btn", item.label);
    button.type = "button";
    button.classList.toggle("active", settings?.difficulty === key);
    button.disabled = !hostMode;
    button.addEventListener("click", () => actions.onSettings({ difficulty: key }));
    difficultyBox.append(button);
  }

  const rounds = state?.settings?.battleRounds || GAME.battleRounds;
  const roundsInput = $("rounds-input");
  if (document.activeElement !== roundsInput) roundsInput.value = String(rounds);
  roundsInput.disabled = !hostMode;
  $("rounds-minus").disabled = !hostMode || rounds <= 1;
  $("rounds-plus").disabled = !hostMode || rounds >= 9;

  const timers = state?.settings?.timers || GAME.timers;
  const setTimerInput = (id, value) => {
    const input = $(id);
    if (document.activeElement !== input) input.value = String(value);
    input.disabled = !hostMode;
  };
  setTimerInput("timer-number", timers.number);
  setTimerInput("timer-choice", timers.choice);
  setTimerInput("timer-select", timers.select);

  const check = view.check || state?.check;
  const warning = $("lobby-warning");
  let warnText = "";
  if (view.packsError) warnText = view.packsError;
  else if (check && !check.ok) warnText = `Не хватает вопросов: ${check.missing.join("; ")}.`;
  warning.textContent = warnText;
  warning.classList.toggle("hidden", !warnText);

  const start = $("btn-start");
  const allOnline = !!state && state.players.every((player) => player.online || player.bot);
  const enough = !!state && state.players.length === (view.mapPlayers || GAME.defaultPlayers);
  const canStart =
    hostMode &&
    !!state &&
    check?.ok &&
    enough &&
    allOnline &&
    (view.solo || view.status === "online");
  start.disabled = !canStart;

  let note = "";
  if (!view.isHost && state) note = "Настройками и стартом управляет хост комнаты.";
  else if (!state) note = "Ждём ответа хоста…";
  else if (view.hostMissing) note = "Хост отключился. Ждём его возвращения.";
  else if (view.packsError) note = "Проверьте паки вопросов.";
  else if (!enough) {
    note = `Нужно игроков: ${view.mapPlayers || GAME.defaultPlayers}. Сейчас в комнате: ${state.players.length}.`;
  } else if (!allOnline) note = "Ждём, пока все игроки будут в сети.";
  else if (check && !check.ok) note = "Добавьте вопросы или смените сложность.";
  else note = "Всё готово. Нажмите «Начать игру».";
  $("lobby-note").textContent = note;
}

function renderScoreboard(view) {
  const state = view.state;
  const box = $("scoreboard");
  box.replaceChildren();
  if (!state) return;
  const active = state.active;
  for (const player of state.players) {
    const row = el("div", "score-chip");
    if (player.id === view.me.id) row.classList.add("me");
    if (!player.online) row.classList.add("offline");
    if (active && state.phase === "select" && active.pickerId === player.id) row.classList.add("active");
    if (active && state.phase === "question" && active.targets.includes(player.id)) {
      if (!active.answered.includes(player.id)) row.classList.add("active");
    }
    const avatar = el("span", "avatar", initialOf(player.name));
    avatar.style.background = player.color;
    const info = el("div", "chip-info");
    const name = el("span", "chip-name", player.name + (player.id === view.me.id ? " (вы)" : ""));
    const sub = el(
      "span",
      "chip-sub",
      `${state.regionCounts?.[player.id] || 0} обл.${
        state.capitalCounts?.[player.id] ? ` · ★${state.capitalCounts[player.id]}` : ""
      }${player.bot ? " · бот" : ""}`
    );
    info.append(name, sub);
    const score = el("b", "chip-score", String(state.scores?.[player.id] || 0));
    row.append(avatar, info, score);
    box.append(row);
  }
}

function renderMap(view) {
  const state = view.state;
  if (!mapData) return;
  const meId = view.me.id;
  const active = state?.active;
  const validOptions = new Set(
    state?.phase === "select" && Array.isArray(active?.options) ? active.options : []
  );
  const canPick =
    state?.phase === "select" && active.pickerId === meId && !view.pausedInfo;
  const pickSentKey = state?.phase === "select" ? `${active.purpose}:${active.startedAt}` : "";
  const alreadySent = pickSentKey && sentPickKey === pickSentKey;

  for (const region of mapData.regions) {
    const refs = regionRefs.get(region.id);
    if (!refs) continue;
    const cell = state?.territories?.[region.id] || { owner: null, capital: false, lives: 0 };
    const owner = cell.owner ? state.players.find((player) => player.id === cell.owner) : null;
    if (owner) refs.path.style.setProperty("--region-fill", owner.color);
    else refs.path.style.removeProperty("--region-fill");
    const valid = validOptions.has(region.id);
    const pickable = valid && canPick && !alreadySent;
    refs.path.classList.toggle("capital", !!cell.capital && !!cell.owner);
    refs.path.classList.toggle("valid", valid);
    refs.path.classList.toggle("can-pick", pickable);
    refs.hit.classList.toggle("can-pick", pickable);
    refs.path.classList.toggle("mine", cell.owner === meId);
    refs.path.setAttribute(
      "aria-label",
      `${region.name}${owner ? `, ${owner.name}` : ", свободно"}${cell.capital ? ", столица" : ""}`
    );
    refs.name.textContent = region.name;

    const hasOwner = !!owner;
    refs.circle.style.display = hasOwner ? "" : "none";
    refs.initial.style.display = hasOwner ? "" : "none";
    if (hasOwner) {
      refs.circle.setAttribute("fill", owner.color);
      refs.initial.textContent = initialOf(owner.name);
    }
    const isCapital = !!cell.capital && hasOwner;
    refs.star.style.display = isCapital ? "" : "none";
    refs.lives.style.display = isCapital ? "" : "none";
    if (isCapital) {
      refs.lives.textContent = "♥".repeat(Math.max(0, Number(cell.lives) || 0));
    }
  }
}

function renderSelect(view) {
  const state = view.state;
  const active = state.active;
  const picker = playerName(state, active.pickerId);
  const isMe = active.pickerId === view.me.id;
  const key = `${active.purpose}:${active.startedAt}`;
  const sent = sentPickKey === key;
  let title = "Выбор области";
  let text = "";
  let hint = "";
  if (active.purpose === "capital") {
    title = "Выбор столицы";
    text = isMe
      ? "Выберите свободную область для своей столицы."
      : `${picker} выбирает столицу.`;
  } else if (active.purpose === "expand") {
    title = "Захват земли";
    text = isMe
      ? "Выберите свободную область рядом со своей территорией."
      : `${picker} захватывает свободную область.`;
    hint = isMe ? "Если рядом свободных нет, можно взять любую." : "";
  } else if (active.purpose === "attack") {
    title = "Атака";
    text = isMe
      ? `Выберите область соседа для атаки.`
      : `${picker} выбирает цель атаки.`;
    hint = isMe ? "Можно выбрать только подсвеченную область." : "";
  }
  $("card-title").textContent = title;
  $("select-text").textContent = isMe && sent ? "Выбор отправлен." : text;
  $("select-hint").textContent = isMe && !sent ? hint : "";
}

function renderQuestion(view) {
  const state = view.state;
  const active = state.active;
  const question = active.question;
  const meId = view.me.id;
  const key = questionKey(active);
  if (key !== lastQuestionKey) {
    lastQuestionKey = key;
    $("answer-input").value = "";
  }
  const region = state.attack?.regionName ? ` · ${state.attack.regionName}` : "";
  const captions = {
    duel: `Дуэль${region} · ${playerName(state, active.targets[0])} атакует ${playerName(
      state,
      active.targets[1]
    )}`,
    tiebreak: `Тай-брейк · ${playerName(state, active.targets[0])} против ${playerName(
      state,
      active.targets[1]
    )}`,
  };
  $("card-title").textContent = captions[active.purpose] || "Вопрос";
  $("question-meta").textContent = `${
    question.type === "choice" ? "Один из четырёх" : "Числовой ответ"
  } · сложность ${question.difficulty}/5`;
  $("question-text").textContent = question.q;

  const answered = active.answered.includes(meId);
  const isTarget = active.targets.includes(meId);
  const canAnswer =
    isTarget &&
    !answered &&
    sentAnswerKey !== key &&
    view.statusOnline &&
    !view.pausedInfo;

  const choiceBox = $("choice-options");
  choiceBox.replaceChildren();
  if (question.type === "choice") {
    $("number-form").classList.add("hidden");
    const letters = ["А", "Б", "В", "Г"];
    question.options.forEach((option, index) => {
      const button = el("button", "choice-btn");
      button.type = "button";
      const keyEl = el("span", "choice-key", letters[index] || String(index + 1));
      const textEl = el("span", "choice-text", option);
      button.append(keyEl, textEl);
      button.disabled = !canAnswer;
      button.addEventListener("click", () => submitAnswer(index));
      choiceBox.append(button);
    });
    choiceBox.classList.remove("hidden");
  } else {
    choiceBox.classList.add("hidden");
    $("number-form").classList.remove("hidden");
    $("answer-input").disabled = !canAnswer;
    $("btn-answer").disabled = !canAnswer;
    $("answer-input").placeholder = question.unit ? `Ответ, ${question.unit}` : "Ваш ответ";
    $("answer-unit").textContent = question.unit || "";
  }

  let note = "";
  const opponentId = active.targets.find((id) => id !== meId);
  const opponent = opponentId ? playerName(state, opponentId) : null;
  if (!isTarget) {
    const waiting = active.targets
      .filter((id) => !active.answered.includes(id))
      .map((id) => playerName(state, id));
    note = waiting.length
      ? `Дуэль: отвечают ${active.targets.map((id) => playerName(state, id)).join(" и ")}.`
      : "Ответы получены.";
  } else if (answered || sentAnswerKey === key) {
    const opponentAnswered = opponentId && active.answered.includes(opponentId);
    if (opponentAnswered) note = "Ответы получены, считаем результат…";
    else if (opponent) note = `Ответ принят. Ждём ответ: ${opponent}.`;
    else note = "Ответ принят.";
  } else if (!view.statusOnline) {
    note = "Нет связи с хостом.";
  } else {
    note = question.type === "choice" ? "Выберите один вариант." : "Введите число.";
  }
  $("answer-note").textContent = note;
}

function resultAnswersOrder(view, result) {
  const state = view.state;
  const box = $("result-answers");
  box.replaceChildren();
  if (result.kind === "order") {
    const byId = new Map(result.answers.map((item) => [item.playerId, item]));
    result.ranking.forEach((id, index) => {
      const answer = byId.get(id);
      if (!answer) return;
      const row = el("div", "answer-row");
      const place = el("span", "answer-place", `${index + 1}.`);
      const name = el("span", "answer-name", answer.name);
      const value = el("b", "answer-value", answer.text);
      const meta = el(
        "span",
        "answer-meta muted small",
        answer.missed
          ? "нет ответа"
          : `${answer.distance === 0 ? "точно" : `±${answer.distance}`} · ${(
              answer.elapsedMs / 1000
            ).toFixed(1)} с`
      );
      row.append(place, name, value, meta);
      box.append(row);
    });
    return;
  }
  if (result.kind === "duel") {
    for (const item of result.answers) {
      const answer = item.answer;
      const row = el("div", "answer-row");
      const role = el("span", "answer-role", item.role === "attacker" ? "атака" : "защита");
      const name = el("span", "answer-name", item.name);
      const value = el("b", "answer-value", answer.text);
      const mark = el(
        "span",
        "answer-mark",
        answer.correct ? "✓" : answer.skipped ? "—" : "✗"
      );
      mark.classList.add(answer.correct ? "ok" : answer.skipped ? "neutral" : "bad");
      const meta = el(
        "span",
        "answer-meta muted small",
        answer.skipped
          ? "решение уже принято"
          : answer.missed
            ? "нет ответа"
            : `${(answer.elapsedMs / 1000).toFixed(1)} с`
      );
      row.append(role, name, value, mark, meta);
      box.append(row);
    }
  }
}

function renderResult(view) {
  const state = view.state;
  const active = state.active;
  const result = active.result;
  const head = $("result-head");
  head.replaceChildren();
  const titleMap = {
    capitals: "Порядок выбора столиц",
    expand_order: "Порядок расширения",
    battle_order: "Порядок хода",
  };
  const title =
    result.kind === "duel"
      ? "Итог дуэли"
      : titleMap[result.purpose] || "Результат вопроса";
  head.append(el("h3", "result-title", title));
  $("result-answer").textContent = `Правильный ответ: ${result.correctText}`;
  $("result-explanation").textContent = result.explanation || "";
  $("result-explanation").classList.toggle("hidden", !result.explanation);

  resultAnswersOrder(view, result);

  const outcomeBox = $("result-outcome");
  outcomeBox.replaceChildren();
  if (result.kind === "order") {
    const orderText = result.ranking
      .map((id, index) => `${index + 1}. ${playerName(state, id)}`)
      .join(" · ");
    outcomeBox.append(el("p", "outcome-line", `Очерёдность: ${orderText}`));
  }
  if (result.kind === "duel") {
    const outcome = result.outcome;
    const attacker = playerName(state, outcome.attackerId);
    const defender = playerName(state, outcome.defenderId);
    let text = "";
    if (!outcome.attackerWon) {
      text = `${defender} удержал(а) область «${outcome.regionName}».`;
    } else if (outcome.capitalHit && !outcome.captured) {
      text = `${attacker} снял(а) 1 жизнь столицы «${outcome.regionName}». Осталось жизней: ${outcome.livesLeft}.`;
    } else if (outcome.capitalHit && outcome.captured) {
      text = `${attacker} захватил(а) столицу «${outcome.regionName}». ${defender} остаётся без столицы.`;
    } else {
      text = `${attacker} захватил(а) область «${outcome.regionName}».`;
    }
    outcomeBox.append(el("p", "outcome-line", text));
    if (result.tiebreakFallback) {
      outcomeBox.append(
        el(
          "p",
          "outcome-note muted small",
          "Числовых вопросов на тай-брейк не осталось — победил более быстрый верный ответ."
        )
      );
    }
    if (result.tiebreak) {
      const tb = result.tiebreak;
      outcomeBox.append(el("p", "tb-title", "Тай-брейк"));
      outcomeBox.append(el("p", "tb-question", tb.question.q));
      outcomeBox.append(el("p", "tb-answer", `Правильный ответ: ${tb.correctText}`));
      if (tb.explanation) {
        outcomeBox.append(el("p", "muted small", tb.explanation));
      }
      for (const item of tb.answers) {
        const row = el("div", "answer-row");
        const name = el("span", "answer-name", item.name);
        const value = el("b", "answer-value", item.text);
        const meta = el(
          "span",
          "answer-meta muted small",
          item.missed
            ? "нет ответа"
            : `${item.distance === 0 ? "точно" : `±${item.distance}`} · ${(
                item.elapsedMs / 1000
              ).toFixed(1)} с`
        );
        row.append(name, value, meta);
        outcomeBox.append(row);
      }
    }
  }

  const scoresBox = $("result-scores");
  scoresBox.replaceChildren();
  const changes = result.scoreChanges || result.outcome?.scoreChanges || {};
  const changed = Object.entries(changes).filter(([, delta]) => delta !== 0);
  if (!changed.length) {
    scoresBox.append(el("span", "score-change neutral", "Очки не изменились"));
  } else {
    for (const [id, delta] of changed) {
      const item = el(
        "span",
        `score-change ${delta > 0 ? "plus" : "minus"}`,
        `${playerName(state, id)}: ${delta > 0 ? "+" : ""}${delta}`
      );
      scoresBox.append(item);
    }
  }

  const key = String(active.startedAt);
  const ready = active.ready.includes(view.me.id) || sentReadyKey === key;
  const button = $("btn-ready");
  button.disabled = ready;
  button.textContent = ready ? "Ждём остальных…" : "Далее";
  const online = state.players.filter((player) => player.online).length;
  $("ready-note").textContent = view.isHost
    ? `Готовы: ${active.ready.length}/${online} · Хост может продолжить сразу.`
    : `Готовы: ${active.ready.length}/${online} · Экран закроется сам через несколько секунд.`;
}

function renderPlay(view) {
  const state = view.state;
  const active = state.active;
  $("round-info").textContent =
    state.round > 0
      ? `Раунд ${state.round}/${state.settings.battleRounds} · Битвы`
      : state.expansionRound > 0
        ? `Захват земель · раунд ${state.expansionRound}`
        : "Выбор столиц";
  $("card-title").textContent = "";
  $("select-panel").classList.add("hidden");
  $("question-panel").classList.add("hidden");
  $("result-panel").classList.add("hidden");

  if (state.phase === "select") {
    $("select-panel").classList.remove("hidden");
    renderSelect(view);
  } else if (state.phase === "question") {
    $("question-panel").classList.remove("hidden");
    renderQuestion(view);
  } else if (state.phase === "reveal") {
    $("result-panel").classList.remove("hidden");
    renderResult(view);
  }
  if (!active) $("card-title").textContent = "…";
}

function renderFinal(view) {
  const state = view.state;
  const ranking = state.active?.ranking || [];
  const winner = ranking[0];
  $("final-winner").textContent = winner
    ? `Победитель: ${winner.name} · ${winner.score} очков`
    : "Игра окончена";
  const list = $("final-list");
  list.replaceChildren();
  ranking.forEach((item) => {
    const row = el("li", "final-row");
    const place = el("span", "final-place", item.place === 1 ? "🥇" : item.place === 2 ? "🥈" : item.place === 3 ? "🥉" : String(item.place));
    const avatar = el("span", "avatar", initialOf(item.name));
    avatar.style.background = item.color;
    const info = el("div", "final-info");
    const name = el("span", "final-name", item.name + (item.id === view.me.id ? " (вы)" : ""));
    const details = el(
      "span",
      "muted small",
      `${item.regions} обл. · ${item.correct} верных ответов${item.bot ? " · бот" : ""}`
    );
    info.append(name, details);
    const score = el("b", "final-score", String(item.score));
    row.append(place, avatar, info, score);
    list.append(row);
  });
  const hostMode = view.isHost;
  $("btn-rematch").classList.toggle("hidden", !hostMode);
  $("btn-to-lobby").classList.toggle("hidden", !hostMode);
  $("btn-rematch").disabled = !hostMode || (!view.solo && view.status !== "online");
  $("btn-to-lobby").disabled = !hostMode || (!view.solo && view.status !== "online");
  $("final-note").textContent = hostMode
    ? "Можно сыграть ещё раз с теми же настройками или вернуться в лобби."
    : "Новую партию запускает хост.";
}

function renderOverlays(view) {
  const pause = $("pause-overlay");
  if (view.pausedInfo) {
    $("pause-title").textContent = view.pausedInfo.title;
    $("pause-text").textContent = view.pausedInfo.text;
    pause.classList.remove("hidden");
  } else {
    pause.classList.add("hidden");
  }

  const service = $("service-overlay");
  if (view.service) {
    $("service-title").textContent = view.service.title;
    $("service-text").textContent = view.service.text;
    service.classList.remove("hidden");
  } else {
    service.classList.add("hidden");
  }
}

export function render(view) {
  if (!actions) return;
  lastView = view;
  if (view.map && view.map.id !== mapData?.id) {
    mapData = view.map;
    buildMap();
  }
  renderJoin(view);
  if (!view.inRoom) return;
  renderTopbar(view);
  renderOverlays(view);

  const state = view.state;
  const showLobby = !state || state.phase === "lobby";
  const showPlay = !!state && state.phase !== "lobby" && state.phase !== "final";
  const showFinal = !!state && state.phase === "final";
  $("lobby-screen").classList.toggle("hidden", !showLobby);
  $("play-screen").classList.toggle("hidden", !showPlay);
  $("final-screen").classList.toggle("hidden", !showFinal);

  if (showLobby) renderLobby(view);
  if (showPlay) {
    renderScoreboard(view);
    renderMap(view);
    renderPlay(view);
  }
  if (showFinal) renderFinal(view);
  updateTimer(view);
}

export function updateTimer(view) {
  if (!view?.inRoom || !view.state) return;
  const state = view.state;
  const active = state.active;
  const timer = $("timer");
  const fill = $("timer-fill");
  if (!active || !active.deadline || !["question", "select", "reveal"].includes(state.phase)) {
    timer.textContent = "—";
    timer.classList.remove("urgent");
    fill.style.width = "0%";
    return;
  }
  if (view.pausedInfo) {
    timer.textContent = "Пауза";
    timer.classList.remove("urgent");
    fill.style.width = "0%";
    return;
  }
  const now = Date.now() + (view.clockOffset || 0);
  const remaining = Math.max(0, active.deadline - now);
  const seconds = Math.ceil(remaining / 1000);
  timer.textContent = `${seconds}с`;
  timer.classList.toggle("urgent", seconds <= 5);
  const duration = active.durationMs || 1;
  fill.style.width = `${Math.max(0, Math.min(100, (remaining / duration) * 100))}%`;
}
