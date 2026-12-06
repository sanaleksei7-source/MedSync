// Подбор порога жёлтой подсветки («модель не уверена») по уже сохранённым результатам — без повторной отправки звука.
//   npx tsx scripts/asr-threshold.ts <результат npm run asr:eval -- папка файл.json> [ещё файлы…]
// Слово считается ошибкой, если его нет в эталоне (как в scripts/asr-flag-check.ts): это немного завышает число ошибок
// (например, «мг» вместо «миллиграммов»), поэтому вывод — ориентир, а не точная мера.
import { readFileSync } from "node:fs";
import { normalize } from "../server/asr/metrics";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Использование: npx tsx scripts/asr-threshold.ts <результат asr:eval.json> [...]");
  process.exit(1);
}
const all: { p: number; wrong: boolean }[] = [];
for (const f of files) {
  const data = JSON.parse(readFileSync(f, "utf-8")) as { words?: Record<string, { ref: string; words: { w: string; p: number }[] }> };
  for (const item of Object.values(data.words ?? {})) {
    const bag = new Map<string, number>();
    for (const w of normalize(item.ref).split(" ").filter(Boolean)) bag.set(w, (bag.get(w) ?? 0) + 1);
    for (const w of item.words) {
      const key = normalize(w.w);
      if (!key) continue;
      const have = bag.get(key) ?? 0;
      if (have) bag.set(key, have - 1);
      all.push({ p: w.p, wrong: have === 0 });
    }
  }
}
const wrong = all.filter((x) => x.wrong).length, right = all.length - wrong;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
console.log(`Слов: ${all.length}, не найдено в эталоне: ${wrong}`);
const rows = [0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95].map((t) => {
  const fl = all.filter((x) => x.p < t);
  const caught = fl.filter((x) => x.wrong).length;
  return { threshold: t, flagged: fl.length, errorsCaught: `${pct(caught, wrong)} %`, falseAlarms: `${pct(fl.length - caught, right)} %`, _c: caught / Math.max(1, wrong), _f: (fl.length - caught) / Math.max(1, right) };
});
console.table(rows.map(({ _c, _f, ...r }) => r));
// Ориентир: самый высокий порог, при котором ложных тревог не больше 20 % верных слов (как у прежнего порога на whisper).
const pick = rows.filter((r) => r._f <= 0.2).at(-1);
console.log(pick ? `Порог с ложными тревогами ≤ 20 %: ${pick.threshold} (ловит ${pick.errorsCaught} ошибок)` : "Нет порога с ложными тревогами ≤ 20 %");
