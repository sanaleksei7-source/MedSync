// Шаг 2.6: насколько хорошо Deepgram сам различает врача и пациента (diarize).
//   ASR_ENGINE=deepgram DEEPGRAM_ACK_CLOUD=1 npm run asr:diarize -- <папка из npm run asr:dialogues>
// Звук вымышленных разговоров уходит в Deepgram: только с явного согласия владельца, каждый раз.
// Два способа отправки:
//   whole — весь разговор одним запросом (так можно было бы разметить приём целиком в конце);
//   live  — каждая реплика отдельным запросом, как сейчас отправляет страница записи.
// Для каждого способа два правила «какой голос — врач»: лучшее возможное (по эталону; для оценки сверху)
// и «первый голос — врач» (то, что можно сделать без эталона).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeepgramEngine, SAMPLE_RATE, wavToPcm, type AsrWord } from "../server/asr/engine";
import { DRUG_LEXICON } from "../server/asr/lexicon";

type Role = "Врач" | "Пациент";
interface Segment { speaker: Role; text: string; start: number; end: number }

const dir = process.argv[2];
if (!dir || process.env.ASR_ENGINE !== "deepgram" || process.env.DEEPGRAM_ACK_CLOUD !== "1") {
  console.error("Использование: ASR_ENGINE=deepgram DEEPGRAM_ACK_CLOUD=1 npm run asr:diarize -- <папка>\n(звук уходит в Deepgram: только вымышленные записи и только с согласия владельца)");
  process.exit(1);
}
const engine = new DeepgramEngine(process.env.DEEPGRAM_API_KEY ?? "", { diarize: true, model: process.env.DEEPGRAM_MODEL, language: process.env.DEEPGRAM_LANGUAGE, region: process.env.DEEPGRAM_REGION });
console.log("Движок: deepgram, разделение говорящих (ОБЛАКО: записи отправляются во внешний сервис)");

const hasDrug = (text: string) => { const t = text.toLowerCase(); return DRUG_LEXICON.some((d) => d.length >= 5 && t.includes(d.slice(0, Math.max(5, d.length - 3)))); };

interface Labeled { seg: number; truth: Role; voice: number }

/** Лучшее сопоставление голосов ролям (по большинству слов) и правило «первый голос — врач». */
function score(words: Labeled[], segments: Segment[]) {
  const voices = [...new Set(words.map((w) => w.voice))];
  const best = new Map<number, Role>(voices.map((v) => {
    const mine = words.filter((w) => w.voice === v);
    return [v, mine.filter((w) => w.truth === "Врач").length >= mine.length / 2 ? "Врач" : "Пациент"];
  }));
  const first = words[0]?.voice;
  const rules: Record<"best" | "firstIsDoctor", (v: number) => Role> = { best: (v) => best.get(v)!, firstIsDoctor: (v) => (v === first ? "Врач" : "Пациент") };
  type Result = { words: number; lines: number; wrongLines: { line: number; truth: Role; drug: boolean }[] };
  const out = {} as Record<"best" | "firstIsDoctor", Result>;
  for (const name of ["best", "firstIsDoctor"] as const) {
    const rule = rules[name];
    const okWords = words.filter((w) => rule(w.voice) === w.truth).length;
    const wrongLines: { line: number; truth: Role; drug: boolean }[] = [];
    segments.forEach((s, i) => {
      const mine = words.filter((w) => w.seg === i);
      if (!mine.length) { wrongLines.push({ line: i + 1, truth: s.speaker, drug: hasDrug(s.text) }); return; } // не распознана — роль неизвестна
      const doc = mine.filter((w) => rule(w.voice) === "Врач").length;
      const said: Role = doc >= mine.length / 2 ? "Врач" : "Пациент";
      if (said !== s.speaker) wrongLines.push({ line: i + 1, truth: s.speaker, drug: hasDrug(s.text) });
    });
    out[name] = { words: okWords / Math.max(1, words.length), lines: 1 - wrongLines.length / segments.length, wrongLines };
  }
  return { voices: voices.length, ...out };
}

const segOf = (segments: Segment[], t: number) => {
  let bestI = 0, bestD = Infinity;
  segments.forEach((s, i) => { const d = t < s.start ? s.start - t : t > s.end ? t - s.end : 0; if (d < bestD) { bestD = d; bestI = i; } });
  return bestI;
};

const report: Record<string, unknown> = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json") && !x.startsWith("result"))) {
  const ref = JSON.parse(readFileSync(join(dir, f), "utf-8")) as { name: string; doctorVoice: string; segments: Segment[] };
  const pcm = wavToPcm(readFileSync(join(dir, `${ref.name}.wav`)));

  // whole: один запрос на весь разговор
  const whole = await engine.transcribe(pcm);
  const wWords: Labeled[] = (whole.words ?? []).filter((w): w is Required<AsrWord> => w.s !== undefined && w.t !== undefined)
    .map((w) => { const seg = segOf(ref.segments, w.t); return { seg, truth: ref.segments[seg].speaker, voice: w.s }; });

  // live: каждая реплика отдельно (страница записи режет звук по паузам)
  const lWords: Labeled[] = [];
  const liveVoices: number[][] = [];
  for (const [i, s] of ref.segments.entries()) {
    const part = pcm.subarray(Math.max(0, Math.round((s.start - 0.2) * SAMPLE_RATE)), Math.round((s.end + 0.2) * SAMPLE_RATE));
    const r = await engine.transcribe(part);
    const v = (r.words ?? []).map((w) => w.s ?? -1);
    liveVoices.push([...new Set(v)]);
    for (const x of v) lWords.push({ seg: i, truth: s.speaker, voice: x });
  }

  const res = { whole: score(wWords, ref.segments), live: score(lWords, ref.segments), liveVoicesPerLine: liveVoices.map((v) => v.join("/")).join(" ") };
  report[ref.name] = res;
  const pct = (x: number) => `${Math.round(x * 100)} %`;
  console.log(`\n${ref.name} (${ref.segments.length} реплик, врач — ${ref.doctorVoice})`);
  for (const mode of ["whole", "live"] as const) {
    const m = res[mode];
    console.log(`  ${mode}: голосов ${m.voices}; лучшее сопоставление — слова ${pct(m.best.words)}, реплики ${pct(m.best.lines)}; «первый голос — врач» — слова ${pct(m.firstIsDoctor.words)}, реплики ${pct(m.firstIsDoctor.lines)}`);
    const wrong = m.firstIsDoctor.wrongLines;
    if (wrong.length) console.log(`    ошибки при «первый — врач»: ${wrong.map((w) => `#${w.line} (${w.truth}${w.drug ? ", есть препарат" : ""})`).join(", ")}`);
  }
  console.log(`  live, номера голосов по репликам: ${res.liveVoicesPerLine}`);
}
writeFileSync(join(dir, "result-diarize.json"), JSON.stringify(report, null, 2), "utf-8");
