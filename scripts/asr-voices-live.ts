// Шаг 2.6: проверка потока Deepgram «как на странице записи»: один поток на разговор, реплики отправляются по одной.
//   DEEPGRAM_ACK_CLOUD=1 npm run asr:voices -- <папка из npm run asr:dialogues>
// Звук вымышленных разговоров уходит в Deepgram: только с явного согласия владельца, каждый раз.
// Роли — автоматически, как на сервере: кто из голосов врач, решается по словам (server/voices.ts, observe).
// Считается, сколько реплик были показаны с неверной ролью в момент появления и сколько остались неверными в конце.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeepgramEngine, SAMPLE_RATE, wavToPcm } from "../server/asr/engine";
import { newVoiceSession, observe, splitByVoice, type Role } from "../server/voices";

const dir = process.argv[2];
if (!dir || process.env.DEEPGRAM_ACK_CLOUD !== "1") {
  console.error("Использование: DEEPGRAM_ACK_CLOUD=1 npm run asr:voices -- <папка>\n(звук уходит в Deepgram: только вымышленные записи и только с согласия владельца)");
  process.exit(1);
}
const engine = new DeepgramEngine(process.env.DEEPGRAM_API_KEY ?? "", { stream: true, model: process.env.DEEPGRAM_MODEL, language: process.env.DEEPGRAM_LANGUAGE, region: process.env.DEEPGRAM_REGION });
console.log("Движок: deepgram, поток с разделением голосов (ОБЛАКО: записи отправляются во внешний сервис)");

const report: Record<string, unknown> = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json") && !x.startsWith("result"))) {
  const ref = JSON.parse(readFileSync(join(dir, f), "utf-8")) as { name: string; segments: { speaker: Role; text: string; start: number; end: number }[] };
  const pcm = wavToPcm(readFileSync(join(dir, `${ref.name}.wav`)));
  const stream = engine.openStream!();
  const session = newVoiceSession(stream, 0);
  const rows: { line: number; truth: Role; got: Role[]; voices: (number | undefined)[]; text: string }[] = [];
  for (const [i, s] of ref.segments.entries()) {
    const part = pcm.subarray(Math.max(0, Math.round((s.start - 0.2) * SAMPLE_RATE)), Math.round((s.end + 0.2) * SAMPLE_RATE));
    const r = await stream.transcribe(part);
    const runs = r.words?.some((w) => w.s !== undefined) ? splitByVoice(r.words) : [{ words: r.words ?? [] }];
    const got = runs.map((run) => {
      const voice = "voice" in run ? run.voice : undefined;
      observe(session, voice, run.words.map((w) => w.w).join(" "));
      return voice === undefined ? "Врач" : session.roles.get(voice)!;
    });
    rows.push({ line: i + 1, truth: s.speaker, got, voices: runs.map((run) => ("voice" in run ? run.voice : undefined)), text: r.text });
  }
  stream.close();
  const wrong = rows.filter((x) => x.got.some((g) => g !== x.truth)); // как показано в момент появления
  const finalWrong = rows.filter((x) => x.voices.some((v) => (v === undefined ? "Врач" : session.roles.get(v)) !== x.truth) && x.text.trim()); // после автоматической правки
  const split = rows.filter((x) => x.got.length > 1);
  const empty = rows.filter((x) => !x.text.trim());
  report[ref.name] = { voices: session.roles.size, wrong: wrong.map((x) => x.line), finalWrong: finalWrong.map((x) => x.line), split: split.map((x) => x.line), empty: empty.map((x) => x.line), rows };
  console.log(`\n${ref.name}: ${ref.segments.length} реплик, голосов в потоке ${session.roles.size}`);
  console.log(`  номера голосов по репликам: ${rows.map((x) => x.voices.map((v) => v ?? "?").join("+")).join(" ")}`);
  console.log(`  в конце с неверной ролью: ${finalWrong.length}`);
  console.log(`  в момент появления с неверной ролью: ${wrong.length}${wrong.length ? " — " + wrong.map((x) => `#${x.line} ${x.truth}: «${x.text}» → ${x.got.join("+")}`).join("; ") : ""}`);
  if (split.length) console.log(`  разделены на несколько голосов: ${split.map((x) => "#" + x.line).join(", ")}`);
  if (empty.length) console.log(`  не распознаны: ${empty.map((x) => "#" + x.line).join(", ")}`);
}
writeFileSync(join(dir, "result-voices-live.json"), JSON.stringify(report, null, 2), "utf-8");
process.exit(0);
