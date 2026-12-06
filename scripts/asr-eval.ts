// Проверка качества распознавания на размеченных записях.
//   npm run asr:eval -- <папка>      (нужен ASR_URL, см. docs/ASR_DESIGN.md)
// В папке: name.wav + name.txt (эталон) для речи и silence-*.wav (без текста) для проверки «галлюцинаций».
// WAV: PCM 16 бит, моно, 16000 Гц. Только вымышленные записи: реальных пациентов сюда не класть.
import { readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAMPLE_RATE, engineFromEnv, isHallucination, isNonSpeechAnnotation, wavToPcm } from "../server/asr/engine";
import { DRUG_LEXICON } from "../server/asr/lexicon";
import { cer, hallucinationPerMinute, negationDiff, numberRecall, termRecall, wer } from "../server/asr/metrics";

const dir = process.argv[2];
const engine = dir ? engineFromEnv(process.env) : null;
if (!dir || !engine) {
  console.error(
    "Использование: ASR_URL=http://127.0.0.1:8080 npm run asr:eval -- <папка с wav и txt>",
    "\n(или ASR_ENGINE=deepgram с DEEPGRAM_API_KEY и DEEPGRAM_ACK_CLOUD=1: звук записей уйдёт в Deepgram, только вымышленные записи)",
  );
  process.exit(1);
}
console.log(`Движок: ${engine.name}${engine.kind === "cloud" ? " (ОБЛАКО: записи отправляются во внешний сервис)" : ""}`);
const CHUNK = 25 * SAMPLE_RATE;

async function transcribeFile(path: string) {
  const pcm = wavToPcm(readFileSync(path));
  const started = Date.now();
  const parts: { text: string; words?: { w: string; p: number }[] }[] = [];
  for (let i = 0; i < pcm.length; i += CHUNK) parts.push(await engine!.transcribe(pcm.subarray(i, i + CHUNK))); // engine задан: без него скрипт вышел выше
  const seconds = pcm.length / SAMPLE_RATE;
  return { text: parts.map((x) => x.text).join(" "), words: parts.flatMap((x) => x.words ?? []).map(({ w, p }) => ({ w, p })), seconds, rtf: (Date.now() - started) / 1000 / seconds };
}

const files = readdirSync(dir).filter((f) => f.endsWith(".wav")).sort();
const rows: Record<string, number | string>[] = [];
// Слова с уверенностью модели — чтобы потом подобрать порог жёлтой подсветки без повторной отправки звука (scripts/asr-threshold.ts).
const words: Record<string, { ref: string; text: string; words: { w: string; p: number }[] }> = {};
const sum = { wer: 0, cer: 0, termF: 0, termT: 0, numF: 0, numT: 0, neg: 0, secs: 0, rtf: 0, n: 0 };
let silenceWords = 0, silenceSecs = 0, silenceDropped = 0;

for (const f of files) {
  const wav = join(dir, f);
  if (f.startsWith("silence")) {
    const r = await transcribeFile(wav);
    const filtered = isHallucination(r.text) || isNonSpeechAnnotation(r.text);
    const empty = !r.text.trim();
    console.log(`  ${f} (тишина/шум): «${r.text.trim()}»${empty ? "  [пусто: хорошо]" : filtered ? "  [отфильтровано сервером]" : "  [ПРОШЛО К ВРАЧУ]"}`);
    if (filtered) silenceDropped++;
    else silenceWords += r.text.trim() ? r.text.trim().split(/\s+/).length : 0; // считаем только то, что дошло бы до врача
    silenceSecs += r.seconds;
    continue;
  }
  const refPath = wav.replace(/\.wav$/, ".txt");
  if (!existsSync(refPath)) { console.warn(`нет эталона для ${f}, пропущен`); continue; }
  const ref = readFileSync(refPath, "utf-8");
  const r = await transcribeFile(wav);
  console.log(`  ${f}
    эталон: «${ref.trim()}»
    модель: «${r.text.trim()}»`);
  words[f] = { ref, text: r.text, words: r.words };
  const tr = termRecall(ref, r.text, DRUG_LEXICON);
  const nr = numberRecall(ref, r.text);
  const ng = negationDiff(ref, r.text);
  rows.push({ file: f, WER: +wer(ref, r.text).toFixed(3), CER: +cer(ref, r.text).toFixed(3), "drugs": `${tr.found}/${tr.total}`, "numbers": `${nr.found}/${nr.total}`, "neg diff": ng.diff, RTF: +r.rtf.toFixed(2) });
  if (tr.missed.length) console.log(`  ${f}: пропущены препараты: ${tr.missed.join(", ")}`);
  if (nr.missed.length) console.log(`  ${f}: потеряны числа: ${nr.missed.join(", ")}`);
  sum.wer += wer(ref, r.text); sum.cer += cer(ref, r.text);
  sum.termF += tr.found; sum.termT += tr.total; sum.numF += nr.found; sum.numT += nr.total;
  sum.neg += ng.diff; sum.secs += r.seconds; sum.rtf += r.rtf; sum.n++;
}

console.table(rows);
const summary = {
  files: sum.n,
  audioMinutes: +(sum.secs / 60).toFixed(1),
  meanWER: sum.n ? +(sum.wer / sum.n).toFixed(3) : null,
  meanCER: sum.n ? +(sum.cer / sum.n).toFixed(3) : null,
  drugRecall: sum.termT ? +(sum.termF / sum.termT).toFixed(3) : null,
  numberRecall: sum.numT ? +(sum.numF / sum.numT).toFixed(3) : null,
  negationErrors: sum.neg,
  meanRealTimeFactor: sum.n ? +(sum.rtf / sum.n).toFixed(2) : null,
  silenceWordsPerMinute: silenceSecs ? +hallucinationPerMinute("x ".repeat(silenceWords), silenceSecs).toFixed(2) : null,
  silenceFilesFilteredByServer: silenceDropped,
  silenceFilesTotal: files.filter((f) => f.startsWith("silence")).length,
};
console.log(summary);
if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify({ engine: engine.name, keyterms: process.env.DEEPGRAM_KEYTERMS === "1", summary, rows, words }, null, 2));
