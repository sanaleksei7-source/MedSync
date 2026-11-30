// Подсказки по препаратам в расшифровке (шаг 2.4):
//  1) название распознано с ошибкой — предлагаем похожее из формуляра (сравнение «по звучанию»: в русской речи
//     о и а, е и и, звонкие и глухие на слух путаются, удвоенные буквы не слышны);
//  2) название распалось на два слова («амладит пин») — пробуем склеить соседние слова;
//  3) названная доза не совпадает ни с одной дозировкой препарата в формуляре — просим проверить.
// Ничего не заменяется и не исправляется само: решает врач.
import { FORMULARY, describe, type FormularyEntry } from "../data/formulary";
import { DRUG_LEXICON } from "../data/drugs";

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}]/gu, "");

function lev(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

/** Запись «по звучанию»: то, что на слух в русском почти не различается, приводится к одному виду. */
export function phonetic(s: string): string {
  return norm(s)
    .replace(/[ьъ]/g, "")
    .replace(/ц/g, "с")
    .replace(/[оы]/g, (c) => (c === "о" ? "а" : "и"))
    .replace(/[эея]/g, "и")
    .replace(/ю/g, "у")
    .replace(/й/g, "и")
    .replace(/б/g, "п").replace(/в/g, "ф").replace(/г/g, "к").replace(/д/g, "т").replace(/ж/g, "ш").replace(/з/g, "с")
    .replace(/(.)\1+/g, "$1"); // удвоенные буквы на слух не слышны
}

/** Слово уже написано правильно: совпадает с названием или это его падежная форма («фурацилина», «аспирином»). */
function isCorrectForm(w: string, n: string): boolean {
  return w === n || (w.startsWith(n) && w.length - n.length <= 3);
}

/** Возвращает препарат из списка, на который похоже слово, или null. Правильно написанные слова не трогает. */
export function suggestDrug(word: string, lexicon: string[] = DRUG_LEXICON): string | null {
  const w = norm(word);
  if (w.length < 6) return null;
  const pw = phonetic(w);
  let best: string | null = null;
  let bestDist = Infinity;
  for (const drug of lexicon) {
    const n = norm(drug);
    if (n.length < 4) continue; // «АЦЦ», «МИГ» — слишком коротко для сравнения на слух
    if (isCorrectForm(w, n)) return null;
    const pn = phonetic(n);
    if (pw[0] !== pn[0]) continue; // первый звук слышен хорошо: «миндалины» — не «Вентолин»
    // слово может быть падежной формой: тогда сравниваем и по началу такой же длины (только для обычных окончаний,
    // иначе «аспирантура» начинается почти как «аспирин»)
    const caseForm = w.length - n.length >= 0 && w.length - n.length <= 3;
    const dist = Math.min(lev(pw, pn), lev(w, n), caseForm ? lev(pw.slice(0, pn.length), pn) : Infinity);
    const limit = pn.length >= 8 ? 2 : pn.length >= 6 ? 1 : 0;
    if (dist <= limit && dist < bestDist) {
      best = drug;
      bestDist = dist;
    }
  }
  return best;
}

export interface DrugSuggestion {
  /** Слово или два соседних слова из текста, как они написаны. */
  phrase: string;
  drug: string;
  /** Формы и дозировки из формуляра, если препарат там есть. */
  hint?: string;
}

const entryOf = (name: string, f: FormularyEntry[] = FORMULARY) => f.find((e) => e.name === name || e.tradeNames.includes(name));

/** Все подсказки для строки: по одному слову и по паре соседних слов, если название распалось на два. */
export function findDrugSuggestions(text: string, lexicon: string[] = DRUG_LEXICON, formulary: FormularyEntry[] = FORMULARY): DrugSuggestion[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: DrugSuggestion[] = [];
  const known = (w: string) => lexicon.some((d) => isCorrectForm(norm(w), norm(d)));
  for (let i = 0; i < words.length; i++) {
    const single = suggestDrug(words[i], lexicon);
    if (single) {
      out.push({ phrase: words[i], drug: single, hint: hintOf(single, formulary) });
      continue;
    }
    // пара соседних слов: «амладит пин», «а спирин». Только если ни одно из двух само не препарат и не обычное длинное слово.
    const next = words[i + 1];
    if (!next || known(words[i]) || known(next) || norm(words[i]).length > 7 || norm(next).length > 7) continue;
    const joined = norm(words[i]) + norm(next);
    const pair = lexicon.find((d) => isCorrectForm(joined, norm(d))) ?? suggestDrug(joined, lexicon);
    if (pair) {
      out.push({ phrase: `${words[i]} ${next}`, drug: pair, hint: hintOf(pair, formulary) });
      i++;
    }
  }
  return out;
}

function hintOf(name: string, f: FormularyEntry[]): string | undefined {
  const e = entryOf(name, f);
  return e ? describe(e) || undefined : undefined;
}

export interface DoseWarning {
  drug: string; // название из формуляра
  said: string; // «28 мг»
  usual: string; // «10, 20, 40 мг»
}

const UNIT_WORD: [RegExp, string][] = [
  [/^(мг|миллиграмм\p{L}*)$/u, "мг"],
  [/^(мкг|микрограмм\p{L}*)$/u, "мкг"],
  [/^(мл|миллилитр\p{L}*)$/u, "мл"],
  [/^(г|грамм\p{L}*)$/u, "г"],
];

/**
 * Названа доза, которой нет среди дозировок препарата в формуляре: «омепразол по 28 мг» (бывают 10, 20, 40 мг).
 * Это подсказка «проверьте», а не запрет: врач может назначить половину таблетки или две.
 */
export function doseWarnings(text: string, formulary: FormularyEntry[] = FORMULARY): DoseWarning[] {
  const tokens = text.toLowerCase().replace(/ё/g, "е").split(/\s+/).filter(Boolean);
  const out: DoseWarning[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const w = norm(tokens[i]);
    if (w.length < 4) continue;
    // название написано верно — или распознано с ошибкой, но похоже на препарат («Альмепрозол» → омепразол)
    const guess = suggestDrug(tokens[i]);
    const entry = formulary.find((e) => [e.name, ...e.tradeNames].some((n) => n.length >= 4 && (isCorrectForm(w, norm(n)) || n === guess)));
    if (!entry || !entry.doses.length) continue;
    // ищем «число единица» в следующих 4 словах
    for (let j = i + 1; j < Math.min(tokens.length, i + 6); j++) {
      const num = /^(\d+(?:[.,]\d+)?)[.,;:]?$/.exec(tokens[j]);
      if (!num) continue;
      const unitOf = (t: string | undefined) => UNIT_WORD.find(([re]) => re.test((t ?? "").replace(/[^\p{L}]/gu, "")))?.[1];
      // два числа подряд перед единицей («80 50 мг») — скорее всего, распознавание разбило одно число (850): всегда проверить
      const second = /^(\d+)$/.exec(tokens[j + 1] ?? "");
      if (second && unitOf(tokens[j + 2])) {
        const u = unitOf(tokens[j + 2])!;
        const same = entry.doses.filter((d) => d.unit === u);
        out.push({ drug: entry.name, said: `${num[1]} ${second[1]} ${u}`, usual: same.length ? `${same.map((d) => String(d.value).replace(".", ",")).join(", ")} ${u}` : "—" });
        break;
      }
      const unit = unitOf(tokens[j + 1]);
      if (!unit) break;
      const value = Number(num[1].replace(",", "."));
      const same = entry.doses.filter((d) => d.unit === unit);
      if (same.length && !same.some((d) => Math.abs(d.value - value) < 1e-9)) {
        out.push({ drug: entry.name, said: `${num[1].replace(/[.,;:]$/, "")} ${unit}`, usual: `${same.map((d) => String(d.value).replace(".", ",")).join(", ")} ${unit}` });
      }
      break;
    }
  }
  return out;
}

/** Заменяет слово (или два слова) на препарат, сохраняя заглавную букву и знаки препинания вокруг. */
export function applySuggestion(text: string, word: string, drug: string): string {
  const core = word.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!core) return text;
  const replacement = core[0] === core[0].toUpperCase() && core[0] !== core[0].toLowerCase() ? drug[0].toUpperCase() + drug.slice(1) : drug;
  return text.replace(core, replacement);
}
