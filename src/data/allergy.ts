import type { Line } from "./script";
import { FORMULARY, type FormularyEntry } from "./formulary";

// Проверка аллергии по формуляру (шаг 2.4): аллергия на препарат распространяется на всю его группу из формуляра
// (аллергия на «пенициллин» — это и амоксициллин, и «Флемоксин», и «Аугментин»). Препарат без группы — только он сам.
// Формуляр пока демонстрационный; группы в нём не проверены фармацевтом. Это не медицинский справочник.

export interface AllergyConflict {
  lineId: number;
  drug: string;
  allergen: string;
}

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();

/** Основа слова для поиска в тексте во всех падежах: «амоксициллин» → «амоксицил». Не короче 6 букв, чтобы не цеплять лишнее. */
export function stemOf(name: string): string {
  const first = norm(name).split(/[\s-]+/)[0].replace(/[^а-яa-z]/g, "");
  return first.slice(0, Math.max(6, first.length - 3));
}

const namesOf = (e: FormularyEntry) => [e.name, ...e.tradeNames];

/** Основы названий, которые считаются опасными при данной аллергии. */
export function allergyStems(allergy: string, formulary: FormularyEntry[] = FORMULARY): string[] {
  const a = norm(allergy);
  if (!a) return [];
  // какие препараты из формуляра названы в аллергии (по основе), и не названа ли сама группа («пенициллины»)
  // короткие названия («Но-шпа», «Омез») — только при полном совпадении, иначе «но…» совпадёт с чем угодно
  const named = (n: string) => (stemOf(n).length >= 6 ? a.startsWith(stemOf(n)) : a === norm(n));
  const hit = formulary.filter((e) => namesOf(e).some(named));
  const groups = new Set([...hit.map((e) => e.allergyGroup).filter(Boolean), ...formulary.map((e) => e.allergyGroup).filter((g) => g && g === a)]);
  const members = formulary.filter((e) => hit.includes(e) || (e.allergyGroup && groups.has(e.allergyGroup)));
  const stems = members.flatMap(namesOf).map(stemOf).filter((s) => s.length >= 6);
  // аллергия на то, чего нет в формуляре, проверяется хотя бы по самому названию
  if (!stems.length && a.length >= 6) stems.push(stemOf(a));
  return [...new Set(stems)];
}

export function findConflicts(allergies: string[], lines: Line[], formulary: FormularyEntry[] = FORMULARY): AllergyConflict[] {
  const out: AllergyConflict[] = [];
  for (const allergy of allergies) {
    const stems = allergyStems(allergy, formulary);
    if (!stems.length) continue;
    for (const l of lines) {
      if (l.speaker !== "Врач") continue;
      const text = norm(l.text);
      for (const stem of stems) {
        const m = text.match(new RegExp(`[а-яa-z-]*${stem}[а-яa-z-]*`));
        if (m) {
          out.push({ lineId: l.id, drug: m[0], allergen: allergy });
          break; // одна строка — одно предупреждение на аллергию
        }
      }
    }
  }
  return out;
}
