// Pure game logic: state machine, scoring, bots. No DOM and no network.
// Time is passed in by the caller. Questions come from a source callback.

import {
  GAME,
  levelsForDifficulty,
  normalizeSettings,
} from "./config.js";

const ACTIVE_PHASES = new Set(["question", "select", "reveal"]);

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

export function validateMap(map) {
  if (!map || typeof map !== "object") {
    throw new Error("Карта: нет данных.");
  }
  if (typeof map.id !== "string" || !map.id.trim()) {
    throw new Error("Карта: нет id.");
  }
  if (!Array.isArray(map.regions) || map.regions.length < 4) {
    throw new Error("Карта: слишком мало областей.");
  }
  const byId = new Map();
  for (const region of map.regions) {
    if (!region || typeof region.id !== "string" || !region.id.trim()) {
      throw new Error("Карта: область без id.");
    }
    if (byId.has(region.id)) {
      throw new Error(`Карта: повтор id области ${region.id}.`);
    }
    if (typeof region.path !== "string" || !region.path.trim()) {
      throw new Error(`Карта: область ${region.id} без path.`);
    }
    if (!Array.isArray(region.neighbors)) {
      throw new Error(`Карта: область ${region.id} без списка соседей.`);
    }
    if (!Number.isFinite(region.labelX) || !Number.isFinite(region.labelY)) {
      throw new Error(`Карта: область ${region.id} без метки.`);
    }
    byId.set(region.id, region);
  }
  for (const region of map.regions) {
    const seen = new Set();
    for (const neighbor of region.neighbors) {
      if (neighbor === region.id) {
        throw new Error(`Карта: область ${region.id} соседствует с собой.`);
      }
      if (!byId.has(neighbor)) {
        throw new Error(`Карта: область ${region.id} ссылается на ${neighbor}.`);
      }
      if (seen.has(neighbor)) {
        throw new Error(`Карта: область ${region.id} дублирует соседа ${neighbor}.`);
      }
      seen.add(neighbor);
      const other = byId.get(neighbor);
      if (!other.neighbors.includes(region.id)) {
        throw new Error(`Карта: связь ${region.id} — ${neighbor} не симметрична.`);
      }
    }
  }
  const players = Number(map.players);
  if (Number.isFinite(players) && (players < GAME.minPlayers || players > GAME.maxPlayers)) {
    throw new Error("Карта: число игроков вне диапазона 2–4.");
  }
  return map;
}

export function computePlan(regionCount, playerCount, battleRounds) {
  const free = Math.max(0, regionCount - playerCount);
  const expansionRounds = Math.ceil(free / playerCount);
  const choice = battleRounds * playerCount;
  return {
    free,
    expansionRounds,
    number: 0,
    numberForTiebreaks: choice,
    choice,
  };
}

export function prepareQuestion(raw, rng = Math.random) {
  const base = {
    key: raw.key || `${raw.packId || ""}:${raw.id}`,
    id: raw.id,
    packId: raw.packId || "",
    type: raw.type,
    difficulty: Number(raw.difficulty) || 1,
    q: String(raw.q || ""),
    explanation: String(raw.explanation || ""),
  };
  if (raw.type === "choice") {
    const items = raw.options.map((text, index) => ({
      text: String(text),
      correct: index === Number(raw.answer),
    }));
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    const answerIndex = items.findIndex((item) => item.correct);
    return {
      ...base,
      options: items.map((item) => item.text),
      answerIndex,
      correctText: items[answerIndex]?.text || "",
    };
  }
  const answer = Number(raw.answer);
  return {
    ...base,
    answer,
    unit: String(raw.unit || ""),
    correctText: formatAnswer(answer, raw.unit),
  };
}

export function formatAnswer(answer, unit) {
  const text = String(answer);
  return unit ? `${text} ${unit}` : text;
}

export class QuestionDeck {
  constructor(questions, rng = Math.random) {
    this.questions = questions.filter(Boolean);
    this.rng = rng;
  }

  filter(settings, type = null) {
    const packs = new Set(settings?.packIds || []);
    const levels = new Set(levelsForDifficulty(settings?.difficulty));
    return this.questions.filter((question) => {
      if (type && question.type !== type) return false;
      if (!packs.has(question.packId)) return false;
      return levels.has(Number(question.difficulty));
    });
  }

  counts(settings) {
    const result = { number: 0, choice: 0, total: 0 };
    for (const question of this.filter(settings)) {
      if (question.type === "number") result.number += 1;
      if (question.type === "choice") result.choice += 1;
      result.total += 1;
    }
    return result;
  }

  available(type, settings, usedKeys) {
    const used = usedKeys instanceof Set ? usedKeys : new Set(usedKeys || []);
    return this.filter(settings, type).filter((question) => !used.has(question.key)).length;
  }

  draw(type, settings, usedKeys) {
    const used = usedKeys instanceof Set ? usedKeys : new Set(usedKeys || []);
    const pool = this.filter(settings, type).filter((question) => !used.has(question.key));
    if (!pool.length) return null;
    const index = Math.floor(this.rng() * pool.length);
    return prepareQuestion(pool[index], this.rng);
  }
}

function zeroMap(ids) {
  const map = {};
  for (const id of ids) map[id] = 0;
  return map;
}

export class Engine {
  constructor({
    map,
    hostId,
    rng = Math.random,
    questionSource,
    state = null,
    rules = {},
  }) {
    this.map = validateMap(map);
    this.mapIndex = new Map(map.regions.map((region) => [region.id, region]));
    this.hostId = hostId || null;
    this.rng = rng;
    this.questionSource = questionSource;
    this.rules = {
      capitalLives: GAME.capitalLives,
      regionPoints: GAME.regionPoints,
      capitalPoints: GAME.capitalPoints,
      revealMs: GAME.revealMs,
      ...rules,
    };
    this.botPlans = new Map();
    if (state) {
      this.state = copy(state);
      if (!this.state.hostId && this.hostId) this.state.hostId = this.hostId;
    } else {
      this.state = null;
    }
  }

  setMap(map) {
    this.map = validateMap(map);
    this.mapIndex = new Map(map.regions.map((region) => [region.id, region]));
    if (this.state && this.state.phase === "lobby") {
      const territories = {};
      for (const region of this.map.regions) {
        territories[region.id] = { owner: null, capital: false, lives: 0 };
      }
      this.state.territories = territories;
    }
  }

  // --- helpers ---

  player(id) {
    return this.state?.players.find((player) => player.id === id) || null;
  }

  playerIds() {
    return this.state.players.map((player) => player.id);
  }

  regionName(id) {
    return this.mapIndex.get(id)?.name || id;
  }

  freeRegions() {
    const state = this.state;
    return this.map.regions
      .filter((region) => !state.territories[region.id].owner)
      .map((region) => region.id);
  }

  ownedRegions(playerId) {
    const state = this.state;
    return this.map.regions
      .filter((region) => state.territories[region.id].owner === playerId)
      .map((region) => region.id);
  }

  scores() {
    const scores = zeroMap(this.playerIds());
    const counts = zeroMap(this.playerIds());
    const capitals = zeroMap(this.playerIds());
    for (const region of this.map.regions) {
      const cell = this.state.territories[region.id];
      if (!cell || !cell.owner) continue;
      scores[cell.owner] =
        (scores[cell.owner] || 0) +
        (cell.capital ? this.rules.capitalPoints : this.rules.regionPoints);
      counts[cell.owner] = (counts[cell.owner] || 0) + 1;
      if (cell.capital) capitals[cell.owner] = (capitals[cell.owner] || 0) + 1;
    }
    return { scores, counts, capitals };
  }

  expandOptionsFor(playerId) {
    const free = this.freeRegions();
    if (!free.length) return [];
    const freeSet = new Set(free);
    const adjacent = new Set();
    for (const region of this.map.regions) {
      if (this.state.territories[region.id].owner !== playerId) continue;
      for (const neighbor of region.neighbors) {
        if (freeSet.has(neighbor)) adjacent.add(neighbor);
      }
    }
    if (!adjacent.size) return free;
    return free.filter((id) => adjacent.has(id));
  }

  attackOptionsFor(playerId) {
    const targets = new Set();
    for (const region of this.map.regions) {
      if (this.state.territories[region.id].owner !== playerId) continue;
      for (const neighbor of region.neighbors) {
        const cell = this.state.territories[neighbor];
        if (cell && cell.owner && cell.owner !== playerId) targets.add(neighbor);
      }
    }
    return this.map.regions
      .map((region) => region.id)
      .filter((id) => targets.has(id));
  }

  timerMs(name) {
    const seconds = this.state.settings.timers[name];
    return Math.max(1, Number(seconds) || GAME.timers[name]) * 1000;
  }

  // --- match lifecycle ---

  startMatch({ players, settings, now }) {
    if (!Array.isArray(players)) throw new Error("Нет игроков.");
    if (players.length < GAME.minPlayers || players.length > GAME.maxPlayers) {
      throw new Error("Нужно от 2 до 4 игроков.");
    }
    if (this.map.regions.length < players.length) {
      throw new Error("На карте меньше областей, чем игроков.");
    }
    const cleanSettings = normalizeSettings(settings);
    const territories = {};
    for (const region of this.map.regions) {
      territories[region.id] = { owner: null, capital: false, lives: 0 };
    }
    const cleanPlayers = players.map((player, index) => ({
      id: String(player.id),
      name: String(player.name || "Игрок").slice(0, 16),
      color: player.color || GAME.colors[index % GAME.colors.length],
      bot: !!player.bot,
      online: player.online !== false,
      joinedAt: Number(player.joinedAt) || index,
    }));
    this.botPlans.clear();
    this.state = {
      version: 1,
      phase: "select",
      hostId: this.hostId || cleanPlayers[0].id,
      players: cleanPlayers,
      settings: cleanSettings,
      territories,
      usedQuestions: [],
      correctCounts: zeroMap(cleanPlayers.map((player) => player.id)),
      round: 0,
      expansionRound: 0,
      turnOrder: cleanPlayers.map((player) => player.id),
      turnIndex: 0,
      attack: null,
      pending: null,
      active: null,
    };
    this.startCapitalPick(now);
    return this.state;
  }

  exportState() {
    return this.state ? copy(this.state) : null;
  }

  restoreTiming(now, timing = {}) {
    if (!this.state) return;
    this.botPlans.clear();
    const active = this.state.active;
    if (!active || !active.deadline) return;
    const remaining = Math.max(0, Number(timing.remainingMs) || 0);
    active.deadline = now + remaining;
    if (Number.isFinite(Number(timing.elapsedMs))) {
      active.startedAt = now - Math.max(0, Number(timing.elapsedMs));
    } else if (active.durationMs) {
      active.startedAt = active.deadline - active.durationMs;
    }
    this.scheduleBots(now);
  }

  clearBotPlans() {
    this.botPlans.clear();
  }

  // --- questions ---

  startQuestion(purpose, { now, targets, type }) {
    const used = new Set(this.state.usedQuestions);
    const question = this.questionSource(type, used, this.state.settings);
    if (!question) throw new Error("Не хватает вопросов для игры.");
    this.startQuestionWith(purpose, question, type, targets, now);
  }

  startQuestionWith(purpose, question, type, targets, now) {
    this.state.usedQuestions.push(question.key);
    const durationMs = this.timerMs(type === "choice" ? "choice" : "number");
    const questions = new Set(
      this.state.players.filter((player) => targets.includes(player.id)).map((p) => p.id)
    );
    this.clearBotPlans();
    this.state.phase = "question";
    this.state.active = {
      purpose,
      question,
      targets: [...questions],
      startedAt: now,
      deadline: now + durationMs,
      durationMs,
      answers: {},
    };
    this.scheduleBots(now);
  }

  submitAnswer(playerId, rawValue, at) {
    const state = this.state;
    if (!state || state.phase !== "question") return false;
    const active = state.active;
    if (!active.targets.includes(playerId)) return false;
    if (active.answers[playerId]) return false;
    const question = active.question;
    let value;
    if (question.type === "choice") {
      const index = Number(rawValue);
      if (!Number.isInteger(index) || index < 0 || index >= question.options.length) {
        return false;
      }
      value = index;
    } else {
      value = Number(rawValue);
      if (!Number.isFinite(value)) return false;
    }
    const elapsedMs = Math.max(0, Math.min(active.durationMs, at - active.startedAt));
    active.answers[playerId] = { value, elapsedMs, missed: false };
    if (
      active.purpose === "duel" &&
      state.attack &&
      playerId === state.attack.attackerId &&
      !this.answerCorrect(question, active.answers[playerId])
    ) {
      if (!active.answers[state.attack.defenderId]) {
        active.answers[state.attack.defenderId] = {
          value: null,
          elapsedMs: 0,
          missed: true,
          reason: "skipped",
        };
      }
      this.finalizeQuestion(at);
      return true;
    }
    if (active.targets.every((id) => active.answers[id])) {
      this.finalizeQuestion(at);
    }
    return true;
  }

  expireQuestion(now) {
    const active = this.state.active;
    for (const id of active.targets) {
      if (!active.answers[id]) {
        active.answers[id] = {
          value: null,
          elapsedMs: active.durationMs,
          missed: true,
          reason: "timeout",
        };
      }
    }
    this.finalizeQuestion(now);
  }

  answerCorrect(question, answer) {
    if (!answer || answer.missed) return false;
    if (question.type === "choice") return answer.value === question.answerIndex;
    return Number(answer.value) === Number(question.answer);
  }

  answerEntry(playerId, answer, question) {
    const player = this.player(playerId);
    const missed = !answer || answer.missed;
    const skipped = answer?.reason === "skipped";
    const entry = {
      playerId,
      name: player?.name || "Игрок",
      color: player?.color || "#888",
      missed,
      skipped,
      elapsedMs: answer?.elapsedMs ?? 0,
      correct: this.answerCorrect(question, answer),
      value: missed ? null : answer.value,
    };
    if (question.type === "choice") {
      entry.text = skipped
        ? "Не требовался"
        : missed
          ? "Нет ответа"
          : question.options[answer.value] || "—";
      entry.optionIndex = missed ? null : answer.value;
    } else {
      entry.text = skipped
        ? "Не требовался"
        : missed
          ? "Нет ответа"
          : formatAnswer(answer.value, question.unit);
      entry.distance = missed ? null : Math.abs(Number(answer.value) - Number(question.answer));
    }
    return entry;
  }

  revealQuestion(question) {
    return copy(question);
  }

  numericRanking(question, active) {
    const targets = active.targets.slice();
    const orderIndex = new Map(this.playerIds().map((id, index) => [id, index]));
    return targets.sort((a, b) => {
      const aa = active.answers[a];
      const ab = active.answers[b];
      const da = !aa || aa.missed ? Infinity : Math.abs(Number(aa.value) - Number(question.answer));
      const db = !ab || ab.missed ? Infinity : Math.abs(Number(ab.value) - Number(question.answer));
      if (da !== db) return da - db;
      const ea = aa?.elapsedMs ?? Infinity;
      const eb = ab?.elapsedMs ?? Infinity;
      if (ea !== eb) return ea - eb;
      return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
    });
  }

  finalizeQuestion(now) {
    const state = this.state;
    if (!state || state.phase !== "question") return;
    const active = state.active;
    const question = active.question;
    for (const id of active.targets) {
      if (!active.answers[id]) {
        active.answers[id] = {
          value: null,
          elapsedMs: active.durationMs,
          missed: true,
          reason: "timeout",
        };
      }
      if (this.answerCorrect(question, active.answers[id])) {
        state.correctCounts[id] = (state.correctCounts[id] || 0) + 1;
      }
    }

    if (active.purpose === "duel") {
      this.finalizeDuel(active, now);
      return;
    }

    if (active.purpose === "tiebreak") {
      this.finalizeTiebreak(active, now);
    }
  }

  // --- reveal ---

  enterReveal(result, pending, now) {
    this.clearBotPlans();
    this.state.phase = "reveal";
    this.state.pending = pending;
    this.state.active = {
      result,
      deadline: now + this.rules.revealMs,
      startedAt: now,
      durationMs: this.rules.revealMs,
      ready: [],
    };
    this.scheduleBots(now);
  }

  submitReady(playerId, at) {
    const state = this.state;
    if (!state || state.phase !== "reveal") return false;
    if (!this.player(playerId)) return false;
    const active = state.active;
    if (!active.ready.includes(playerId)) active.ready.push(playerId);
    const online = state.players.filter((player) => player.online).map((player) => player.id);
    const hostReady = playerId === state.hostId;
    if (hostReady || (online.length && online.every((id) => active.ready.includes(id)))) {
      const pending = state.pending;
      state.pending = null;
      this.clearBotPlans();
      if (pending) this.runPending(pending, at);
    }
    return true;
  }

  // --- selection ---

  startSelectPhase(purpose, pickerId, options, now) {
    const durationMs = this.timerMs("select");
    const picker = this.player(pickerId);
    this.clearBotPlans();
    this.state.phase = "select";
    this.state.active = {
      purpose,
      pickerId,
      options: options.slice(),
      startedAt: now,
      deadline: picker && !picker.online ? now : now + durationMs,
      durationMs,
    };
    this.scheduleBots(now);
  }

  submitPick(playerId, regionId, at) {
    const state = this.state;
    if (!state || state.phase !== "select") return false;
    const active = state.active;
    if (active.pickerId !== playerId) return false;
    if (!active.options.includes(regionId)) return false;
    this.applySelect(regionId, at);
    return true;
  }

  timeoutSelect(now) {
    const active = this.state.active;
    if (!active || !active.options.length) return;
    const regionId = active.options[Math.floor(this.rng() * active.options.length)];
    this.applySelect(regionId, now);
  }

  applySelect(regionId, now) {
    const state = this.state;
    const active = state.active;
    const purpose = active.purpose;
    const pickerId = active.pickerId;
    this.clearBotPlans();

    if (purpose === "capital") {
      state.territories[regionId] = {
        owner: pickerId,
        capital: true,
        lives: this.rules.capitalLives,
      };
      state.turnIndex += 1;
      if (state.turnIndex < state.turnOrder.length && this.freeRegions().length) {
        this.startCapitalPick(now);
      } else {
        this.startExpansionRound(now);
      }
      return;
    }

    if (purpose === "expand") {
      state.territories[regionId] = { owner: pickerId, capital: false, lives: 0 };
      state.turnIndex += 1;
      if (!this.freeRegions().length) {
        this.startBattle(now);
      } else if (state.turnIndex < state.turnOrder.length) {
        this.startExpandPick(now);
      } else {
        this.startExpansionRound(now);
      }
      return;
    }

    if (purpose === "attack") {
      const target = state.territories[regionId];
      state.attack = {
        attackerId: pickerId,
        defenderId: target.owner,
        regionId,
        beforeScores: this.scores().scores,
        duel: null,
        tiebreak: null,
        tiebreakFallback: false,
      };
      this.startDuelQuestion(now);
    }
  }

  // --- flow: capitals and expansion ---

  startCapitalPick(now) {
    const free = this.freeRegions();
    if (!free.length) {
      this.startExpansionRound(now);
      return;
    }
    if (this.state.turnIndex >= this.state.turnOrder.length) {
      this.startExpansionRound(now);
      return;
    }
    const pickerId = this.state.turnOrder[this.state.turnIndex];
    this.startSelectPhase("capital", pickerId, free, now);
  }

  startExpansionRound(now) {
    const free = this.freeRegions();
    if (!free.length) {
      this.startBattle(now);
      return;
    }
    this.state.expansionRound += 1;
    this.state.turnOrder = this.playerIds();
    this.state.turnIndex = 0;
    this.startExpandPick(now);
  }

  startExpandPick(now) {
    const free = this.freeRegions();
    if (!free.length) {
      this.startBattle(now);
      return;
    }
    if (this.state.turnIndex >= this.state.turnOrder.length) {
      this.startExpansionRound(now);
      return;
    }
    const pickerId = this.state.turnOrder[this.state.turnIndex];
    const options = this.expandOptionsFor(pickerId);
    this.startSelectPhase("expand", pickerId, options, now);
  }

  // --- flow: battles ---

  startBattle(now) {
    this.state.round = 1;
    this.startBattleRound(now);
  }

  startBattleRound(now) {
    const base = this.playerIds();
    const offset = (this.state.round - 1) % base.length;
    this.state.turnOrder = [...base.slice(offset), ...base.slice(0, offset)];
    this.state.turnIndex = 0;
    this.startBattleAttack(now);
  }

  startBattleAttack(now) {
    const state = this.state;
    while (state.turnIndex < state.turnOrder.length) {
      const actor = state.turnOrder[state.turnIndex];
      const options = this.attackOptionsFor(actor);
      if (options.length) {
        this.startSelectPhase("attack", actor, options, now);
        return;
      }
      state.turnIndex += 1;
    }
    if (state.round >= state.settings.battleRounds) {
      this.finishGame(now);
      return;
    }
    state.round += 1;
    this.startBattleRound(now);
  }

  startDuelQuestion(now) {
    const attack = this.state.attack;
    this.startQuestion("duel", {
      now,
      targets: [attack.attackerId, attack.defenderId],
      type: "choice",
    });
  }

  finalizeDuel(active, now) {
    const state = this.state;
    const attack = state.attack;
    const question = active.question;
    const attackerAnswer = active.answers[attack.attackerId];
    const defenderAnswer = active.answers[attack.defenderId];
    const attackerCorrect = this.answerCorrect(question, attackerAnswer);
    const defenderCorrect = this.answerCorrect(question, defenderAnswer);
    attack.duel = {
      question: this.revealQuestion(question),
      answers: copy(active.answers),
      correct: {
        [attack.attackerId]: attackerCorrect,
        [attack.defenderId]: defenderCorrect,
      },
    };

    if (attackerCorrect && defenderCorrect) {
      const used = new Set(state.usedQuestions);
      const tiebreak = this.questionSource("number", used, state.settings);
      if (tiebreak) {
        this.startQuestionWith(
          "tiebreak",
          tiebreak,
          "number",
          [attack.attackerId, attack.defenderId],
          now
        );
        return;
      }
      attack.tiebreakFallback = true;
      const attackerElapsed = attackerAnswer?.elapsedMs ?? Infinity;
      const defenderElapsed = defenderAnswer?.elapsedMs ?? Infinity;
      const winnerId =
        attackerElapsed < defenderElapsed ? attack.attackerId : attack.defenderId;
      this.resolveAttack(winnerId, now);
      return;
    }

    const winnerId =
      attackerCorrect && !defenderCorrect ? attack.attackerId : attack.defenderId;
    this.resolveAttack(winnerId, now);
  }

  finalizeTiebreak(active, now) {
    const state = this.state;
    const attack = state.attack;
    const question = active.question;
    attack.tiebreak = {
      question: this.revealQuestion(question),
      answers: copy(active.answers),
    };
    const compare = (playerId) => {
      const answer = active.answers[playerId];
      const distance =
        !answer || answer.missed ? Infinity : Math.abs(Number(answer.value) - Number(question.answer));
      return { distance, elapsed: answer?.elapsedMs ?? Infinity };
    };
    const attacker = compare(attack.attackerId);
    const defender = compare(attack.defenderId);
    let winnerId = attack.defenderId;
    if (attacker.distance < defender.distance) {
      winnerId = attack.attackerId;
    } else if (attacker.distance === defender.distance) {
      if (attacker.elapsed < defender.elapsed) winnerId = attack.attackerId;
    }
    this.resolveAttack(winnerId, now);
  }

  resolveAttack(winnerId, now) {
    const state = this.state;
    const attack = state.attack;
    const cell = state.territories[attack.regionId];
    const outcome = {
      attackerId: attack.attackerId,
      defenderId: attack.defenderId,
      regionId: attack.regionId,
      regionName: this.regionName(attack.regionId),
      attackerWon: winnerId === attack.attackerId,
      capitalHit: false,
      livesLeft: cell.capital ? cell.lives : null,
      captured: false,
    };
    if (winnerId === attack.attackerId) {
      if (cell.capital) {
        cell.lives = Math.max(0, cell.lives - 1);
        outcome.capitalHit = true;
        outcome.livesLeft = cell.lives;
        if (cell.lives === 0) {
          cell.owner = attack.attackerId;
          cell.lives = this.rules.capitalLives;
          outcome.captured = true;
          outcome.ownerChanged = true;
          outcome.newOwner = attack.attackerId;
          outcome.livesLeft = cell.lives;
        }
      } else {
        cell.owner = attack.attackerId;
        outcome.captured = true;
        outcome.ownerChanged = true;
        outcome.newOwner = attack.attackerId;
      }
    }
    const after = this.scores().scores;
    const before = attack.beforeScores || {};
    const scoreChanges = zeroMap(this.playerIds());
    for (const id of this.playerIds()) {
      scoreChanges[id] = (after[id] || 0) - (before[id] || 0);
    }
    const duelQuestion = attack.duel?.question || null;
    const duelAnswers = attack.duel?.answers || {};
    const duelEntries = [
      {
        playerId: attack.attackerId,
        name: this.player(attack.attackerId)?.name || "Атакующий",
        color: this.player(attack.attackerId)?.color || "#888",
        role: "attacker",
        answer: this.answerEntry(attack.attackerId, duelAnswers[attack.attackerId], duelQuestion),
      },
      {
        playerId: attack.defenderId,
        name: this.player(attack.defenderId)?.name || "Защитник",
        color: this.player(attack.defenderId)?.color || "#888",
        role: "defender",
        answer: this.answerEntry(attack.defenderId, duelAnswers[attack.defenderId], duelQuestion),
      },
    ];
    const result = {
      kind: "duel",
      question: duelQuestion,
      correctText: duelQuestion?.correctText || "",
      explanation: duelQuestion?.explanation || "",
      answers: duelEntries,
      tiebreak: null,
      tiebreakFallback: !!attack.tiebreakFallback,
      outcome: { ...outcome, scoreChanges },
      scoreChanges,
    };
    if (attack.tiebreak) {
      const tbQuestion = attack.tiebreak.question;
      const tbAnswers = attack.tiebreak.answers;
      result.tiebreak = {
        question: tbQuestion,
        correctText: tbQuestion.correctText,
        explanation: tbQuestion.explanation,
        answers: [attack.attackerId, attack.defenderId].map((id) => {
          const entry = this.answerEntry(id, tbAnswers[id], tbQuestion);
          entry.role = id === attack.attackerId ? "attacker" : "defender";
          return entry;
        }),
      };
    }
    this.enterReveal(result, { type: "after_attack" }, now);
  }

  // --- pending steps ---

  runPending(pending, now) {
    if (!pending) return;
    if (pending.type === "after_attack") {
      this.state.attack = null;
      this.state.turnIndex += 1;
      this.startBattleAttack(now);
    }
  }

  // --- final ---

  finishGame(now) {
    const state = this.state;
    const summary = this.scores();
    const orderIndex = new Map(this.playerIds().map((id, index) => [id, index]));
    const ranking = state.players
      .map((player) => ({
        id: player.id,
        name: player.name,
        color: player.color,
        bot: player.bot,
        score: summary.scores[player.id] || 0,
        regions: summary.counts[player.id] || 0,
        capitals: summary.capitals[player.id] || 0,
        correct: state.correctCounts[player.id] || 0,
      }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.regions - a.regions ||
          b.correct - a.correct ||
          (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0)
      )
      .map((item, index) => ({ ...item, place: index + 1 }));
    this.clearBotPlans();
    state.phase = "final";
    state.pending = null;
    state.turnOrder = [];
    state.turnIndex = 0;
    state.active = { ranking, finishedAt: now };
  }

  // --- online and bots ---

  setOnline(playerId, online, now) {
    const player = this.player(playerId);
    if (!player) return false;
    const next = !!online;
    if (player.online === next) return false;
    player.online = next;
    if (next) return true;
    const state = this.state;
    if (state.phase === "question" && state.active.targets.includes(playerId)) {
      if (!state.active.answers[playerId]) {
        state.active.answers[playerId] = {
          value: null,
          elapsedMs: state.active.durationMs,
          missed: true,
          reason: "offline",
        };
        const active = state.active;
        if (
          active.purpose === "duel" &&
          state.attack &&
          playerId === state.attack.attackerId &&
          !active.answers[state.attack.defenderId]
        ) {
          active.answers[state.attack.defenderId] = {
            value: null,
            elapsedMs: 0,
            missed: true,
            reason: "skipped",
          };
        }
        if (active.targets.every((id) => active.answers[id])) {
          this.finalizeQuestion(now);
        }
      }
      return true;
    }
    if (state.phase === "select" && state.active.pickerId === playerId) {
      this.timeoutSelect(now);
      return true;
    }
    return true;
  }

  botAnswer(question) {
    const accuracy = 0.55;
    const good = this.rng() < accuracy;
    if (question.type === "choice") {
      const total = question.options.length;
      if (good) return question.answerIndex;
      let wrong = Math.floor(this.rng() * (total - 1));
      if (wrong >= question.answerIndex) wrong += 1;
      return wrong;
    }
    const answer = Number(question.answer);
    if (good) {
      const span = Math.max(1, Math.round(Math.abs(answer) * 0.12));
      return answer + Math.round((this.rng() - 0.5) * 2 * span);
    }
    if (answer === 0) return Math.round(this.rng() * 100);
    const factor = 0.35 + this.rng() * 1.5;
    return Math.round(answer * factor + (this.rng() - 0.5) * 20);
  }

  scheduleBots(now) {
    this.clearBotPlans();
    const state = this.state;
    if (!state) return;
    const bots = state.players.filter((player) => player.bot);
    if (!bots.length) return;
    const active = state.active;
    if (!active || !active.deadline) return;

    if (state.phase === "question") {
      for (const bot of bots) {
        if (!active.targets.includes(bot.id)) continue;
        if (active.answers[bot.id]) continue;
        const limit = Math.max(300, Math.min(active.deadline - now - 300, active.durationMs * 0.78));
        const delay = Math.min(limit, 900 + this.rng() * Math.max(100, limit - 900));
        this.botPlans.set(bot.id, {
          kind: "answer",
          at: now + delay,
          value: this.botAnswer(active.question),
        });
      }
      return;
    }

    if (state.phase === "select") {
      const picker = this.player(active.pickerId);
      if (!picker?.bot || !active.options.length) return;
      const limit = Math.max(200, Math.min(active.deadline - now - 250, 4000));
      const delay = Math.min(limit, 500 + this.rng() * Math.max(100, limit - 500));
      const regionId = active.options[Math.floor(this.rng() * active.options.length)];
      this.botPlans.set(picker.id, { kind: "pick", at: now + delay, regionId });
      return;
    }

    if (state.phase === "reveal") {
      for (const bot of bots) {
        if (!bot.online) continue;
        if (active.ready.includes(bot.id)) continue;
        const limit = Math.max(200, active.deadline - now - 250);
        const delay = Math.min(limit, 1200 + this.rng() * 1400);
        this.botPlans.set(bot.id, { kind: "ready", at: now + delay });
      }
    }
  }

  tick(now) {
    if (!this.state) return false;
    let changed = false;
    for (let guard = 0; guard < 80; guard += 1) {
      const state = this.state;
      if (!ACTIVE_PHASES.has(state.phase)) break;

      const due = [...this.botPlans.entries()]
        .filter(([, plan]) => plan.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      if (due.length) {
        const [playerId, plan] = due[0];
        this.botPlans.delete(playerId);
        let applied = false;
        if (plan.kind === "answer") {
          applied = this.submitAnswer(playerId, plan.value, plan.at);
        } else if (plan.kind === "pick") {
          applied = this.submitPick(playerId, plan.regionId, plan.at);
        } else if (plan.kind === "ready") {
          applied = this.submitReady(playerId, plan.at);
        }
        if (applied) {
          changed = true;
          continue;
        }
        continue;
      }

      const active = state.active;
      if (!active || !active.deadline) break;
      if (now < active.deadline) break;

      if (state.phase === "question") {
        this.expireQuestion(now);
        changed = true;
        continue;
      }
      if (state.phase === "select") {
        this.timeoutSelect(now);
        changed = true;
        continue;
      }
      if (state.phase === "reveal") {
        const pending = state.pending;
        state.pending = null;
        this.clearBotPlans();
        if (pending) this.runPending(pending, now);
        changed = true;
        continue;
      }
    }
    return changed;
  }

  // --- views ---

  publicQuestion(question) {
    const result = {
      id: question.id,
      type: question.type,
      difficulty: question.difficulty,
      q: question.q,
    };
    if (question.type === "choice") result.options = question.options.slice();
    if (question.unit) result.unit = question.unit;
    return result;
  }

  publicState(now) {
    const state = this.state;
    if (!state) return null;
    const summary = this.scores();
    let active = null;
    if (state.phase === "question") {
      active = {
        purpose: state.active.purpose,
        question: this.publicQuestion(state.active.question),
        targets: state.active.targets.slice(),
        startedAt: state.active.startedAt,
        deadline: state.active.deadline,
        durationMs: state.active.durationMs,
        answered: Object.keys(state.active.answers),
      };
    } else if (state.phase === "select") {
      active = {
        purpose: state.active.purpose,
        pickerId: state.active.pickerId,
        options: state.active.options.slice(),
        startedAt: state.active.startedAt,
        deadline: state.active.deadline,
        durationMs: state.active.durationMs,
      };
    } else if (state.phase === "reveal") {
      active = {
        result: copy(state.active.result),
        deadline: state.active.deadline,
        startedAt: state.active.startedAt,
        durationMs: state.active.durationMs,
        ready: state.active.ready.slice(),
      };
    } else if (state.phase === "final") {
      active = copy(state.active);
    }
    return {
      phase: state.phase,
      hostId: state.hostId,
      players: state.players.map((player) => ({
        id: player.id,
        name: player.name,
        color: player.color,
        bot: player.bot,
        online: player.online,
      })),
      settings: copy(state.settings),
      mapId: state.settings.mapId || null,
      rules: copy(this.rules),
      territories: copy(state.territories),
      scores: summary.scores,
      regionCounts: summary.counts,
      capitalCounts: summary.capitals,
      correctCounts: copy(state.correctCounts),
      round: state.round,
      expansionRound: state.expansionRound,
      turnOrder: state.turnOrder.slice(),
      turnIndex: state.turnIndex,
      attack: state.attack
        ? {
            attackerId: state.attack.attackerId,
            defenderId: state.attack.defenderId,
            regionId: state.attack.regionId,
            regionName: this.regionName(state.attack.regionId),
          }
        : null,
      active,
      serverNow: now,
    };
  }
}
