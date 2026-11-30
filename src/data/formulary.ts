// Формуляр клиники: какие препараты врачи назначают, их торговые названия, формы, дозировки и группа для проверки аллергии.
// Из него строятся список препаратов для подсказок при распознавании речи, проверка дозы и группы для проверки аллергий.
//
// Данные лежат в formulary-data.ts. Сейчас там ДЕМОНСТРАЦИОННЫЙ список (не медицинский справочник). Когда клиника пришлёт
// свой формуляр (таблица по образцу docs/formulary-template.csv), его подставляет команда:
//   npm run formulary -- путь/к/формуляру.csv
// Она проверяет таблицу и перезаписывает formulary-data.ts.
import { FORMULARY_CSV, FORMULARY_SOURCE } from "./formulary-data";

export interface Dose {
  value: number;
  unit: string; // мг, мкг, г, мл, мг/мл, МЕ, %
}

export interface FormularyEntry {
  name: string; // основное название, строчными: «амоксициллин»
  inn: string; // международное название латиницей
  tradeNames: string[];
  forms: string[];
  doses: Dose[]; // дозировки (сила) форм: «500 мг» — таблетка 500 мг
  allergyGroup: string; // группа для проверки аллергии: «пенициллины»; пусто — только сам препарат
  notes: string;
}

export const HEADER = ["name", "inn", "trade_names", "forms", "usual_doses", "allergy_group", "notes"] as const;

/** Разбор CSV с кавычками («"…, …"»). Разделитель — запятая; внутри полей списки через точку с запятой. */
function splitCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

const list = (s: string | undefined) => (s ?? "").split(";").map((x) => x.trim()).filter(Boolean);
const UNITS: Record<string, string> = { мг: "мг", mg: "мг", мкг: "мкг", mcg: "мкг", г: "г", g: "г", мл: "мл", ml: "мл", "мг/мл": "мг/мл", ме: "МЕ", ед: "МЕ", "%": "%" };

export function parseDose(s: string): Dose | null {
  const m = /^(\d+(?:[.,]\d+)?)\s*(мг\/мл|мкг|мг|mcg|mg|ml|мл|г|g|ме|ед|%)$/i.exec(s.trim());
  if (!m) return null;
  return { value: Number(m[1].replace(",", ".")), unit: UNITS[m[2].toLowerCase()] };
}

export interface ParseResult {
  entries: FormularyEntry[];
  problems: string[];
}

/** Проверяет и разбирает таблицу формуляра. Ошибки не скрываются: каждая строка с проблемой названа. */
export function parseFormulary(csv: string): ParseResult {
  const rows = splitCsv(csv);
  const problems: string[] = [];
  if (!rows.length) return { entries: [], problems: ["таблица пуста"] };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = Object.fromEntries(HEADER.map((h) => [h, head.indexOf(h)])) as Record<(typeof HEADER)[number], number>;
  if (col.name < 0) return { entries: [], problems: [`нет столбца name (ожидаются столбцы: ${HEADER.join(", ")})`] };
  const entries: FormularyEntry[] = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const get = (k: (typeof HEADER)[number]) => (col[k] >= 0 ? (r[col[k]] ?? "").trim() : "");
    const name = get("name").toLowerCase();
    if (!name) { problems.push(`строка ${line}: пустое название`); return; }
    if (!/^[а-яё][а-яё -]*$/i.test(name)) problems.push(`строка ${line}: название «${name}» должно быть по-русски, без цифр и знаков`);
    if (seen.has(name)) { problems.push(`строка ${line}: «${name}» уже есть выше`); return; }
    seen.add(name);
    const doses: Dose[] = [];
    for (const d of list(get("usual_doses"))) {
      const p = parseDose(d);
      if (p) doses.push(p);
      else if (!/^\d+\s*:\s*\d+$/.test(d)) problems.push(`строка ${line}: дозировка «${d}» не разобрана (пример: 500 мг; 100 мкг; 5 мл)`);
    }
    entries.push({
      name,
      inn: get("inn"),
      tradeNames: list(get("trade_names")).map((t) => t.toLowerCase()),
      forms: list(get("forms")),
      doses,
      allergyGroup: get("allergy_group").toLowerCase(),
      notes: get("notes"),
    });
  });
  return { entries, problems };
}

const parsed = parseFormulary(FORMULARY_CSV);
if (parsed.problems.length) console.warn("Формуляр: есть ошибки —", parsed.problems.join("; "));

/** Формуляр, которым пользуется приложение. */
export const FORMULARY: FormularyEntry[] = parsed.entries;
/** Откуда взят формуляр: «демо» или название файла клиники. */
export const FORMULARY_LABEL = FORMULARY_SOURCE;

/** Все названия для поиска в тексте: основные и торговые, строчными, без повторов. */
export function namesOf(entries: FormularyEntry[]): string[] {
  return [...new Set(entries.flatMap((e) => [e.name, ...e.tradeNames]))];
}

/** Коротко о препарате для подсказки врачу: «таблетки, суспензия; 250, 500 мг». */
export function describe(e: FormularyEntry): string {
  const byUnit = new Map<string, number[]>();
  for (const d of e.doses) byUnit.set(d.unit, [...(byUnit.get(d.unit) ?? []), d.value]);
  const doses = [...byUnit].map(([u, vs]) => `${vs.map((v) => String(v).replace(".", ",")).join(", ")} ${u}`).join("; ");
  return [e.forms.join(", "), doses].filter(Boolean).join("; ");
}
