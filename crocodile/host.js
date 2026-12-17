// Логика комнаты. Класс Host работает только у одного игрока — хоста.
// Хост держит таймеры, слово, очки и рассылает состояние всем.

import { WORD_THEMES } from "./words.js";

const CHOOSE_SECONDS = 10;
const REVEAL_SECONDS = 4;

export function normalizeAnswer(value) {
  return String(value)
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\//g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function editDistance(a, b) {
  if (a === b) return 0;
  const cols = b.length + 1;
  let prev = new Array(cols);
  for (let j = 0; j < cols; j += 1) prev[j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array(cols);
    current[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    prev = current;
  }

  return prev[b.length];
}

function byJoin(a, b) {
  return (a.joinedAt || 0) - (b.joinedAt || 0) || String(a.id).localeCompare(String(b.id));
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

export class Host {
  constructor({ me, getPlayers, send, deliver, baseState }) {
    this.me = me;
    this.getPlayers = getPlayers;
    this.send = send;
    this.deliver = deliver;
    this.baseState = baseState || null;

    this.state = null;
    this.word = "";
    this.revealed = new Set();
    this.letterRevealedOnce = false;
    this.letterRevealedTwice = false;
    this.turnGains = [];
    this.drawerGain = 0;
    this.tickTimer = null;
    this.pauseTimer = null;
    this.finished = false;
  }

  start() {
    if (this.baseState && this.baseState.settings) {
      this.adopt(this.baseState);
    } else {
      this.initLobby();
    }
  }

  destroy() {
    this.finished = true;
    this.clearTimers();
  }

  // --- базовые вещи ---

  online() {
    return [...this.getPlayers()].sort(byJoin);
  }

  onlineIds() {
    return new Set(this.getPlayers().map((player) => player.id));
  }

  nameOf(id) {
    const player = this.getPlayers().find((item) => item.id === id);
    if (player) return player.name;
    return this.state?.names?.[id] || "Игрок";
  }

  defaultSettings() {
    return {
      themes: Object.keys(WORD_THEMES),
      duration: 90,
      rounds: 2,
    };
  }

  initLobby() {
    this.state = {
      phase: "lobby",
      hostId: this.me.id,
      settings: this.defaultSettings(),
      scores: {},
      names: {},
      order: [],
      totalTurns: 0,
      turn: 0,
      roundNo: 0,
      drawerId: null,
      masked: "",
      guessed: [],
      remaining: 0,
      choices: null,
      reveal: null,
      results: null,
    };
    this.syncPlayers();
    this.sendState();
  }

  adopt(base) {
    const state = copy(base);
    state.hostId = this.me.id;
    state.settings = { ...this.defaultSettings(), ...(state.settings || {}) };
    state.scores = state.scores || {};
    state.names = state.names || {};
    state.guessed = Array.isArray(state.guessed) ? state.guessed : [];
    state.order = Array.isArray(state.order) ? state.order : [];
    state.reveal = null;
    state.choices = null;
    state.masked = "";
    state.remaining = 0;
    this.state = state;
    this.syncPlayers();

    const phase = state.phase;
    if (
      (phase === "choosing" || phase === "drawing" || phase === "reveal") &&
      state.order.length > 1 &&
      this.online().length > 1
    ) {
      const drawerId = state.order[state.turn % state.order.length];
      if (this.onlineIds().has(drawerId)) {
        this.beginChoosing();
      } else {
        this.nextTurn();
      }
    } else if (phase === "choosing" || phase === "drawing" || phase === "reveal") {
      this.toLobby("Хост вышел, игра остановлена.");
    } else {
      this.sendState();
    }
  }

  syncPlayers() {
    const scores = (this.state.scores = this.state.scores || {});
    const names = (this.state.names = this.state.names || {});
    for (const player of this.getPlayers()) {
      if (scores[player.id] === undefined) scores[player.id] = 0;
      names[player.id] = player.name;
    }
  }

  sendMessage(msg) {
    this.send(msg);
    this.deliver(msg);
  }

  sendState() {
    if (this.finished) return;
    this.state.hostId = this.me.id;
    this.sendMessage({ type: "state", state: copy(this.state) });
  }

  system(text) {
    const msg = { type: "chat", kind: "system", text };
    this.sendMessage(msg);
  }

  chat(payload) {
    const msg = { type: "chat", kind: "chat", ...payload };
    this.sendMessage(msg);
  }

  hint(playerId, text) {
    const msg = { type: "chat", kind: "hint", to: playerId, text };
    this.sendMessage(msg);
  }

  // --- настройки и старт ---

  setSettings(input) {
    if (this.finished) return;
    if (this.state.phase !== "lobby" && this.state.phase !== "results") return;
    const current = this.state.settings;
    const duration = [60, 90, 120].includes(Number(input?.duration))
      ? Number(input.duration)
      : current.duration;
    const rounds = Math.min(
      99,
      Math.max(1, parseInt(input?.rounds, 10) || current.rounds)
    );
    const themes = Array.isArray(input?.themes)
      ? input.themes.filter((name) => typeof name === "string" && WORD_THEMES[name])
      : current.themes;
    this.state.settings = {
      duration,
      rounds,
      themes: themes.length ? themes : Object.keys(WORD_THEMES),
    };
    this.sendState();
  }

  startGame() {
    if (this.finished) return;
    const players = this.online();
    if (players.length < 2) return;
    this.clearTimers();
    this.state.scores = {};
    this.state.names = {};
    this.syncPlayers();
    this.state.order = players.map((player) => player.id);
    this.state.totalTurns = players.length * this.state.settings.rounds;
    this.state.turn = 0;
    this.state.roundNo = 1;
    this.state.guessed = [];
    this.state.reveal = null;
    this.state.results = null;
    this.state.masked = "";
    this.beginChoosing();
  }

  restart() {
    if (this.online().length < 2) {
      this.toLobby("Нужно минимум 2 игрока.");
      return;
    }
    this.startGame();
  }

  toLobby(reason) {
    this.clearTimers();
    this.word = "";
    this.state.phase = "lobby";
    this.state.choices = null;
    this.state.reveal = null;
    this.state.results = null;
    this.state.masked = "";
    this.state.guessed = [];
    this.state.drawerId = null;
    this.state.remaining = 0;
    this.state.turn = 0;
    this.state.roundNo = 0;
    if (reason) this.system(reason);
    this.sendState();
  }

  // --- ход игры ---

  beginChoosing() {
    this.clearTimers();
    const order = this.state.order;
    const len = order.length;
    const drawerId = order[this.state.turn % len];
    if (!this.onlineIds().has(drawerId)) {
      this.nextTurn();
      return;
    }
    const onlineCount = this.online().length;
    if (onlineCount < 2) {
      this.toLobby("Нужно минимум 2 игрока.");
      return;
    }

    this.state.drawerId = drawerId;
    this.state.roundNo = Math.floor(this.state.turn / len) + 1;
    this.state.phase = "choosing";
    this.state.choices = this.pickThree();
    this.state.masked = "";
    this.state.guessed = [];
    this.state.reveal = null;
    this.state.remaining = CHOOSE_SECONDS;
    this.word = "";
    this.revealed = new Set();
    this.letterRevealedOnce = false;
    this.letterRevealedTwice = false;
    this.turnGains = [];
    this.drawerGain = 0;

    this.sendState();
    this.tickTimer = setInterval(() => this.tick(), 1000);
  }

  pickThree() {
    const selected = this.state.settings.themes.filter((name) => WORD_THEMES[name]);
    const themes = selected.length ? selected : Object.keys(WORD_THEMES);
    const pool = [];
    for (const theme of themes) {
      for (const word of WORD_THEMES[theme]) {
        const clean = String(word).trim();
        if (clean && !pool.includes(clean)) pool.push(clean);
      }
    }
    const result = [];
    while (result.length < 3 && pool.length) {
      const index = Math.floor(Math.random() * pool.length);
      result.push(pool.splice(index, 1)[0]);
    }
    return result;
  }

  startDrawing(word) {
    this.clearTimers();
    this.word = String(word);
    this.revealed = new Set();
    this.letterRevealedOnce = false;
    this.letterRevealedTwice = false;
    this.turnGains = [];
    this.drawerGain = 0;

    this.state.phase = "drawing";
    this.state.choices = null;
    this.state.reveal = null;
    this.state.guessed = [];
    this.state.masked = this.maskWord();
    this.state.remaining = Math.min(300, Math.max(15, this.state.settings.duration));

    this.sendMessage({ type: "word", to: this.state.drawerId, word: this.word });
    this.sendState();
    this.tickTimer = setInterval(() => this.tick(), 1000);
  }

  maskWord() {
    return [...this.word]
      .map((char, index) => {
        if (/\s/.test(char)) return "/";
        if (!/[a-zа-яё0-9]/i.test(char)) return char;
        return this.revealed.has(index) ? char : "_";
      })
      .join(" ");
  }

  revealLetter() {
    const chars = [...this.word];
    const hidden = [];
    chars.forEach((char, index) => {
      if (/[a-zа-яё0-9]/i.test(char) && !this.revealed.has(index)) hidden.push(index);
    });
    if (!hidden.length) return;
    const index = hidden[Math.floor(Math.random() * hidden.length)];
    this.revealed.add(index);
    this.state.masked = this.maskWord();
  }

  tick() {
    if (this.finished) return;
    const state = this.state;
    if (state.phase === "choosing") {
      state.remaining -= 1;
      if (state.remaining <= 0) {
        const choices = state.choices || [];
        const word = choices[Math.floor(Math.random() * choices.length)];
        if (word) this.startDrawing(word);
        else this.toLobby("Нет слов в выбранных темах.");
        return;
      }
      this.sendState();
    } else if (state.phase === "drawing") {
      state.remaining -= 1;
      if (!this.letterRevealedOnce && state.remaining <= 20) {
        this.letterRevealedOnce = true;
        this.revealLetter();
      }
      if (!this.letterRevealedTwice && state.remaining <= 10) {
        this.letterRevealedTwice = true;
        this.revealLetter();
      }
      if (state.remaining <= 0) {
        this.endTurn();
        return;
      }
      this.sendState();
    }
  }

  acceptGuess(playerId, name) {
    const state = this.state;
    const duration = state.settings.duration;
    const remaining = Math.max(0, state.remaining);
    const points = Math.max(20, Math.round((90 * remaining) / duration) + 10);
    const drawerPoints = Math.max(10, Math.round((45 * remaining) / duration) + 5);

    state.scores[playerId] = (state.scores[playerId] || 0) + points;
    this.turnGains.push({ id: playerId, name, points, role: "guesser" });

    if (state.drawerId && state.scores[state.drawerId] !== undefined) {
      state.scores[state.drawerId] += drawerPoints;
      this.drawerGain += drawerPoints;
      this.turnGains = this.turnGains.filter((item) => item.role !== "drawer");
      this.turnGains.push({
        id: state.drawerId,
        name: this.nameOf(state.drawerId),
        points: this.drawerGain,
        role: "drawer",
      });
    }

    state.guessed.push(playerId);
    this.system(`${name} угадал(а) слово! +${points}`);
    this.sendState();

    const drawerId = state.drawerId;
    const guessers = this.getPlayers().filter((player) => player.id !== drawerId);
    if (guessers.length && guessers.every((player) => state.guessed.includes(player.id))) {
      this.endTurn();
    }
  }

  endTurn() {
    const state = this.state;
    if (state.phase !== "drawing" && state.phase !== "choosing") return;
    this.clearTimers();

    const word = this.word || "";
    state.phase = "reveal";
    state.remaining = REVEAL_SECONDS;
    state.choices = null;
    state.masked = word ? [...word].join(" ") : "";
    state.reveal = {
      word,
      gains: this.turnGains.map((item) => ({ ...item })),
    };
    this.sendState();

    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = null;
      this.nextTurn();
    }, REVEAL_SECONDS * 1000);
  }

  nextTurn() {
    if (this.finished) return;
    this.clearTimers();
    const order = this.state.order;
    const len = order.length;
    if (!len) {
      this.toLobby();
      return;
    }
    const online = this.onlineIds();
    const max = this.state.totalTurns || len * this.state.settings.rounds;
    let next = this.state.turn + 1;
    while (next < max && !online.has(order[next % len])) next += 1;

    if (next >= max || online.size < 2) {
      this.finishGame();
      return;
    }
    this.state.turn = next;
    this.state.roundNo = Math.floor(next / len) + 1;
    this.beginChoosing();
  }

  finishGame() {
    this.clearTimers();
    const state = this.state;
    const offlineNames = state.names || {};
    const results = Object.keys(state.scores || {})
      .map((id) => ({
        id,
        name: this.nameOf(id) || offlineNames[id] || "Игрок",
        score: state.scores[id] || 0,
      }))
      .sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)));

    state.phase = "results";
    state.results = results;
    state.reveal = null;
    state.choices = null;
    state.masked = "";
    state.remaining = 0;
    state.drawerId = null;
    state.guessed = [];
    this.sendState();
  }

  // --- сообщения от игроков ---

  receive(msg) {
    if (this.finished || !msg || !msg.from) return;
    const sender = this.getPlayers().find((player) => player.id === msg.from);
    if (!sender) return;
    const state = this.state;

    if (msg.type === "pick") {
      if (state.phase !== "choosing" || msg.from !== state.drawerId) return;
      if (!Array.isArray(state.choices) || !state.choices.includes(msg.word)) return;
      this.startDrawing(msg.word);
      return;
    }

    if (msg.type === "guess") {
      const text = String(msg.text || "").trim().slice(0, 120);
      if (!text) return;
      const playerId = msg.from;
      const name = sender.name;
      const activeGuess =
        state.phase === "drawing" &&
        playerId !== state.drawerId &&
        !state.guessed.includes(playerId) &&
        !!this.word;

      if (activeGuess && normalizeAnswer(text) === normalizeAnswer(this.word)) {
        this.acceptGuess(playerId, name);
        return;
      }

      // One or two wrong letters: tell only the sender. The guess itself
      // stays hidden from other players.
      if (activeGuess && text.length >= 3) {
        const distance = editDistance(
          normalizeAnswer(text),
          normalizeAnswer(this.word)
        );
        if (distance > 0 && distance <= 2) {
          this.hint(playerId, "Очень близко! Проверь буквы.");
          return;
        }
      }

      const restricted =
        state.phase === "drawing" && state.guessed.includes(playerId);
      this.chat({ playerId, name, text, restricted });
    }
  }

  onPlayers() {
    if (this.finished) return;
    this.syncPlayers();
    const state = this.state;

    if (state.phase === "lobby" || state.phase === "results") {
      this.sendState();
      return;
    }

    if (this.getPlayers().length < 2) {
      this.system("Игрок вышел. Игра остановлена.");
      this.toLobby();
      return;
    }

    const online = this.onlineIds();
    if (state.phase === "drawing" && !online.has(state.drawerId)) {
      this.endTurn();
      return;
    }
    if (state.phase === "choosing" && !online.has(state.drawerId)) {
      this.nextTurn();
      return;
    }
    this.sendState();
  }

  clearTimers() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
  }
}
