// Шаг 2.6: вымышленные разговоры «врач — пациент» для проверки, умеет ли распознавание само различать говорящих.
// Голоса — встроенные в Windows (Pavel и Irina, офлайн), так что звук создаётся без сети и без живых людей.
//   npm run asr:dialogues -- <папка>        → <папка>/<имя>.wav (16 кГц моно) и <имя>.json (кто и когда говорит)
// Синтетические голоса сильно отличаются друг от друга, поэтому результат на них — верхняя граница, а не оценка
// для реального приёма. Реальную оценку дают записи двух людей (шаг 2.2).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SAMPLE_RATE, pcmToWav } from "../server/asr/engine";
import { transcript as demo } from "../src/data/script";

type Role = "Врач" | "Пациент";
interface Dialogue { name: string; doctorVoice: "Pavel" | "Irina"; lines: [Role, string][] }

const patientVoice = (d: Dialogue) => (d.doctorVoice === "Pavel" ? "Irina" : "Pavel");

export const DIALOGUES: Dialogue[] = [
  // демо-приём из приложения: врач — мужской голос, пациентка — женский
  { name: "osmotr", doctorVoice: "Pavel", lines: demo.map((l) => [l.speaker, l.text]) },
  // повторный приём: врач — женский голос, много коротких ответов («Да.», «Нет.»)
  {
    name: "povtorny",
    doctorVoice: "Irina",
    lines: [
      ["Врач", "Здравствуйте, присаживайтесь. Как давление за эту неделю?"],
      ["Пациент", "Утром сто пятьдесят на девяносто пять, вечером получше."],
      ["Врач", "Амлодипин принимаете каждый день?"],
      ["Пациент", "Да."],
      ["Врач", "По 5 миллиграммов утром?"],
      ["Пациент", "Да, утром."],
      ["Врач", "Голова кружится, отёки на ногах есть?"],
      ["Пациент", "Нет."],
      ["Врач", "Метформин по 850 миллиграммов два раза в день продолжаете?"],
      ["Пациент", "Иногда вечером забываю."],
      ["Врач", "Сахар натощак какой был?"],
      ["Пациент", "Семь и две."],
      ["Врач", "Увеличим амлодипин до 10 миллиграммов утром. Метформин без изменений."],
      ["Пациент", "Хорошо. А аспирин мне можно?"],
      ["Врач", "Пока нет. Придёте через две недели с дневником давления."],
      ["Пациент", "Спасибо, доктор."],
    ],
  },
  // пациент заговорил первым: проверка правила «первый голос — врач»
  {
    name: "patient-first",
    doctorVoice: "Pavel",
    lines: [
      ["Пациент", "Доктор, можно? У ребёнка с ночи температура тридцать девять."],
      ["Врач", "Проходите. Сколько лет ребёнку и сколько он весит?"],
      ["Пациент", "Четыре года, шестнадцать килограммов."],
      ["Врач", "Что давали от температуры?"],
      ["Пациент", "Парацетамол сироп, пять миллилитров."],
      ["Врач", "Аллергия на лекарства была?"],
      ["Пациент", "На амоксициллин была сыпь."],
      ["Врач", "Понятно. Ибупрофен сироп по 7 миллилитров при температуре выше 38,5, не чаще трёх раз в день."],
      ["Пациент", "А антибиотик не нужен?"],
      ["Врач", "Сейчас нет. Если температура будет держаться больше трёх дней, приходите снова."],
    ],
  },
];

// ---- WAV любого формата (PCM 16 бит) → 16 кГц моно ----
function readAnyWav(buf: Buffer): Int16Array {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("не WAV");
  let pos = 12, rate = 0, channels = 0, bits = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4), size = buf.readUInt32LE(pos + 4), body = pos + 8;
    if (id === "fmt ") { channels = buf.readUInt16LE(body + 2); rate = buf.readUInt32LE(body + 4); bits = buf.readUInt16LE(body + 14); }
    if (id === "data") {
      if (bits !== 16 || !rate || !channels) throw new Error(`неподдерживаемый WAV: ${bits} бит, ${rate} Гц, ${channels} кан.`);
      const frames = Math.floor(Math.min(size, buf.length - body) / 2 / channels);
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += buf.readInt16LE(body + (i * channels + c) * 2);
        mono[i] = s / channels;
      }
      return resample(mono, rate);
    }
    pos = body + size + (size % 2);
  }
  throw new Error("в WAV нет данных");
}

function resample(x: Float32Array, rate: number): Int16Array {
  if (rate === SAMPLE_RATE) return Int16Array.from(x, (v) => Math.round(v));
  // сглаживание перед понижением частоты (скользящее среднее), затем линейная интерполяция
  const k = Math.max(1, Math.round(rate / SAMPLE_RATE));
  const smooth = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) { let s = 0, n = 0; for (let j = i - k + 1; j <= i; j++) if (j >= 0) { s += x[j]; n++; } smooth[i] = s / n; }
  const out = new Int16Array(Math.floor((x.length * SAMPLE_RATE) / rate));
  for (let i = 0; i < out.length; i++) {
    const t = (i * rate) / SAMPLE_RATE, a = Math.floor(t), f = t - a;
    const v = smooth[a] * (1 - f) + (smooth[Math.min(a + 1, smooth.length - 1)] ?? 0) * f;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  return out;
}

/** Обрезает тишину по краям реплики (синтезатор добавляет паузы). */
function trim(pcm: Int16Array): Int16Array {
  const loud = (v: number) => Math.abs(v) > 300;
  let a = 0, b = pcm.length - 1;
  while (a < b && !loud(pcm[a])) a++;
  while (b > a && !loud(pcm[b])) b--;
  return pcm.subarray(Math.max(0, a - 800), Math.min(pcm.length, b + 800));
}

// Простой генератор псевдослучайных чисел, чтобы паузы и шум были одинаковыми при каждом запуске.
let seed = 26;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const dir = process.argv[2];
  if (!dir) { console.error("Использование: npm run asr:dialogues -- <папка>"); process.exit(1); }
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "_lines");
  mkdirSync(tmp, { recursive: true });
  const jobs = DIALOGUES.flatMap((d) => d.lines.map(([role, text], i) => ({ voice: role === "Врач" ? d.doctorVoice : patientVoice(d), text, out: resolve(tmp, `${d.name}-${String(i).padStart(3, "0")}.wav`) })));
  writeFileSync(join(tmp, "jobs.json"), JSON.stringify(jobs), "utf-8");
  // Semgrep child-process: запускается фиксированный скрипт из папки проекта (scripts/tts-lines.ps1) без оболочки; путь к заданиям — наш.
  console.log(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve(import.meta.dirname, "tts-lines.ps1"), "-Jobs", resolve(tmp, "jobs.json")], { encoding: "utf-8" }).trim()); // nosemgrep

  for (const d of DIALOGUES) {
    const parts: Int16Array[] = [];
    const segments: { speaker: Role; text: string; start: number; end: number }[] = [];
    let at = Math.round(0.5 * SAMPLE_RATE);
    parts.push(new Int16Array(at));
    d.lines.forEach(([role, text], i) => {
      const pcm = trim(readAnyWav(readFileSync(join(tmp, `${d.name}-${String(i).padStart(3, "0")}.wav`))));
      segments.push({ speaker: role, text, start: at / SAMPLE_RATE, end: (at + pcm.length) / SAMPLE_RATE });
      parts.push(pcm);
      at += pcm.length;
      const gap = Math.round((0.15 + rnd() * 0.6) * SAMPLE_RATE); // от быстрых ответов до обычной паузы
      parts.push(new Int16Array(gap));
      at += gap;
    });
    const all = new Int16Array(at);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    for (let i = 0; i < all.length; i++) all[i] = Math.max(-32768, Math.min(32767, all[i] + Math.round((rnd() - 0.5) * 240))); // тихий шум комнаты
    writeFileSync(join(dir, `${d.name}.wav`), pcmToWav(all));
    writeFileSync(join(dir, `${d.name}.json`), JSON.stringify({ name: d.name, doctorVoice: d.doctorVoice, seconds: all.length / SAMPLE_RATE, segments }, null, 2), "utf-8");
    console.log(`${d.name}: ${d.lines.length} реплик, ${(all.length / SAMPLE_RATE).toFixed(1)} с`);
  }
  rmSync(tmp, { recursive: true, force: true });
}
