// Host side of a room. The host owns the engine, questions, timers and snapshots.
// Clients only send intents: answer, pick, ready.

import { Engine, QuestionDeck, computePlan } from "./engine.js";
import { GAME, defaultSettings, normalizeSettings } from "./config.js";

const HOST_STORE_PREFIX = "triviador:host:";

export function packCatalog(manifest) {
  return (manifest?.packs || []).map((pack) => ({
    id: pack.id,
    title: pack.title,
    description: pack.description || "",
    lang: pack.lang || "ru",
    counts: {
      total: pack.counts?.total || 0,
      choice: pack.counts?.choice || 0,
      number: pack.counts?.number || 0,
    },
  }));
}

export function buildDeckQuestions(packs) {
  const questions = [];
  for (const pack of packs) {
    for (const question of pack.questions || []) {
      questions.push({
        ...question,
        packId: pack.id,
        key: `${pack.id}:${question.id}`,
      });
    }
  }
  return questions;
}

export class HostController {
  constructor({
    code,
    me,
    maps,
    packs,
    manifest,
    send,
    deliver,
    sessionStore = null,
    solo = false,
    saved = null,
  }) {
    this.code = code;
    this.me = me;
    this.maps = maps;
    this.send = send;
    this.deliver = deliver;
    this.sessionStore = sessionStore;
    this.solo = !!solo;
    this.finished = false;
    this.engine = null;
    this.catalog = packCatalog(manifest);
    this.rng = Math.random;
    this.deck = new QuestionDeck(buildDeckQuestions(packs), this.rng);
    this.loop = null;
    this.lastPublished = 0;
    const initialId =
      saved?.state?.settings?.mapId ||
      (this.maps.has(GAME.defaultMapId)
        ? GAME.defaultMapId
        : [...this.maps.keys()][0]);
    const initialMap = this.maps.get(initialId) || [...this.maps.values()][0];
    if (!initialMap) throw new Error("Нет карт.");
    this.initialMapId = initialId;

    if (saved && saved.state) {
      this.engine = new Engine({
        map: initialMap,
        hostId: me.id,
        rng: this.rng,
        state: saved.state,
        questionSource: (type, used, settings) =>
          this.deck.draw(type, settings, used),
      });
      this.engine.restoreTiming(Date.now(), saved);
    } else {
      this.engine = new Engine({
        map: initialMap,
        hostId: me.id,
        rng: this.rng,
        questionSource: (type, used, settings) =>
          this.deck.draw(type, settings, used),
      });
      this.initLobby(initialId);
    }
  }

  currentMap() {
    const id = this.engine?.state?.settings?.mapId || this.initialMapId;
    return (
      this.maps.get(id) ||
      this.maps.get(GAME.defaultMapId) ||
      [...this.maps.values()][0]
    );
  }

  emptyTerritories() {
    const territories = {};
    for (const region of this.currentMap().regions) {
      territories[region.id] = { owner: null, capital: false, lives: 0 };
    }
    return territories;
  }

  initLobby(mapId = GAME.defaultMapId) {
    const packIds = this.catalog.length
      ? this.catalog.map((pack) => pack.id)
      : ["demo"];
    const settings = defaultSettings(packIds);
    settings.mapId = this.maps.has(mapId) ? mapId : [...this.maps.keys()][0];
    if (this.solo) {
      const players = [
        {
          id: this.me.id,
          name: this.me.name || "Игрок",
          color: GAME.colors[0],
          bot: false,
          online: true,
          joinedAt: this.me.joinedAt,
        },
      ];
      for (let i = 0; i < this.targetPlayers() - 1; i += 1) {
        players.push({
          id: `bot:${this.code}:${i + 1}`,
          name: GAME.botNames[i % GAME.botNames.length],
          color: GAME.colors[(i + 1) % GAME.colors.length],
          bot: true,
          online: true,
          joinedAt: (this.me.joinedAt || 0) + i + 1,
        });
      }
      this.engine.state = {
        version: 1,
        phase: "lobby",
        hostId: this.me.id,
        players,
        settings,
        territories: this.emptyTerritories(),
        usedQuestions: [],
        correctCounts: {},
        round: 0,
        expansionRound: 0,
        turnOrder: [],
        turnIndex: 0,
        attack: null,
        pending: null,
        active: null,
      };
    } else {
      this.engine.state = {
        version: 1,
        phase: "lobby",
        hostId: this.me.id,
        players: [
          {
            id: this.me.id,
            name: this.me.name || "Игрок",
            color: GAME.colors[0],
            bot: false,
            online: true,
            joinedAt: this.me.joinedAt,
          },
        ],
        settings,
        territories: this.emptyTerritories(),
        usedQuestions: [],
        correctCounts: {},
        round: 0,
        expansionRound: 0,
        turnOrder: [],
        turnIndex: 0,
        attack: null,
        pending: null,
        active: null,
      };
    }
  }

  start() {
    this.publish(true);
    this.loop = setInterval(() => this.tick(), 150);
  }

  destroy() {
    this.finished = true;
    if (this.loop) {
      clearInterval(this.loop);
      this.loop = null;
    }
  }

  targetPlayers() {
    return Number(this.currentMap().players) || GAME.defaultPlayers;
  }

  state() {
    return this.engine.state;
  }

  checkAvailability(settings = this.state()?.settings) {
    const plan = computePlan(
      this.currentMap().regions.length,
      this.targetPlayers(),
      settings?.battleRounds || GAME.battleRounds
    );
    const counts = this.deck.counts(settings);
    const missing = [];
    if (counts.choice < plan.choice) {
      missing.push(`вопросов с вариантами: нужно ${plan.choice}, есть ${counts.choice}`);
    }
    if (!settings?.packIds?.length) missing.push("выберите хотя бы один пак");
    return { ok: missing.length === 0, plan, counts, missing };
  }

  publicSnapshot(now = Date.now()) {
    const state = this.engine.publicState(now);
    if (!state) return null;
    state.catalog = this.catalog;
    state.solo = this.solo;
    state.check = this.checkAvailability(this.state()?.settings);
    state.serverNow = now;
    return state;
  }

  saveSnapshot() {
    if (!this.state()) return;
    const now = Date.now();
    const full = this.engine.exportState();
    const active = full?.active;
    let remainingMs = null;
    let elapsedMs = null;
    if (active && active.deadline) {
      remainingMs = Math.max(0, active.deadline - now);
      elapsedMs = Math.max(0, now - (active.startedAt || now));
    }
    const data = {
      state: full,
      remainingMs,
      elapsedMs,
      savedAt: now,
    };
    try {
      sessionStorage.setItem(`${HOST_STORE_PREFIX}${this.code}`, JSON.stringify(data));
    } catch {}
    if (typeof this.sessionStore === "function") {
      try {
        this.sessionStore(data);
      } catch {}
    }
  }

  clearStore() {
    try {
      sessionStorage.removeItem(`${HOST_STORE_PREFIX}${this.code}`);
    } catch {}
  }

  publish(forceRemote = false) {
    if (this.finished || !this.state()) return;
    const now = Date.now();
    // Skip high frequency duplicate publishes unless forced.
    if (!forceRemote && now - this.lastPublished < 20) return;
    this.lastPublished = now;
    this.saveSnapshot();
    const snapshot = this.publicSnapshot(now);
    this.deliver({ type: "state", state: snapshot });
    this.send("state", { state: snapshot });
  }

  publishTo(playerId) {
    if (this.finished || !this.state()) return;
    const now = Date.now();
    this.lastPublished = now;
    this.saveSnapshot();
    const snapshot = this.publicSnapshot(now);
    this.send("state", { state: snapshot, to: playerId });
  }

  tick() {
    if (this.finished || !this.state()) return;
    const now = Date.now();
    let changed = false;
    try {
      changed = this.engine.tick(now);
    } catch (error) {
      console.error("Triviador tick error", error);
      return;
    }
    if (changed) this.publish(true);
  }

  sendError(playerId, code, message) {
    const msg = { type: "error", to: playerId, code, message };
    this.send("error", msg);
    if (playerId === this.me.id) this.deliver(msg);
  }

  // --- intents ---

  receive(msg) {
    if (this.finished || !msg || !msg.type || !msg.from) return;
    const state = this.state();
    if (!state) return;
    const from = msg.from;
    const known = state.players.find((player) => player.id === from);

    if (msg.type === "join") {
      this.handleJoin(from, msg);
      return;
    }
    if (!known) return;

    if (msg.type === "answer") {
      if (!known.online) return;
      if (this.engine.submitAnswer(from, msg.value, Date.now())) {
        this.publish(true);
      }
      return;
    }
    if (msg.type === "pick") {
      if (!known.online) return;
      if (this.engine.submitPick(from, String(msg.regionId || ""), Date.now())) {
        this.publish(true);
      }
      return;
    }
    if (msg.type === "ready") {
      if (this.engine.submitReady(from, Date.now())) {
        this.publish(true);
      }
      return;
    }
    if (msg.type === "leave") {
      if (state.phase === "lobby" && from !== state.hostId) {
        state.players = state.players.filter((player) => player.id !== from);
        this.publish(true);
      } else if (from !== state.hostId) {
        this.engine.setOnline(from, false, Date.now());
        this.publish(true);
      }
      return;
    }
  }

  handleJoin(playerId, msg) {
    const state = this.state();
    const name = String(msg.name || "Игрок").trim().slice(0, 16) || "Игрок";
    const existing = state.players.find((player) => player.id === playerId);
    if (existing) {
      existing.name = name;
      existing.online = true;
      if (!existing.joinedAt) existing.joinedAt = Number(msg.joinedAt) || Date.now();
      this.publishTo(playerId);
      this.publish(true);
      return;
    }
    if (state.phase !== "lobby") {
      this.sendError(playerId, "gameStarted", "Игра уже началась. Новых игроков нет.");
      return;
    }
    const cap = this.targetPlayers();
    if (state.players.length >= cap) {
      this.sendError(playerId, "roomFull", "В комнате уже достаточно игроков.");
      return;
    }
    state.players.push({
      id: playerId,
      name,
      color: GAME.colors[state.players.length % GAME.colors.length],
      bot: false,
      online: true,
      joinedAt: Number(msg.joinedAt) || Date.now(),
    });
    this.publish(true);
  }

  // --- host controls ---

  setSettings(patch) {
    const state = this.state();
    if (!state || state.phase !== "lobby") return;
    const merged = {
      ...state.settings,
      ...patch,
      timers: { ...state.settings.timers, ...(patch?.timers || {}) },
    };
    const next = normalizeSettings(merged, state.settings.packIds);
    if (!this.maps.has(next.mapId)) {
      next.mapId = this.maps.has(GAME.defaultMapId)
        ? GAME.defaultMapId
        : [...this.maps.keys()][0];
    }
    state.settings = next;
    this.engine.setMap(this.currentMap());
    this.publish(true);
  }

  startMatch() {
    const state = this.state();
    if (!state || state.phase !== "lobby") return;
    const check = this.checkAvailability(state.settings);
    if (!check.ok) return;
    const allOnline = state.players.every((player) => player.online || player.bot);
    if (state.players.length !== this.targetPlayers() || !allOnline) return;
    this.engine.clearBotPlans();
    this.engine.setMap(this.currentMap());
    this.engine.startMatch({
      players: state.players,
      settings: state.settings,
      now: Date.now(),
    });
    this.publish(true);
  }

  rematch() {
    const state = this.state();
    if (!state || state.phase !== "final") return;
    const players = state.players;
    const settings = state.settings;
    this.engine.clearBotPlans();
    this.engine.setMap(this.currentMap());
    this.engine.startMatch({ players, settings, now: Date.now() });
    this.publish(true);
  }

  toLobby() {
    const state = this.state();
    if (!state) return;
    const settings = state.settings;
    const players = state.players.map((player) => ({ ...player }));
    const settingsSafe = normalizeSettings(settings, settings.packIds);
    this.engine.clearBotPlans();
    const territories = this.emptyTerritories();
    state.phase = "lobby";
    state.settings = settingsSafe;
    state.players = players;
    state.territories = territories;
    state.usedQuestions = [];
    state.correctCounts = {};
    state.round = 0;
    state.expansionRound = 0;
    state.turnOrder = [];
    state.turnIndex = 0;
    state.attack = null;
    state.pending = null;
    state.active = null;
    this.publish(true);
  }

  onPresence(list) {
    if (this.finished || !this.state() || this.solo) return;
    if (!Array.isArray(list) || !list.length) return;
    const state = this.state();
    const ids = new Set(list.map((item) => item.id));
    let changed = false;
    const now = Date.now();
    for (const player of state.players) {
      if (player.bot) continue;
      if (player.id === this.me.id) {
        player.online = true;
        continue;
      }
      const online = ids.has(player.id);
      if (online && !player.online) {
        player.online = true;
        changed = true;
        this.publishTo(player.id);
      } else if (!online && player.online) {
        this.engine.setOnline(player.id, false, now);
        changed = true;
      }
    }
    if (changed) this.publish(true);
  }

  onPlayerName(playerId, name) {
    const state = this.state();
    if (!state) return;
    const player = state.players.find((item) => item.id === playerId);
    if (!player) return;
    const clean = String(name || "").trim().slice(0, 16);
    if (!clean || clean === player.name) return;
    player.name = clean;
    this.publish(true);
  }
}
