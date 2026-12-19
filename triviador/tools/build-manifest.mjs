// Validate question packs and write packs/index.json.
// Run: node tools/build-manifest.mjs

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packsDir = join(here, "..", "packs");

function fail(errors) {
  for (const line of errors) console.error(line);
  const count = errors.length;
  console.error(`\nОшибок: ${count}. index.json не изменён.`);
  process.exit(1);
}

function checkQuestion(file, packId, question, seenIds, errors) {
  const where = `${file} · вопрос ${question?.id || "(без id)"}`;
  if (!question || typeof question !== "object") {
    errors.push(`${file}: вопрос не является объектом.`);
    return;
  }
  const id = question.id;
  if (typeof id !== "string" || !id.trim()) {
    errors.push(`${file}: вопрос без id.`);
  } else {
    const key = `${packId}:${id}`;
    if (seenIds.has(key)) {
      errors.push(`${where}: повтор id в паке.`);
    }
    seenIds.add(key);
  }
  if (question.type !== "choice" && question.type !== "number") {
    errors.push(`${where}: type должен быть "choice" или "number".`);
  }
  if (!Number.isInteger(question.difficulty) || question.difficulty < 1 || question.difficulty > 5) {
    errors.push(`${where}: difficulty должен быть целым числом 1–5.`);
  }
  if (typeof question.q !== "string" || !question.q.trim()) {
    errors.push(`${where}: пустой текст вопроса q.`);
  }
  if (typeof question.explanation !== "string") {
    errors.push(`${where}: поле explanation должно быть строкой.`);
  }
  if (question.tags !== undefined && !Array.isArray(question.tags)) {
    errors.push(`${where}: tags должен быть массивом.`);
  }
  if (question.type === "choice") {
    if (!Array.isArray(question.options) || question.options.length !== 4) {
      errors.push(`${where}: нужно ровно 4 варианта ответа.`);
    } else {
      question.options.forEach((option, index) => {
        if (typeof option !== "string" || !option.trim()) {
          errors.push(`${where}: вариант ${index + 1} пустой.`);
        }
      });
    }
    if (!Number.isInteger(question.answer) || question.answer < 0 || question.answer > 3) {
      errors.push(`${where}: answer для choice должен быть целым числом 0–3.`);
    }
  }
  if (question.type === "number") {
    if (typeof question.answer !== "number" || !Number.isFinite(question.answer)) {
      errors.push(`${where}: answer для number должен быть числом.`);
    }
    if (question.unit !== undefined && typeof question.unit !== "string") {
      errors.push(`${where}: unit должен быть строкой.`);
    }
  }
}

const errors = [];
const files = readdirSync(packsDir)
  .filter((name) => name.endsWith(".json") && name !== "index.json")
  .sort();

if (!files.length) {
  fail(["В папке packs нет файлов паков."]);
}

const packIds = new Map();
const manifestPacks = [];

for (const file of files) {
  const fullPath = join(packsDir, file);
  let raw;
  try {
    raw = JSON.parse(readFileSync(fullPath, "utf8"));
  } catch (error) {
    errors.push(`${file}: не удалось прочитать JSON (${error.message}).`);
    continue;
  }
  if (!raw || typeof raw !== "object") {
    errors.push(`${file}: пак должен быть объектом.`);
    continue;
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) errors.push(`${file}: нет id пака.`);
  if (id && packIds.has(id)) {
    errors.push(`${file}: id пака "${id}" уже есть в ${packIds.get(id)}.`);
  }
  if (id) packIds.set(id, file);
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) errors.push(`${file}: нет title.`);
  if (typeof raw.description !== "string") errors.push(`${file}: нет description.`);
  if (typeof raw.lang !== "string" || !raw.lang.trim()) errors.push(`${file}: нет lang.`);
  if (!Array.isArray(raw.questions) || !raw.questions.length) {
    errors.push(`${file}: questions должен быть непустым массивом.`);
    continue;
  }

  const seenIds = new Set();
  const counts = { total: 0, choice: 0, number: 0 };
  const byDifficulty = {};
  for (const question of raw.questions) {
    checkQuestion(file, id || file, question, seenIds, errors);
    if (question?.type === "choice" || question?.type === "number") {
      counts.total += 1;
      counts[question.type] += 1;
      const level = String(question.difficulty);
      byDifficulty[level] = (byDifficulty[level] || 0) + 1;
    }
  }

  manifestPacks.push({
    id,
    title,
    description: raw.description || "",
    lang: raw.lang || "ru",
    file,
    counts,
    byDifficulty,
  });
}

if (errors.length) fail(errors);

const manifest = {
  version: 1,
  packs: manifestPacks,
};
writeFileSync(join(packsDir, "index.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`Готово: ${manifestPacks.length} пак(ов), index.json обновлён.`);
for (const pack of manifestPacks) {
  console.log(
    `- ${pack.id}: ${pack.title} (${pack.counts.choice} с вариантами, ${pack.counts.number} числовых)`
  );
}
