// Ключевые слова для Deepgram (keyterm prompting, Nova-3): слова, которые распознавание должно предпочитать.
// Список: названия препаратов из формуляра и врачебные слова приёма. Deepgram принимает до ~500 токенов
// (около 100 слов), поэтому список короткий. Включается DEEPGRAM_KEYTERMS=1 (docs/ASR_DESIGN.md, раздел 13).
// Слова — не данные пациентов: только названия и термины.
import { FORMULARY, type FormularyEntry } from "../../src/data/formulary";

/** Врачебные слова и сочетания, которые распознавание путает или которые часто звучат на приёме. */
export const CLINICAL_TERMS = [
  "зев", "гиперемирован", "миндалины", "лимфоузлы", "пальпируются", "тонзиллит", "фарингит", "ларингит", "бронхит",
  "ОРВИ", "сатурация", "мокрота", "одышка", "хрипы", "аускультация", "больничный лист", "направление",
  "общий анализ крови", "болит горло", "температура", "давление", "аллергия", "натощак", "миллиграммов", "миллилитров",
];

export const MAX_KEYTERMS = 100;

/** Названия препаратов формуляра (основные), затем врачебные слова; без повторов, не больше MAX_KEYTERMS. */
export function defaultKeyterms(formulary: FormularyEntry[] = FORMULARY): string[] {
  const out: string[] = [];
  for (const t of [...formulary.map((e) => e.name), ...CLINICAL_TERMS]) {
    const k = t.trim();
    if (k && !out.some((x) => x.toLowerCase() === k.toLowerCase())) out.push(k);
    if (out.length >= MAX_KEYTERMS) break;
  }
  return out;
}
