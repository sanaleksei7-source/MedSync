// Отчёт Semgrep для CI (шаг 6.1): node scripts/semgrep-report.mjs semgrep.json
// Каждая находка становится аннотацией GitHub (видна на странице запуска даже без входа в GitHub, в отличие от журналов),
// а сводная таблица — итогом шага. Код выхода: 1, если есть находки с уровнем из SEMGREP_FAIL_ON (например, ERROR);
// по умолчанию 0 — только отчёт, пока набор правил не выверен.
// Обычный JavaScript без зависимостей: шаг Semgrep в CI не ставит пакеты проекта.
import { appendFileSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? "semgrep.json";
const report = JSON.parse(readFileSync(file, "utf-8"));
const results = report.results ?? [];
const errors = report.errors ?? [];
const failOn = new Set((process.env.SEMGREP_FAIL_ON ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));

const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s) => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
const bySeverity = {};
for (const r of results) {
  const sev = (r.extra?.severity ?? "INFO").toUpperCase();
  bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
  const level = sev === "ERROR" ? "error" : sev === "WARNING" ? "warning" : "notice";
  const rule = r.check_id.split(".").slice(-1)[0];
  const msg = (r.extra?.message ?? "").split("\n")[0].slice(0, 300);
  console.log(`::${level} file=${escProp(r.path)},line=${r.start?.line ?? 1},title=${escProp(`Semgrep ${rule}`)}::${esc(msg)}`);
}
// GitHub показывает не больше 10 предупреждений на шаг: полный список — одной заметкой, чтобы ничего не терялось.
if (results.length) console.log(`::notice title=${escProp(`Semgrep: все находки (${results.length})`)}::${esc(results.map((r) => `${(r.extra?.severity ?? "").toUpperCase()} ${r.path}:${r.start?.line ?? ""} ${r.check_id}`).join("\n"))}`);
for (const e of errors.slice(0, 10)) console.log(`::warning title=Semgrep error::${esc((e.message ?? e.type ?? "error").toString().slice(0, 300))}`);

const lines = [
  "## Semgrep",
  "",
  `Находок: **${results.length}** (${Object.entries(bySeverity).map(([k, v]) => `${k}: ${v}`).join(", ") || "нет"}); ошибок разбора: ${errors.length}.`,
  "",
];
if (results.length) {
  lines.push("| Уровень | Правило | Файл | Строка |", "|---|---|---|---|");
  for (const r of results.slice(0, 100)) lines.push(`| ${r.extra?.severity ?? ""} | ${r.check_id.split(".").slice(-1)[0]} | ${r.path} | ${r.start?.line ?? ""} |`);
  if (results.length > 100) lines.push(`| … | ещё ${results.length - 100} | | |`);
}
lines.push("", failOn.size ? `Сборка падает на уровнях: ${[...failOn].join(", ")}.` : "Режим «только отчёт»: сборка из-за находок не падает.");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
else console.log(lines.join("\n"));

const failing = results.filter((r) => failOn.has((r.extra?.severity ?? "").toUpperCase())).length;
if (failing) console.log(`::error title=Semgrep::${failing} находок уровня ${[...failOn].join("/")}`);
process.exitCode = failing ? 1 : 0;
