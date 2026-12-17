// Rules, input checks, timers and host state for the game.

export const GAME = {
  id: "associations",
  title: "Ассоциации 2 на 2",
  minPlayers: 4,
  maxPlayers: 4,
  targetScores: [3, 5, 10],
  turnSeconds: [0, 30, 60, 90],
  defaultSettings: {
    packId: "geography",
    targetScore: 5,
    turnSeconds: 60,
    rotateRoles: false,
  },
  packFiles: [
    "./packs/geography.json",
    "./packs/dota2.json",
    "./packs/abstract.json",
    "./packs/animals.json",
    "./packs/brands.json",
    "./packs/food.json",
    "./packs/movies.json",
    "./packs/objects.json",
    "./packs/people.json",
    "./packs/professions.json",
  ],
};

const ACTIVE_PHASES = new Set(["clue", "guess"]);

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function otherTeam(team) {
  return team === 1 ? 2 : 1;
}

function cleanTeam(value) {
  const team = Number(value);
  return team === 1 || team === 2 ? team : null;
}

function cleanRole(value) {
  return value === "master" || value === "ally" ? value : null;
}

export function normalize(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function itemLabel(item) {
  if (!item) return "";
  const word = String(item.word || "");
  if (!item.original) return word;
  return `${word} · ${String(item.original)}`;
}

export function teamLabel(team) {
  return team === 2 ? "Красные" : "Синие";
}

export function roleLabel(role) {
  return role === "master" ? "мастер" : role === "ally" ? "союзник" : "без места";
}

export function itemForms(item) {
  if (!item) return [];
  const forms = [item.word, item.original, ...(Array.isArray(item.aliases) ? item.aliases : [])];
  return forms.filter((value) => typeof value === "string" && value.trim());
}

export function isCorrectGuess(item, text) {
  const guess = normalize(text);
  if (!guess) return false;
  return itemForms(item).some((form) => normalize(form) === guess);
}

export function validateClue(item, text, history = []) {
  const value = String(text ?? "").trim();
  if (!value) return { ok: false, error: "Введите ассоциацию." };
  if (/\s/u.test(value)) {
    return { ok: false, error: "Ассоциация должна быть одним словом без пробелов." };
  }
  if (value.length > 30) {
    return { ok: false, error: "Ассоциация должна быть не длиннее 30 символов." };
  }
  if (!/^[\p{L}\p{N}-]+$/u.test(value) || !/\p{L}/u.test(value)) {
    return { ok: false, error: "В ассоциации можно использовать буквы, цифры и дефис." };
  }

  const clue = normalize(value);
  for (const form of itemForms(item)) {
    const target = normalize(form);
    if (!target) continue;
    if (clue === target) {
      return { ok: false, error: "Нельзя использовать секретное слово, его перевод или часть слова." };
    }
    if (target.length >= 4 && clue.includes(target)) {
      return { ok: false, error: "Нельзя использовать секретное слово, его перевод или часть слова." };
    }
    if (clue.length >= 4 && target.includes(clue)) {
      return { ok: false, error: "Нельзя использовать секретное слово, его перевод или часть слова." };
    }
  }

  const duplicate = (Array.isArray(history) ? history : []).some(
    (entry) => entry && entry.kind === "clue" && normalize(entry.text) === clue
  );
  if (duplicate) {
    return { ok: false, error: "Эта ассоциация уже была в этом слове." };
  }
  return { ok: true, text: value };
}

export function validateGuess(text) {
  const value = String(text ?? "").trim();
  if (!value) return { ok: false, error: "Введите ответ." };
  if (value.length > 50) {
    return { ok: false, error: "Ответ должен быть не длиннее 50 символов." };
  }
  if (/[,;/|]/u.test(value)) {
    return {
      ok: false,
      error: "Назовите один вариант без запятых, точек с запятой, слэша и черты.",
    };
  }
  if (/(^|[^\p{L}\p{N}])или([^\p{L}\p{N}]|$)/u.test(value.toLowerCase().replace(/ё/g, "е"))) {
    return { ok: false, error: "Назовите один вариант без слова «или»." };
  }
  return { ok: true, text: value };
}

function sanitizeSettings(input, base, packMap) {
  const settings = { ...base };
  if (input && typeof input === "object") {
    if (typeof input.packId === "string" && input.packId.trim()) {
      if (!packMap.size || packMap.has(input.packId)) settings.packId = input.packId;
    }
    if (GAME.targetScores.includes(Number(input.targetScore))) {
      settings.targetScore = Number(input.targetScore);
    }
    if (input.turnSeconds !== undefined && GAME.turnSeconds.includes(Number(input.turnSeconds))) {
      settings.turnSeconds = Number(input.turnSeconds);
    }
    if (input.rotateRoles !== undefined) {
      settings.rotateRoles = !!input.rotateRoles;
    }
  }
  if (packMap.size && !packMap.has(settings.packId)) {
    const ids = [...packMap.keys()];
    settings.packId = ids.includes("geography") ? "geography" : ids[0] || "geography";
  }
  return settings;
}

function sanitizeScores(raw) {
  return {
    1: Math.max(0, parseInt(raw?.[1] ?? raw?.["1"], 10) || 0),
    2: Math.max(0, parseInt(raw?.[2] ?? raw?.["2"], 10) || 0),
  };
}

function sanitizeVotes(raw) {
  return {
    accept: Array.isArray(raw?.accept) ? raw.accept.slice() : [],
    swap: Array.isArray(raw?.swap) ? raw.swap.slice() : [],
  };
}

function sanitizePlayers(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((player) => player && typeof player.id === "string")
    .slice(0, GAME.maxPlayers)
    .map((player) => ({
      id: player.id,
      name: String(player.name || "Игрок").slice(0, 16),
      team: cleanTeam(player.team),
      role: cleanRole(player.role),
      online: !!player.online,
    }));
}

function sanitizeKicked(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((id) => typeof id === "string").slice(-16);
}

export class Host {
  constructor({
    me,
    getPresence,
    packs,
    send,
    deliver,
    save,
    baseState = null,
    savedSecret = null,
    savedRemaining = 0,
    takeover = false,
  }) {
    this.me = me;
    this.getPresence = getPresence;
    this.packs = packs;
    this.send = send;
    this.deliver = deliver;
    this.save = save;
    this.baseState = baseState;
    this.savedSecret = savedSecret;
    this.savedRemaining = Number(savedRemaining) || 0;
    this.takeover = !!takeover;

    this.state = null;
    this.currentWord = null;
    this.queue = [];
    this.entrySeq = 0;
    this.remainingMs = 0;
    this.timer = null;
    this.timerToken = 0;
    this.stateTimer = null;
    this.pendingRemote = false;
    this.finished = false;
  }

  start() {
    if (this.baseState) {
      if (this.takeover) this.adoptTakeover(this.baseState);
      else this.adoptStored(this.baseState);
    } else {
      this.initLobby();
    }
  }

  destroy() {
    this.finished = true;
    this.clearTimer();
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    this.pendingRemote = false;
  }

  packMap() {
    const map = this.packs?.();
    return map instanceof Map ? map : new Map();
  }

  defaultSettings() {
    const map = this.packMap();
    const ids = [...map.keys()];
    return {
      packId: ids.includes("geography") ? "geography" : ids[0] || "geography",
      targetScore: GAME.defaultSettings.targetScore,
      turnSeconds: GAME.defaultSettings.turnSeconds,
    };
  }

  turnMs() {
    return Math.max(0, Number(this.state?.settings?.turnSeconds) || 0) * 1000;
  }

  members() {
    return this.state?.players || [];
  }

  seatPlayer(team, role) {
    return this.members().find((player) => player.team === team && player.role === role) || null;
  }

  allSeatsFilled() {
    return [
      [1, "master"],
      [1, "ally"],
      [2, "master"],
      [2, "ally"],
    ].every(([team, role]) => !!this.seatPlayer(team, role));
  }

  allSeatedOnline() {
    return [
      [1, "master"],
      [1, "ally"],
      [2, "master"],
      [2, "ally"],
    ].every(([team, role]) => {
      const player = this.seatPlayer(team, role);
      return !!player && !!player.online;
    });
  }

  initLobby() {
    this.clearTimer();
    this.currentWord = null;
    this.queue = [];
    this.remainingMs = 0;
    this.state = {
      phase: "lobby",
      hostId: this.me.id,
      netHostId: this.me.id,
      kicked: [],
      players: [
        {
          id: this.me.id,
          name: String(this.me.name || "Игрок").slice(0, 16),
          team: null,
          role: null,
          online: true,
        },
      ],
      settings: this.defaultSettings(),
      scores: { 1: 0, 2: 0 },
      wordNumber: 0,
      turnNumber: 0,
      activeTeam: null,
      startingTeam: 1,
      wordPackId: null,
      deadline: null,
      paused: false,
      manualPause: false,
      history: [],
      votes: { accept: [], swap: [] },
      revealedWord: null,
      winningTeam: null,
    };
    this.publish(true);
  }

  baseStateForAdopt(base) {
    const source = copy(base);
    const map = this.packMap();
    const players = sanitizePlayers(source.players);
    if (!players.some((player) => player.id === this.me.id)) {
      players.unshift({
        id: this.me.id,
        name: String(this.me.name || "Игрок").slice(0, 16),
        team: null,
        role: null,
        online: true,
      });
    }
    const hostId = players.some((player) => player.id === source.hostId)
      ? source.hostId
      : this.me.id;
    const state = {
      phase: ["lobby", "clue", "guess", "wordEnd", "matchEnd"].includes(source.phase)
        ? source.phase
        : "lobby",
      hostId,
      netHostId: this.me.id,
      kicked: sanitizeKicked(source.kicked),
      players,
      settings: sanitizeSettings(source.settings, this.defaultSettings(), map),
      scores: sanitizeScores(source.scores),
      wordNumber: Math.max(0, parseInt(source.wordNumber, 10) || 0),
      turnNumber: Math.max(0, parseInt(source.turnNumber, 10) || 0),
      activeTeam: cleanTeam(source.activeTeam),
      startingTeam: source.startingTeam === 2 ? 2 : 1,
      wordPackId: typeof source.wordPackId === "string" ? source.wordPackId : null,
      deadline: null,
      paused: false,
      manualPause: !!source.manualPause,
      history: Array.isArray(source.history) ? copy(source.history) : [],
      votes: sanitizeVotes(source.votes),
      revealedWord: source.revealedWord ? copy(source.revealedWord) : null,
      winningTeam: cleanTeam(source.winningTeam),
    };
    const maxId = state.history.reduce(
      (max, entry) => Math.max(max, parseInt(entry?.id, 10) || 0),
      0
    );
    this.entrySeq = maxId;
    return state;
  }

  adoptStored(base) {
    this.clearTimer();
    this.state = this.baseStateForAdopt(base);
    this.currentWord = this.savedSecret?.currentWord ? copy(this.savedSecret.currentWord) : null;
    this.queue = Array.isArray(this.savedSecret?.queue) ? copy(this.savedSecret.queue) : [];

    if (ACTIVE_PHASES.has(this.state.phase)) {
      if (!this.currentWord) {
        this.queue = [];
        this.beginWord({
          activeTeam: this.state.startingTeam,
          startingTeam: this.state.startingTeam,
          wordNumber: this.state.wordNumber || 1,
        });
        return;
      }
      this.remainingMs = this.savedRemaining > 0 ? this.savedRemaining : this.turnMs();
      this.state.deadline = null;
      this.state.paused = true;
      this.publish(true);
      this.sendSecretToMasters();
      return;
    }

    this.remainingMs = 0;
    this.state.deadline = null;
    this.state.paused = this.state.phase === "wordEnd" ? !this.allSeatedOnline() : false;
    this.publish(true);
  }

  adoptTakeover(base) {
    this.clearTimer();
    this.state = this.baseStateForAdopt(base);
    this.state.manualPause = false;
    this.queue = [];
    this.currentWord = null;
    this.remainingMs = 0;

    if (this.state.phase === "lobby") {
      this.state.paused = false;
      this.state.deadline = null;
      this.publish(true);
      return;
    }
    if (this.state.phase === "matchEnd") {
      this.state.paused = false;
      this.state.deadline = null;
      this.publish(true);
      return;
    }

    let startTeam = this.state.startingTeam;
    let wordNumber = this.state.wordNumber || 1;
    if (this.state.phase === "wordEnd") {
      startTeam = otherTeam(startTeam);
      wordNumber += 1;
    }
    this.beginWord({ activeTeam: startTeam, startingTeam: startTeam, wordNumber });
  }

  persist() {
    if (!this.save) return;
    this.save({
      state: copy(this.state),
      secret: {
        currentWord: this.currentWord ? copy(this.currentWord) : null,
        queue: copy(this.queue),
      },
      remainingMs: this.remainingMs,
    });
  }

  saveSnapshotNow() {
    if (this.finished || !this.state) return;
    if (ACTIVE_PHASES.has(this.state.phase) && this.state.deadline) {
      this.remainingMs = Math.max(0, this.state.deadline - Date.now());
    }
    this.persist();
  }

  makeSnapshot() {
    const snapshot = copy(this.state);
    snapshot.serverNow = Date.now();
    return snapshot;
  }

  publish(forceRemote = false) {
    if (this.finished || !this.state) return;
    this.persist();
    this.deliver({ type: "state", state: this.makeSnapshot() });
    if (forceRemote) {
      if (this.stateTimer) {
        clearTimeout(this.stateTimer);
        this.stateTimer = null;
      }
      this.pendingRemote = false;
      this.send({ type: "state", state: this.makeSnapshot() });
      return;
    }
    this.pendingRemote = true;
    if (!this.stateTimer) {
      this.stateTimer = setTimeout(() => {
        this.stateTimer = null;
        if (this.finished || !this.pendingRemote) return;
        this.pendingRemote = false;
        this.send({ type: "state", state: this.makeSnapshot() });
      }, 30);
    }
  }

  sendError(playerId, message, code) {
    const msg = { type: "error", to: playerId, message };
    if (code) msg.code = code;
    this.send(msg);
    if (playerId === this.me.id) this.deliver(msg);
  }

  sendSecretTo(playerId) {
    if (!this.currentWord || !ACTIVE_PHASES.has(this.state.phase)) return;
    const msg = {
      type: "secret",
      to: playerId,
      word: this.currentWord.word,
      original: this.currentWord.original || null,
      wordNumber: this.state.wordNumber,
    };
    this.send(msg);
    if (playerId === this.me.id) this.deliver(msg);
  }

  sendSecretToMasters() {
    if (!this.currentWord || !ACTIVE_PHASES.has(this.state.phase)) return;
    for (const player of this.members()) {
      if (player.role === "master" && player.team && player.online) {
        this.sendSecretTo(player.id);
      }
    }
  }

  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerToken += 1;
  }

  pauseTimer() {
    const state = this.state;
    if (!state || !ACTIVE_PHASES.has(state.phase)) return;
    if (state.paused) return;
    if (state.deadline) {
      this.remainingMs = Math.max(0, state.deadline - Date.now());
    }
    state.paused = true;
    state.deadline = null;
    this.clearTimer();
  }

  armTimer() {
    this.clearTimer();
    const state = this.state;
    if (!state) return;
    if (!ACTIVE_PHASES.has(state.phase)) {
      state.deadline = null;
      if (state.phase === "wordEnd") {
        state.paused = !!state.manualPause || !this.allSeatedOnline();
      } else if (state.phase === "lobby" || state.phase === "matchEnd") {
        state.paused = false;
      }
      return;
    }
    if (state.manualPause) {
      state.paused = true;
      state.deadline = null;
      return;
    }
    if (!this.allSeatedOnline()) {
      state.paused = true;
      state.deadline = null;
      return;
    }
    state.paused = false;
    const total = this.turnMs();
    if (total <= 0) {
      state.deadline = null;
      this.remainingMs = 0;
      return;
    }
    if (!(this.remainingMs > 0)) this.remainingMs = total;
    state.deadline = Date.now() + this.remainingMs;
    const token = this.timerToken;
    const delay = Math.max(0, this.remainingMs) + 5;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.finished || token !== this.timerToken) return;
      this.onTimeout();
    }, delay);
  }

  updatePauseFromOnline() {
    if (!this.state) return false;
    const state = this.state;
    const before = !!state.paused;
    if (ACTIVE_PHASES.has(state.phase)) {
      if (state.manualPause) {
        if (!state.paused) this.pauseTimer();
        else {
          state.deadline = null;
          this.clearTimer();
        }
      } else if (this.allSeatedOnline()) {
        if (state.paused || !state.deadline) this.armTimer();
      } else if (!state.paused) {
        this.pauseTimer();
      } else {
        state.deadline = null;
      }
    } else if (state.phase === "wordEnd") {
      this.clearTimer();
      state.deadline = null;
      state.paused = !!state.manualPause || !this.allSeatedOnline();
    } else {
      this.clearTimer();
      state.deadline = null;
      state.paused = false;
    }
    return before !== !!state.paused;
  }

  onTimeout() {
    if (this.finished) return;
    const state = this.state;
    if (!state || !ACTIVE_PHASES.has(state.phase) || state.paused) return;
    const team = cleanTeam(state.activeTeam) || state.startingTeam || 1;
    state.activeTeam = otherTeam(team);
    state.phase = "clue";
    state.turnNumber = (Number(state.turnNumber) || 0) + 1;
    this.remainingMs = this.turnMs();
    this.armTimer();
    this.publish(true);
  }

  onReady() {
    if (this.finished) return;
    this.updatePauseFromOnline();
    this.publish(true);
    if (ACTIVE_PHASES.has(this.state.phase)) this.sendSecretToMasters();
  }

  onPresence(list) {
    if (this.finished || !this.state) return;
    const present = new Set((Array.isArray(list) ? list : []).map((item) => item.id));
    const previous = new Map(this.members().map((player) => [player.id, !!player.online]));
    let changed = false;
    for (const player of this.members()) {
      const online = present.has(player.id);
      if (!!player.online !== online) {
        player.online = online;
        changed = true;
      }
    }
    const pauseChanged = this.updatePauseFromOnline();
    if (ACTIVE_PHASES.has(this.state.phase)) {
      for (const player of this.members()) {
        if (
          player.role === "master" &&
          player.team &&
          player.online &&
          previous.get(player.id) === false
        ) {
          this.sendSecretTo(player.id);
        }
      }
    }
    if (changed || pauseChanged) this.publish(true);
  }

  shuffle(items) {
    const result = items.slice();
    for (let i = result.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }

  drawWord() {
    const map = this.packMap();
    const pack = map.get(this.state.settings.packId) || map.values().next().value;
    if (!pack || !Array.isArray(pack.items) || !pack.items.length) return null;
    if (!this.queue.length) this.queue = this.shuffle(pack.items);
    let item = this.queue.shift() || null;
    const prev = this.currentWord;
    if (
      item &&
      prev &&
      this.queue.length > 1 &&
      item.word === prev.word &&
      (item.original || null) === (prev.original || null)
    ) {
      this.queue.push(item);
      item = this.queue.shift() || item;
    }
    return item;
  }

  rotateTeamRoles() {
    for (const team of [1, 2]) {
      const master = this.seatPlayer(team, "master");
      const ally = this.seatPlayer(team, "ally");
      if (master && ally) {
        master.role = "ally";
        ally.role = "master";
      }
    }
  }

  beginWord({ activeTeam, startingTeam, wordNumber }) {
    this.clearTimer();
    const state = this.state;
    const item = this.drawWord();
    if (!item) {
      this.sendError(this.me.id, "В выбранном паке нет слов.");
      return;
    }
    if (
      state.settings.rotateRoles &&
      Number(state.wordNumber) > 0 &&
      Number(wordNumber) > Number(state.wordNumber)
    ) {
      this.rotateTeamRoles();
    }
    this.currentWord = item;
    state.phase = "clue";
    state.activeTeam = activeTeam;
    state.startingTeam = startingTeam;
    state.wordNumber = wordNumber;
    state.wordPackId = state.settings.packId;
    state.turnNumber = (Number(state.turnNumber) || 0) + 1;
    state.history = [];
    state.votes = { accept: [], swap: [] };
    state.revealedWord = null;
    state.winningTeam = null;
    state.manualPause = false;
    this.remainingMs = this.turnMs();
    this.armTimer();
    this.publish(true);
    this.sendSecretToMasters();
  }

  startGame() {
    if (this.finished) return;
    const state = this.state;
    if (!state || state.phase !== "lobby") return;
    const map = this.packMap();
    const pack = map.get(state.settings.packId) || map.values().next().value;
    if (!pack || !Array.isArray(pack.items) || !pack.items.length) {
      this.sendError(this.me.id, "Не удалось загрузить паки.");
      return;
    }
    if (!this.allSeatsFilled() || !this.allSeatedOnline()) {
      this.sendError(this.me.id, "Нужны четыре игрока в сети.");
      return;
    }
    state.settings.packId = pack.id;
    state.scores = { 1: 0, 2: 0 };
    state.wordNumber = 0;
    state.turnNumber = 0;
    state.startingTeam = 1;
    state.activeTeam = null;
    state.history = [];
    state.votes = { accept: [], swap: [] };
    state.revealedWord = null;
    state.winningTeam = null;
    state.manualPause = false;
    this.entrySeq = 0;
    this.queue = this.shuffle(pack.items);
    this.currentWord = null;
    this.beginWord({ activeTeam: 1, startingTeam: 1, wordNumber: 1 });
  }

  finishWord(winningTeam, guesser, accepted) {
    const state = this.state;
    const team = cleanTeam(winningTeam) || 1;
    state.scores = sanitizeScores(state.scores);
    state.scores[team] = (state.scores[team] || 0) + 1;
    const item = this.currentWord || {};
    state.revealedWord = {
      word: String(item.word || ""),
      original: item.original || null,
      aliases: Array.isArray(item.aliases) ? item.aliases.slice() : [],
      winningTeam: team,
      guessedBy: guesser
        ? { id: guesser.id, name: guesser.name || "Игрок", team: team }
        : null,
      accepted: !!accepted,
    };
    state.winningTeam = team;
    state.activeTeam = team;
    state.votes = { accept: [], swap: [] };
    this.remainingMs = 0;
    const over = state.scores[team] >= Number(state.settings.targetScore || 5);
    state.phase = over ? "matchEnd" : "wordEnd";
    this.updatePauseFromOnline();
    this.publish(true);
  }

  isCurrentTurn(msg) {
    if (!msg || !this.state) return false;
    return (
      Number(msg.wordNumber) === Number(this.state.wordNumber) &&
      Number(msg.turnNumber) === Number(this.state.turnNumber)
    );
  }

  lastActionableGuess() {
    const history = this.state?.history || [];
    const last = history[history.length - 1];
    if (!last || last.kind !== "guess" || last.correct || last.accepted) return null;
    return last;
  }

  currentMasters() {
    return this.members().filter((player) => player.role === "master" && player.team);
  }

  receive(msg) {
    if (this.finished || !msg || !msg.from) return;
    const type = msg.type;
    const state = this.state;
    if (!state) return;

    if (type === "join") {
      if (sanitizeKicked(state.kicked).includes(msg.from)) {
        this.sendError(msg.from, "Вас исключили из комнаты.", "kicked");
        return;
      }
      const name = String(msg.name || "Игрок").trim().slice(0, 16) || "Игрок";
      let member = state.players.find((player) => player.id === msg.from);
      if (!member) {
        if (state.players.length >= GAME.maxPlayers) {
          this.sendError(msg.from, "Комната заполнена.", "roomFull");
          return;
        }
        member = {
          id: msg.from,
          name,
          team: null,
          role: null,
          online: true,
        };
        state.players.push(member);
      } else {
        member.name = name;
        member.online = true;
      }
      this.updatePauseFromOnline();
      this.publish(true);
      if (
        ACTIVE_PHASES.has(state.phase) &&
        member.role === "master" &&
        member.team &&
        member.online
      ) {
        this.sendSecretTo(member.id);
      }
      return;
    }

    if (msg.playerId !== undefined && msg.playerId !== msg.from) return;
    const member = state.players.find((player) => player.id === msg.from);
    if (!member) return;

    if (type === "leave") {
      this.leave(msg.from);
      return;
    }

    if (type === "rename") {
      const name = String(msg.name || "").trim().slice(0, 16);
      if (!name) {
        this.sendError(member.id, "Введите имя.");
        return;
      }
      let target = member;
      if (msg.targetId && msg.targetId !== msg.from) {
        if (msg.from !== state.hostId) return;
        target = state.players.find((player) => player.id === msg.targetId);
        if (!target) return;
      }
      target.name = name;
      this.publish(true);
      return;
    }

    if (type === "takeSeat") {
      const team = cleanTeam(msg.team);
      const role = cleanRole(msg.role);
      if (!team || !role) return;
      const occupied = state.players.find(
        (player) => player.team === team && player.role === role && player.id !== member.id
      );
      if (occupied) {
        this.sendError(member.id, "Место уже занято.");
        return;
      }
      if (state.phase === "lobby") {
        if (member.team != null || member.role != null) {
          this.sendError(member.id, "Сначала освободите своё место.");
          return;
        }
        member.team = team;
        member.role = role;
        this.publish(true);
        return;
      }
      if (
        (ACTIVE_PHASES.has(state.phase) || state.phase === "wordEnd") &&
        member.team == null &&
        member.role == null
      ) {
        member.team = team;
        member.role = role;
        this.updatePauseFromOnline();
        this.publish(true);
        if (ACTIVE_PHASES.has(state.phase) && role === "master") {
          this.sendSecretTo(member.id);
        }
      }
      return;
    }

    if (type === "leaveSeat") {
      if (state.phase !== "lobby") return;
      if (member.team == null && member.role == null) return;
      member.team = null;
      member.role = null;
      this.publish(true);
      return;
    }

    if (type === "setSettings") {
      if (msg.from !== state.hostId) return;
      if (state.phase !== "lobby") return;
      state.settings = sanitizeSettings(msg.settings, state.settings, this.packMap());
      this.publish(true);
      return;
    }

    if (type === "setPack") {
      if (msg.from !== state.hostId) return;
      const map = this.packMap();
      const packId = String(msg.packId || "");
      if (!map.has(packId)) return;
      state.settings = sanitizeSettings({ ...state.settings, packId }, state.settings, map);
      this.queue = [];
      this.publish(true);
      return;
    }

    if (type === "setRotate") {
      if (msg.from !== state.hostId) return;
      state.settings = sanitizeSettings(
        { ...state.settings, rotateRoles: !!msg.rotateRoles },
        state.settings,
        this.packMap()
      );
      this.publish(true);
      return;
    }

    if (type === "start") {
      if (msg.from !== state.hostId) return;
      if (state.phase !== "lobby") return;
      this.startGame();
      return;
    }

    if (type === "setPause") {
      if (msg.from !== state.hostId) return;
      if (!["clue", "guess", "wordEnd"].includes(state.phase)) return;
      state.manualPause = !!msg.paused;
      this.updatePauseFromOnline();
      this.publish(true);
      return;
    }

    if (type === "toLobby") {
      if (msg.from !== state.hostId) return;
      if (state.phase === "lobby") return;
      this.goToLobby();
      return;
    }

    if (type === "transferHost") {
      if (msg.from !== state.hostId) return;
      const target = state.players.find((player) => player.id === msg.targetId);
      if (!target || target.id === state.hostId) return;
      if (!target.online) {
        this.sendError(msg.from, "Игрок не в сети.");
        return;
      }
      state.hostId = target.id;
      this.publish(true);
      return;
    }

    if (type === "kick") {
      if (msg.from !== state.hostId) return;
      const targetId = msg.targetId;
      if (!targetId || targetId === state.hostId) return;
      if (!state.players.some((player) => player.id === targetId)) return;
      state.kicked = sanitizeKicked(state.kicked);
      if (!state.kicked.includes(targetId)) state.kicked.push(targetId);
      state.kicked = state.kicked.slice(-16);
      this.leave(targetId);
      this.sendError(targetId, "Вас исключили из комнаты.", "kicked");
      return;
    }

    if (type === "freeSeat") {
      if (msg.from !== state.hostId) return;
      if (state.phase !== "lobby" && state.phase !== "wordEnd") return;
      const target = state.players.find((player) => player.id === msg.targetId);
      if (!target || (target.team == null && target.role == null)) return;
      target.team = null;
      target.role = null;
      this.updatePauseFromOnline();
      this.publish(true);
      return;
    }

    if (type === "clue") {
      if (!this.isCurrentTurn(msg)) return;
      if (state.phase !== "clue" || state.paused || !member.online) return;
      if (member.role !== "master" || member.team !== state.activeTeam) {
        this.sendError(member.id, "Сейчас ходит мастер другой команды.");
        return;
      }
      const result = validateClue(this.currentWord, msg.text, state.history);
      if (!result.ok) {
        this.sendError(member.id, result.error);
        return;
      }
      this.entrySeq += 1;
      state.history.push({
        id: this.entrySeq,
        kind: "clue",
        team: member.team,
        playerId: member.id,
        name: member.name,
        text: result.text,
        cancelled: false,
      });
      state.votes = sanitizeVotes(state.votes);
      state.votes.accept = [];
      state.phase = "guess";
      state.turnNumber = (Number(state.turnNumber) || 0) + 1;
      this.remainingMs = this.turnMs();
      this.armTimer();
      this.publish(true);
      return;
    }

    if (type === "guess") {
      if (!this.isCurrentTurn(msg)) return;
      if (state.phase !== "guess" || state.paused || !member.online) return;
      if (member.role !== "ally" || member.team !== state.activeTeam) {
        this.sendError(member.id, "Сейчас отвечает союзник другой команды.");
        return;
      }
      const result = validateGuess(msg.text);
      if (!result.ok) {
        this.sendError(member.id, result.error);
        return;
      }
      this.entrySeq += 1;
      const entry = {
        id: this.entrySeq,
        kind: "guess",
        team: member.team,
        playerId: member.id,
        name: member.name,
        text: result.text,
        correct: false,
        accepted: false,
      };
      state.history.push(entry);
      if (isCorrectGuess(this.currentWord, result.text)) {
        entry.correct = true;
        this.finishWord(member.team, member, false);
      } else {
        state.phase = "clue";
        state.activeTeam = otherTeam(state.activeTeam);
        state.turnNumber = (Number(state.turnNumber) || 0) + 1;
        this.remainingMs = this.turnMs();
        this.armTimer();
        this.publish(true);
      }
      return;
    }

    if (type === "violation") {
      if (msg.from !== state.hostId) {
        this.sendError(member.id, "Нарушение отмечает только хост.");
        return;
      }
      if (!this.isCurrentTurn(msg)) return;
      if (state.phase !== "guess" || state.paused || !member.online) return;
      let clue = null;
      for (let i = state.history.length - 1; i >= 0; i -= 1) {
        const entry = state.history[i];
        if (entry.kind === "clue" && !entry.cancelled) {
          clue = entry;
          break;
        }
      }
      if (!clue) {
        this.sendError(member.id, "Сейчас нет подсказки для проверки.");
        return;
      }
      clue.cancelled = true;
      clue.cancelReason = "violation";
      const activeTeam = cleanTeam(state.activeTeam) || state.startingTeam || 1;
      this.beginWord({
        activeTeam,
        startingTeam: activeTeam,
        wordNumber: (Number(state.wordNumber) || 0) + 1,
      });
      return;
    }

    if (type === "voteAccept") {
      if (!this.isCurrentTurn(msg)) return;
      if (!ACTIVE_PHASES.has(state.phase) || state.paused || !member.online) return;
      if (member.role !== "master" || !member.team) {
        this.sendError(member.id, "Засчитать отгадку могут только мастера.");
        return;
      }
      const guess = this.lastActionableGuess();
      if (!guess) {
        this.sendError(member.id, "Сейчас нечего засчитывать.");
        return;
      }
      const masters = this.currentMasters();
      state.votes = sanitizeVotes(state.votes);
      state.votes.accept = state.votes.accept.filter((id) =>
        masters.some((master) => master.id === id)
      );
      if (!state.votes.accept.includes(member.id)) {
        state.votes.accept.push(member.id);
      }
      if (masters.length === 2 && masters.every((master) => state.votes.accept.includes(master.id))) {
        guess.correct = true;
        guess.accepted = true;
        this.finishWord(
          guess.team,
          { id: guess.playerId, name: guess.name, team: guess.team },
          true
        );
        return;
      }
      this.publish(true);
      return;
    }

    if (type === "voteSwap") {
      if (!this.isCurrentTurn(msg)) return;
      if (!ACTIVE_PHASES.has(state.phase) || state.paused || !member.online) return;
      if (member.role !== "master" || !member.team) {
        this.sendError(member.id, "Сменить слово могут только мастера.");
        return;
      }
      const masters = this.currentMasters();
      state.votes = sanitizeVotes(state.votes);
      state.votes.swap = state.votes.swap.filter((id) =>
        masters.some((master) => master.id === id)
      );
      if (!state.votes.swap.includes(member.id)) {
        state.votes.swap.push(member.id);
      }
      if (masters.length === 2 && masters.every((master) => state.votes.swap.includes(master.id))) {
        const startTeam = state.startingTeam === 2 ? 2 : 1;
        const wordNumber = state.wordNumber || 1;
        this.beginWord({
          activeTeam: startTeam,
          startingTeam: startTeam,
          wordNumber,
        });
        return;
      }
      this.publish(true);
      return;
    }

    if (type === "nextWord") {
      if (msg.from !== state.hostId) {
        this.sendError(msg.from, "Следующее слово запускает хост.");
        return;
      }
      if (!this.isCurrentTurn(msg)) return;
      if (state.phase !== "wordEnd" || state.paused) return;
      const startTeam = otherTeam(state.startingTeam === 2 ? 2 : 1);
      this.beginWord({
        activeTeam: startTeam,
        startingTeam: startTeam,
        wordNumber: (Number(state.wordNumber) || 0) + 1,
      });
      return;
    }

    if (type === "rematch") {
      if (!this.isCurrentTurn(msg)) return;
      if (state.phase !== "matchEnd") return;
      if (!member.online) return;
      this.goToLobby();
      return;
    }
  }

  goToLobby() {
    const state = this.state;
    this.clearTimer();
    state.phase = "lobby";
    state.scores = { 1: 0, 2: 0 };
    state.wordNumber = 0;
    state.turnNumber = 0;
    state.activeTeam = null;
    state.startingTeam = 1;
    state.wordPackId = null;
    state.history = [];
    state.votes = { accept: [], swap: [] };
    state.revealedWord = null;
    state.winningTeam = null;
    state.deadline = null;
    state.paused = false;
    state.manualPause = false;
    this.currentWord = null;
    this.queue = [];
    this.remainingMs = 0;
    this.entrySeq = 0;
    this.publish(true);
  }

  leave(playerId) {
    if (this.finished || !this.state) return false;
    const state = this.state;
    const index = state.players.findIndex((player) => player.id === playerId);
    if (index < 0) return false;
    const wasHost = playerId === state.hostId;
    state.players.splice(index, 1);
    const ids = new Set(state.players.map((player) => player.id));
    state.votes = sanitizeVotes(state.votes);
    state.votes.accept = state.votes.accept.filter((id) => ids.has(id));
    state.votes.swap = state.votes.swap.filter((id) => ids.has(id));
    if (wasHost) {
      const nextHost = state.players.find((player) => player.online) || state.players[0] || null;
      state.hostId = nextHost ? nextHost.id : null;
      state.manualPause = false;
    }
    if (playerId === state.netHostId) state.netHostId = null;
    this.updatePauseFromOnline();
    this.publish(true);
    return wasHost;
  }
}
