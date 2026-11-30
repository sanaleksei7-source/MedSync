// Подключение формуляра клиники (шаг 2.4):
//   npm run formulary -- путь/к/формуляру.csv
// Таблица — по образцу docs/formulary-template.csv (UTF-8, столбцы name, inn, trade_names, forms, usual_doses, allergy_group, notes;
// внутри ячеек списки через точку с запятой). Excel: «Сохранить как» → «CSV UTF-8 (разделитель — запятая)».
// Команда проверяет таблицу; если есть ошибки — показывает их и ничего не меняет. Иначе перезаписывает src/data/formulary-data.ts.
// Для проверки без записи: --check. Записать в другое место: --out <файл>.
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseFormulary } from "../src/data/formulary";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--out");
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : "src/data/formulary-data.ts";
if (!file) {
  console.error("Использование: npm run formulary -- путь/к/формуляру.csv [--check] [--out файл]");
  process.exit(2);
}

const csv = readFileSync(file, "utf-8");
const { entries, problems } = parseFormulary(csv);
if (problems.length) {
  console.error(`В таблице ${problems.length} ошибок, формуляр НЕ подключён:`);
  for (const p of problems) console.error("  -", p);
  process.exit(1);
}
if (!entries.length) {
  console.error("В таблице нет ни одного препарата, формуляр НЕ подключён.");
  process.exit(1);
}
if (/ПРИМЕР/i.test(csv)) console.warn("Внимание: в таблице остались строки-примеры из образца (ПРИМЕР). Уберите их, если это не нужные препараты.");

const groups = [...new Set(entries.map((e) => e.allergyGroup).filter(Boolean))];
const noDoses = entries.filter((e) => !e.doses.length).map((e) => e.name);
console.log(`Препаратов: ${entries.length}. Групп для проверки аллергии: ${groups.length} (${groups.join(", ") || "нет"}).`);
if (noDoses.length) console.log(`Без дозировок (доза не будет проверяться): ${noDoses.join(", ")}.`);

if (args.includes("--check")) process.exit(0);

// Содержимое кладётся в шаблонную строку: обратные кавычки и ${ экранируются.
const body = csv.replace(/^﻿/, "").replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
const source = `формуляр клиники: ${basename(file)}, подключён ${new Date().toISOString().slice(0, 10)}`;
writeFileSync(
  out,
  `// Данные формуляра. Файл перезаписан командой \`npm run formulary\`; правьте таблицу, а не этот файл.\n` +
    `export const FORMULARY_SOURCE = ${JSON.stringify(source)};\n\n` +
    `export const FORMULARY_CSV = \`${body}${body.endsWith("\n") ? "" : "\n"}\`;\n`,
);
console.log(`Записано: ${out}. Пересоберите приложение (npm run build) и перезапустите сервер, чтобы формуляр начал действовать.`);
