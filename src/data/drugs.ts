// Список названий препаратов для подсказок и для оценки распознавания. Берётся из формуляра (src/data/formulary.ts):
// основные и торговые названия. Пока формуляр демонстрационный — список тоже демонстрационный.
import { FORMULARY, namesOf } from "./formulary";

export const DRUG_LEXICON: string[] = namesOf(FORMULARY);
