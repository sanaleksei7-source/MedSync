// Назначения, выбранные врачом по формуляру (шаг 2.5). Название и дозировку врач подтверждает щелчком из списка
// формуляра, а не берёт из распознанной речи: распознавание путает названия и числа («Альмепрозол», «80 50 мг»).
// Общие для сервера и страницы чистые функции: сервер по ним проверяет данные и правила подписи, страница — показывает.
import { FORMULARY, type Dose, type FormularyEntry } from "../data/formulary";
import { allergyStems } from "../data/allergy";
import type { Line } from "../data/script";
import { suggestDrug } from "../audio/suggest";

export interface Prescription {
  id: string;
  drug: string; // основное название из формуляра
  strength: string; // одна из дозировок формуляра: «20 мг»
  instructions: string; // как принимать: «1 раз утром, 14 дней»
  fromLine?: number; // из какой реплики разговора предложено
  allergyAck?: boolean; // врач подтвердил назначение, несмотря на аллергию
  addedAt: string;
}

export const MAX_RX = 30;
export const MAX_INSTRUCTIONS = 300;
export const RX_SECTION = "Назначения (выбраны по формуляру)";

export const doseLabel = (d: Dose) => `${String(d.value).replace(".", ",")} ${d.unit}`;
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();

/** Запись формуляра по основному или торговому названию. */
export function entryByName(name: string, f: FormularyEntry[] = FORMULARY): FormularyEntry | undefined {
  const n = norm(name);
  return f.find((e) => e.name === n || e.tradeNames.includes(n));
}

export const strengthsOf = (drug: string, f: FormularyEntry[] = FORMULARY): string[] => (entryByName(drug, f)?.doses ?? []).map(doseLabel);

/** Поиск по формуляру для поля ввода: по началу и части названия, торговым названиям и по звучанию. */
export function searchFormulary(query: string, f: FormularyEntry[] = FORMULARY, limit = 8): FormularyEntry[] {
  const q = norm(query);
  if (q.length < 2) return [];
  const score = (e: FormularyEntry) => {
    const names = [e.name, ...e.tradeNames];
    if (names.some((n) => n.startsWith(q))) return 0;
    if (names.some((n) => n.includes(q))) return 1;
    const guess = q.length >= 6 ? suggestDrug(q, names) : null;
    return guess ? 2 : 9;
  };
  return f.map((e) => ({ e, s: score(e) })).filter((x) => x.s < 9).sort((a, b) => a.s - b.s || a.e.name.localeCompare(b.e.name, "ru")).slice(0, limit).map((x) => x.e);
}

export interface RxConflict {
  rxId: string;
  drug: string;
  allergen: string;
}

/** Назначения, которые попадают под аллергию пациента (по группам формуляра, включая торговые названия). */
export function rxConflicts(allergies: string[], rx: Prescription[], f: FormularyEntry[] = FORMULARY): RxConflict[] {
  const out: RxConflict[] = [];
  for (const p of rx) {
    const entry = entryByName(p.drug, f);
    const names = entry ? [entry.name, ...entry.tradeNames] : [norm(p.drug)];
    for (const allergy of allergies) {
      const stems = allergyStems(allergy, f);
      if (names.some((n) => stems.some((s) => norm(n).replace(/[^а-яa-z]/g, "").startsWith(s)))) {
        out.push({ rxId: p.id, drug: p.drug, allergen: allergy });
        break;
      }
    }
  }
  return out;
}

/** Конфликты, которые мешают подписи: врач ещё не подтвердил назначение и не убрал его. */
export const rxBlocking = (allergies: string[], rx: Prescription[], f: FormularyEntry[] = FORMULARY) =>
  rxConflicts(allergies, rx, f).filter((c) => !rx.find((p) => p.id === c.rxId)?.allergyAck);

export const rxLine = (p: Prescription) => `${p.drug} ${p.strength}${p.instructions ? ` — ${p.instructions}` : ""}`;

export interface RxProposal {
  drug: string;
  fromLine: number;
  /** Доза, которую услышали рядом с названием («28 мг»), если она есть. */
  spokenDose?: string;
  /** Услышанная доза есть среди дозировок формуляра — её можно выбрать сразу. */
  doseMatches: boolean;
}

const UNIT: [RegExp, string][] = [[/^(мг|миллиграмм\p{L}*)$/u, "мг"], [/^(мкг|микрограмм\p{L}*)$/u, "мкг"], [/^(мл|миллилитр\p{L}*)$/u, "мл"], [/^(г|грамм\p{L}*)$/u, "г"]];

/** Препараты, которые врач назвал в разговоре: предложения «добавить в назначения». Название и доза потом подтверждаются щелчком. */
export function proposalsFrom(lines: Line[], already: Prescription[] = [], f: FormularyEntry[] = FORMULARY): RxProposal[] {
  const out: RxProposal[] = [];
  const taken = new Set(already.map((p) => p.drug));
  for (const l of lines) {
    if (l.speaker !== "Врач") continue;
    const tokens = l.text.split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const w = norm(tokens[i]).replace(/[^а-я]/g, "");
      if (w.length < 4) continue;
      const exact = f.find((e) => [e.name, ...e.tradeNames].some((n) => n.length >= 4 && (w === norm(n) || (w.startsWith(norm(n)) && w.length - n.length <= 3))));
      const guessed = exact ? undefined : suggestDrug(tokens[i]);
      const entry = exact ?? (guessed ? entryByName(guessed, f) : undefined);
      if (!entry || taken.has(entry.name)) continue;
      taken.add(entry.name);
      let spokenDose: string | undefined;
      for (let j = i + 1; j < Math.min(tokens.length, i + 6); j++) {
        const num = /^(\d+(?:[.,]\d+)?)[.,;:]?$/.exec(tokens[j]);
        if (!num) continue;
        const unit = UNIT.find(([re]) => re.test((tokens[j + 1] ?? "").toLowerCase().replace(/[^\p{L}]/gu, "")))?.[1];
        if (unit) spokenDose = `${num[1].replace(/[.,;:]$/, "").replace(".", ",")} ${unit}`;
        break;
      }
      out.push({ drug: entry.name, fromLine: l.id, ...(spokenDose ? { spokenDose } : {}), doseMatches: !!spokenDose && entry.doses.map(doseLabel).includes(spokenDose) });
    }
  }
  return out;
}

export type RxOp =
  | { op: "add"; drug: string; strength: string; instructions?: string; fromLine?: number }
  | { op: "remove"; id: string }
  | { op: "ack"; id: string };
