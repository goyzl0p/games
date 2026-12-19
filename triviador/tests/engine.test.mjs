// Run: node tests/engine.test.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Engine,
  QuestionDeck,
  computePlan,
  prepareQuestion,
  validateMap,
} from "../js/engine.js";
import { GAME, defaultSettings } from "../js/config.js";

const here = dirname(fileURLToPath(import.meta.url));
for (const entry of GAME.maps) {
  const file = join(here, "..", entry.file.replace("./", ""));
  const mapData = JSON.parse(readFileSync(file, "utf8"));
  validateMap(mapData);
  assert(mapData.id === entry.id, `id карты не совпал с ${entry.id}`);
  assert(mapData.regions.length >= 8, `в ${entry.id} слишком мало областей`);
  for (const region of mapData.regions) {
    assert(region.neighbors.length >= 2, `у ${entry.id}:${region.id} мало соседей`);
    for (const other of region.neighbors) {
      const target = mapData.regions.find((item) => item.id === other);
      assert(target.neighbors.includes(region.id), `связь ${entry.id}:${region.id}-${other} не симметрична`);
    }
  }
}
const map = JSON.parse(readFileSync(join(here, "..", "maps", "europe.json"), "utf8"));
validateMap(map);

function lcg(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}



// Broken map must fail loudly.
let mapFailed = false;
try {
  validateMap({
    ...map,
    regions: map.regions.map((region, index) =>
      index === 0 ? { ...region, neighbors: [...region.neighbors, "r3"] } : region
    ),
  });
} catch {
  mapFailed = true;
}
assert(mapFailed, "несимметричная карта должна отклоняться");

// Plan for 15 regions, 3 players, 5 battle rounds.
const plan = computePlan(map.regions.length, 3, 5);
assert(plan.expansionRounds === 4, "ожидалось 4 раунда расширения");
assert(plan.number === 0, "числовые вопросы теперь только для тай-брейков");
assert(plan.choice === 15, "ожидалось 15 вопросов с вариантами");

// Fixture questions for the bots run.
const fixture = [];
for (let i = 1; i <= 40; i += 1) {
  fixture.push({
    packId: "test",
    key: `test:n${i}`,
    id: `n${i}`,
    type: "number",
    difficulty: 1,
    q: `Числовой вопрос ${i}`,
    answer: 10 + i * 7,
    unit: "шт",
    explanation: "Проверка.",
  });
}
for (let i = 1; i <= 30; i += 1) {
  fixture.push({
    packId: "test",
    key: `test:c${i}`,
    id: `c${i}`,
    type: "choice",
    difficulty: 1,
    q: `Вопрос с вариантами ${i}`,
    options: ["Первый", "Второй", "Третий", "Четвёртый"],
    answer: i % 4,
    explanation: "Проверка.",
  });
}

const rng = lcg(42);
const deck = new QuestionDeck(fixture, rng);
const settings = defaultSettings(["test"]);
settings.difficulty = "mix";
settings.timers = { number: 8, choice: 6, select: 5 };

const shown = new Set();
const engine = new Engine({
  map,
  hostId: "p1",
  rng,
  rules: { revealMs: 500 },
  questionSource: (type, used) => {
    const question = deck.draw(type, settings, used);
    if (question && shown.has(question.key)) {
      throw new Error(`повтор вопроса ${question.key}`);
    }
    if (question) shown.add(question.key);
    return question;
  },
});

const players = [
  { id: "p1", name: "Аня", bot: true, joinedAt: 1 },
  { id: "p2", name: "Борис", bot: true, joinedAt: 2 },
  { id: "p3", name: "Вера", bot: true, joinedAt: 3 },
];

let now = 1000;
engine.startMatch({ players, settings, now });

let steps = 0;
while (engine.state.phase !== "final" && steps < 50000) {
  now += 500;
  engine.tick(now);
  steps += 1;
  // Check that public snapshots never leak a live answer.
  if (steps % 50 === 0 && engine.state.phase === "question") {
    const snapshot = engine.publicState(now);
    const question = snapshot.active.question;
    assert(!("answer" in question), "публичный вопрос содержит answer");
    assert(!("answerIndex" in question), "публичный вопрос содержит answerIndex");
    assert(!("explanation" in question), "публичный вопрос содержит explanation");
  }
}

assert(engine.state.phase === "final", "партия ботов не дошла до финала");
assert(steps < 50000, "слишком много шагов");
const snapshot = engine.publicState(now);
assert(snapshot.active.ranking.length === 3, "в финале должны быть 3 игрока");
const totalRegions = map.regions.reduce(
  (sum, region) => sum + (snapshot.territories[region.id].owner ? 1 : 0),
  0
);
assert(totalRegions === 15, "все 15 областей должны быть заняты");
const usedUnique = new Set(engine.state.usedQuestions);
assert(
  usedUnique.size === engine.state.usedQuestions.length,
  "в партии есть повтор вопросов"
);
assert(engine.state.usedQuestions.length >= plan.choice, "использовано мало вопросов");
const totalScore = Object.values(snapshot.scores).reduce((sum, value) => sum + value, 0);
assert(totalScore === 3 * 500 + 12 * 100, "сумма очков должна быть постоянной");

// A player who disconnects in the middle of a question gets a missed answer.
const rng2 = lcg(7);
const deck2 = new QuestionDeck(fixture, rng2);
const engine2 = new Engine({
  map,
  hostId: "a",
  rng: rng2,
  rules: { revealMs: 500 },
  questionSource: (type, used) => deck2.draw(type, settings, used),
});
engine2.startMatch({
  players: [
    { id: "a", name: "Аня", joinedAt: 1 },
    { id: "b", name: "Борис", joinedAt: 2 },
    { id: "c", name: "Вера", joinedAt: 3 },
  ],
  settings: { ...settings, battleRounds: 1 },
  now: 1000,
});
let now2 = 1000;
let guard = 0;
while (engine2.state.phase !== "question" && guard < 500) {
  if (engine2.state.phase === "select") {
    const active = engine2.state.active;
    engine2.submitPick(active.pickerId, active.options[0], now2);
  }
  now2 += 100;
  engine2.tick(now2);
  guard += 1;
}
assert(engine2.state.phase === "question", "дуэль не началась");
const targets = engine2.state.active.targets;
const attackerId = targets[0];
const defenderId = targets[1];
engine2.submitAnswer(attackerId, 0, now2 + 100);
engine2.setOnline(defenderId, false, now2 + 200);
const duelResult = engine2.state.active.result;
const missedEntry = duelResult.answers.find((item) => item.playerId === defenderId);
assert(missedEntry?.answer?.missed === true, "нет ответа отключённого игрока");
engine2.setOnline(defenderId, true, now2 + 300);

// prepareQuestion shuffles options but keeps the right answer.
const rng3 = lcg(3);
const prepared = prepareQuestion(
  {
    id: "x1",
    type: "choice",
    difficulty: 2,
    q: "?",
    options: ["A", "B", "C", "D"],
    answer: 2,
    explanation: "",
  },
  rng3
);
assert(prepared.options[prepared.answerIndex] === "C", "перемешивание сломало ответ");

console.log(`OK: партия ботов завершена за ${steps} шагов, вопросов: ${usedUnique.size}.`);
