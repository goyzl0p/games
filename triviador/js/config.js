// Game settings for Triviador. No DOM and no network here.

export const GAME = {
  id: "triviador",
  title: "Тривиадор",
  channelPrefix: "triviador",
  maps: [
    { id: "uk", title: "Великобритания", file: "./maps/uk.json" },
    { id: "france", title: "Франция", file: "./maps/france.json" },
    { id: "germany", title: "Германия", file: "./maps/germany.json" },
    { id: "italy", title: "Италия", file: "./maps/italy.json" },
    { id: "spain", title: "Испания", file: "./maps/spain.json" },
    { id: "russia", title: "Россия", file: "./maps/russia.json" },
    { id: "usa", title: "США", file: "./maps/usa.json" },
    { id: "china", title: "Китай", file: "./maps/china.json" },
    { id: "europe", title: "Европа", file: "./maps/europe.json" },
    { id: "asia", title: "Азия", file: "./maps/asia.json" },
    { id: "africa", title: "Африка", file: "./maps/africa.json" },
    { id: "north-america", title: "Северная Америка", file: "./maps/north-america.json" },
    { id: "south-america", title: "Южная Америка", file: "./maps/south-america.json" },
    { id: "oceania", title: "Австралия и Океания", file: "./maps/oceania.json" },
  ],
  defaultMapId: "uk",
  minPlayers: 2,
  maxPlayers: 4,
  defaultPlayers: 3,
  battleRounds: 5,
  capitalLives: 3,
  regionPoints: 100,
  capitalPoints: 500,
  revealMs: 6000,
  timers: {
    number: 20,
    choice: 15,
    select: 20,
  },
  difficulty: {
    easy: { label: "Лёгкая", levels: [1, 2] },
    medium: { label: "Средняя", levels: [3] },
    hard: { label: "Сложная", levels: [4, 5] },
    mix: { label: "Микс", levels: [1, 2, 3, 4, 5] },
  },
  colors: ["#2563eb", "#dc2626", "#16a34a", "#d97706"],
  botNames: ["Умник", "Везунчик", "Смельчак"],
};

export function levelsForDifficulty(name) {
  const item = GAME.difficulty[name] || GAME.difficulty.mix;
  return item.levels;
}

export function defaultSettings(packIds = []) {
  return {
    packIds: packIds.slice(),
    difficulty: "mix",
    mapId: GAME.defaultMapId,
    battleRounds: GAME.battleRounds,
    timers: { ...GAME.timers },
  };
}

export function normalizeSettings(input, fallbackPackIds = []) {
  const source = input && typeof input === "object" ? input : {};
  const packIds = Array.isArray(source.packIds)
    ? [...new Set(source.packIds.filter((id) => typeof id === "string" && id.trim()))]
    : fallbackPackIds.slice();
  const difficulty = Object.prototype.hasOwnProperty.call(
    GAME.difficulty,
    source.difficulty
  )
    ? source.difficulty
    : "mix";
  const mapId =
    typeof source.mapId === "string" && source.mapId.trim()
      ? source.mapId.trim()
      : GAME.defaultMapId;
  const rounds = Number(source.battleRounds);
  const battleRounds = Number.isFinite(rounds)
    ? Math.min(9, Math.max(1, Math.round(rounds)))
    : GAME.battleRounds;
  const timers = source.timers && typeof source.timers === "object" ? source.timers : {};
  const clampTimer = (value, fallback) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(120, Math.max(5, Math.round(number)));
  };
  return {
    packIds,
    difficulty,
    mapId,
    battleRounds,
    timers: {
      number: clampTimer(timers.number, GAME.timers.number),
      choice: clampTimer(timers.choice, GAME.timers.choice),
      select: clampTimer(timers.select, GAME.timers.select),
    },
  };
}
