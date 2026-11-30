// Формуляр, подсказки по препаратам и дозам, группы для проверки аллергии (шаг 2.4).
import { FORMULARY, describe, parseDose, parseFormulary } from "./formulary";
import { DRUG_LEXICON } from "./drugs";
import { allergyStems, findConflicts, stemOf } from "./allergy";
import { doseWarnings, findDrugSuggestions, phonetic, suggestDrug } from "../audio/suggest";
import type { Line } from "./script";

let bad = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "ok " : "BAD", name);
  if (!ok) bad++;
};

// ---- разбор таблицы ----
check("the demo formulary loads without problems", FORMULARY.length >= 30 && parseFormulary((await import("./formulary-data")).FORMULARY_CSV).problems.length === 0);
check("lexicon has names and trade names", DRUG_LEXICON.includes("амоксициллин") && DRUG_LEXICON.includes("флемоксин солютаб") && DRUG_LEXICON.includes("омез"));
const sample = parseFormulary(`name,inn,trade_names,forms,usual_doses,allergy_group,notes
Амоксициллин,amoxicillin,Флемоксин;"Оспамокс, порошок",таблетки;суспензия,250 мг;500 мг,Пенициллины,"примечание, с запятой"
фурацилин,nitrofural,,раствор,1:5000,,
,x,,,,,
амоксициллин,dup,,,,,
парацетамол,paracetamol,,таблетки,пятьсот мг,,
paracetamol,latin,,,,,
`);
check("quoted fields with commas are read", sample.entries[0].tradeNames.includes("оспамокс, порошок") && sample.entries[0].notes === "примечание, с запятой");
check("names and groups are lower-cased", sample.entries[0].name === "амоксициллин" && sample.entries[0].allergyGroup === "пенициллины");
check("doses are parsed with units; ratios like 1:5000 are allowed", sample.entries[0].doses.length === 2 && sample.entries[0].doses[1].value === 500 && sample.entries[0].doses[1].unit === "мг" && sample.entries[1].doses.length === 0);
check("every problem names its line", sample.problems.some((p) => p.startsWith("строка 4: пустое")) && sample.problems.some((p) => p.startsWith("строка 5:") && p.includes("уже есть")) && sample.problems.some((p) => p.startsWith("строка 6:") && p.includes("пятьсот мг")) && sample.problems.some((p) => p.startsWith("строка 7:") && p.includes("по-русски")));
check("a table without a name column is rejected", parseFormulary("drug,dose\nx,1").problems[0].includes("нет столбца name"));
check("dose parsing: decimals, mcg, IU", parseDose("2,5 мг")?.value === 2.5 && parseDose("100 мкг")?.unit === "мкг" && parseDose("500000 МЕ")?.unit === "МЕ" && parseDose("много") === null);
check("short description for the doctor", describe(FORMULARY.find((e) => e.name === "омепразол")!) === "капсулы; 10, 20, 40 мг");

// ---- подсказки: ошибки, которые модели действительно сделали на записях владельца ----
const heard: [string, string][] = [
  ["Амепрозол", "омепразол"], // whisper small и large
  ["Альмепрозол", "омепразол"], // Deepgram nova-3
  ["медфармин", "метформин"], // whisper small
  ["азитромисы", "азитромицин"], // whisper small
  ["озитромицин", "азитромицин"], // Deepgram nova-3-medical
  ["фуроцелина", "фурацилин"], // whisper small
  ["фурацелина", "фурацилин"], // whisper large
  ["Ибупруфен", "ибупрофен"], // whisper large
  ["ибупрофин", "ибупрофен"], // Deepgram nova-3
  ["амладидпин", "амлодипин"], // whisper large
  ["омолодипин", "амлодипин"], // Deepgram nova-3-medical
  ["Амоксицилин", "амоксициллин"],
  ["пеницелин,", "пенициллин"],
];
for (const [h, want] of heard) check(`«${h}» → ${want}`, suggestDrug(h) === want);
check("split name «амладит пин» → амлодипин", findDrugSuggestions("и амладит пин по 5 мг утром")[0]?.drug === "амлодипин" && findDrugSuggestions("и амладит пин по 5 мг утром")[0]?.phrase === "амладит пин");
check("split name «а спирин» → аспирин", findDrugSuggestions("а спирин детям нельзя")[0]?.drug === "аспирин");
check("split name «пенец илин» → пенициллин", findDrugSuggestions("аллергия на пенец илин")[0]?.drug === "пенициллин");
check("a suggestion carries forms and doses from the formulary", findDrugSuggestions("Альмепрозол по 20 мг")[0]?.hint === "капсулы; 10, 20, 40 мг");

// не трогаем правильное
check("correct names and case forms get no suggestion", ["амоксициллин", "Фурацилин", "фурацилина", "аспирином", "Омепразол", "метформина", "Сумамед"].every((w) => suggestDrug(w) === null));
check("correct text gets no suggestions at all", findDrugSuggestions("Назначаю азитромицин по 500 миллиграммов один раз в день, 3 дня. Парацетамол при температуре выше 38.").length === 0);
const common = ["температура", "аллергия", "пациентки", "гиперемирован", "миллиграммов", "полоскание", "обильное", "давление", "горло", "пульс", "пальпируются", "миндалины", "тонзиллит", "сатурация", "назначаю", "лимфоузлы", "мокроты", "одышки", "больничный", "направляю", "сиропа", "килограмма", "миллилитров", "процентов", "ребенка", "результаты", "понедельник", "беспокоит", "держится", "оформляю", "повторный", "вызывайте", "принесите", "пациентка", "принимает", "аспирация", "аспирантура"];
check("everyday and medical words are not taken for drugs", common.every((w) => suggestDrug(w) === null));
check("…and pairs of ordinary words are not glued into drugs", findDrugSuggestions("сыпь появлялась в детстве на другие препараты аллергии нет курите нет не курю").length === 0);
check("phonetic form: о/а, е/и, voicing and double letters", phonetic("Амоксициллин") === phonetic("амаксисилин") && phonetic("метформин") === phonetic("медфармин"));

// ---- доза не из формуляра ----
check("«омепразол по 28 мг» is flagged (10, 20, 40 мг)", JSON.stringify(doseWarnings("Омепразол по 28 миллиграммов утром.")) === JSON.stringify([{ drug: "омепразол", said: "28 мг", usual: "10, 20, 40 мг" }]));
check("«метформин 80 50 мг» (850 split in two) is flagged", doseWarnings("принимает метформин по 80 50 миллиграммов")[0]?.said === "80 50 мг" && doseWarnings("принимает метформин по 80-50 миллиграммов").length + doseWarnings("метформин по 80 50 миллиграммов").length >= 1);
check("a misheard name still gets the dose check («Альмепрозол по 28 мг»)", doseWarnings("Альмепрозол по 28 миллиграммов")[0]?.drug === "омепразол");
check("usual doses are not flagged", doseWarnings("Омепразол по 20 мг утром, метформин по 850 миллиграммов, амлодипин по 5 мг").length === 0);
check("trade names count too («Омез 30 мг»)", doseWarnings("Омез 30 мг")[0]?.drug === "омепразол");
check("syrup in ml is not compared with tablet strengths in mg", doseWarnings("ибупрофен по 10 миллилитров сиропа").length === 0);
check("a number without a unit is not a dose", doseWarnings("амлодипин 2 раза в день").length === 0);
check("a decimal dose matches («2,5 мг» эналаприла)", doseWarnings("эналаприл 2,5 мг").length === 0 && doseWarnings("эналаприл 7,5 мг").length === 1);

// ---- аллергия по группам формуляра ----
const L = (id: number, text: string, speaker: Line["speaker"] = "Врач"): Line => ({ id, speaker, text });
check("stems are at least 6 letters", stemOf("аспирин") === "аспири" && stemOf("амоксициллин") === "амоксицил" && stemOf("Флемоксин Солютаб") === "флемок");
const pen = findConflicts(["пенициллин"], [L(1, "Назначаю амоксициллин по 500 мг"), L(2, "Флемоксин Солютаб 1000 мг"), L(3, "Аугментин 625 мг"), L(4, "оксациллин внутримышечно"), L(5, "азитромицин 500 мг")]);
check("penicillin allergy: amoxicillin, Flemoxin, Augmentin, oxacillin conflict; azithromycin does not", pen.map((c) => c.lineId).join() === "1,2,3,4" && pen.every((c) => c.allergen === "пенициллин"));
check("allergy written as the group («пенициллины») works the same", findConflicts(["пенициллины"], [L(1, "амоксиклав 625 мг")]).length === 1);
check("allergy to a trade name covers its group («Аугментин» → amoxicillin)", findConflicts(["аугментин"], [L(1, "амоксициллин 500")]).length === 1);
check("aspirin allergy: aspirin and Cardiomagnyl conflict, ibuprofen does not (different group)", findConflicts(["аспирин"], [L(1, "аспирин детям нельзя"), L(2, "кардиомагнил 75 мг"), L(3, "ибупрофен 400 мг")]).map((c) => c.lineId).join() === "1,2");
check("«аспирация» is not aspirin", findConflicts(["аспирин"], [L(1, "риск аспирации")]).length === 0);
check("the patient's words are not checked, only the doctor's", findConflicts(["пенициллин"], [L(1, "у меня аллергия на пенициллин", "Пациент")]).length === 0);
check("an allergy not in the formulary is still checked by its own name", findConflicts(["новокаин"], [L(1, "новокаиновая блокада")]).length === 1);
check("one warning per line and allergy", findConflicts(["пенициллин"], [L(1, "амоксициллин или ампициллин")]).length === 1);
check("allergy stems for penicillin include trade names", allergyStems("пенициллин").includes("флемок") && allergyStems("пенициллин").includes("аугмен"));

if (bad) process.exit(1);
