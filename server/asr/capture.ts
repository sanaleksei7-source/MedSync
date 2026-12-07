// Только для проверок на вымышленных данных: сохранить звук фраз живой записи в локальную папку, чтобы потом
// прогнать ту же запись через разные настройки распознавания (docs/ASR_DESIGN.md, раздел 14).
// В обычной работе звук НЕ сохраняется. Включается только ASR_CAPTURE_DIR, и сервер отказывается запускаться,
// если папка внутри OneDrive (синхронизируется в облако), внутри папки проекта, или сервер открыт в интернет.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pcmToWav } from "./engine";

export interface CaptureMeta {
  /** Роль на переключателе страницы в момент отправки. */
  selected: string;
  /** Что вернул сервер: реплики с ролью и номером голоса, или почему фраза отброшена. */
  lines?: { speaker: string; voice?: number; text: string }[];
  dropped?: string;
  status: number;
}

export interface CaptureSink {
  readonly dir: string;
  save(visitId: string, pcm: Int16Array, meta: CaptureMeta, at: string): void;
}

export class FileCapture implements CaptureSink {
  private counts = new Map<string, number>();
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  save(visitId: string, pcm: Int16Array, meta: CaptureMeta, at: string) {
    if (!/^[0-9a-f]{32}$/.test(visitId)) return; // имя файла — только номер приёма
    const n = (this.counts.get(visitId) ?? 0) + 1;
    this.counts.set(visitId, n);
    const file = `${visitId}-${String(n).padStart(3, "0")}.wav`;
    // Semgrep path-traversal: visitId проверен выше (ровно 32 шестнадцатеричных знака), dir задаёт администратор при запуске.
    writeFileSync(join(this.dir, file), pcmToWav(pcm)); // nosemgrep
    appendFileSync(join(this.dir, `${visitId}.jsonl`), JSON.stringify({ n, file, at, seconds: pcm.length / 16000, ...meta }) + "\n", "utf-8"); // nosemgrep
  }
}

/** ASR_CAPTURE_DIR → папка для проверочных записей, или null. Небезопасная настройка — ошибка при запуске. */
export function captureFromEnv(env: NodeJS.ProcessEnv, projectDir = process.cwd()): CaptureSink | null {
  const raw = env.ASR_CAPTURE_DIR?.trim();
  if (!raw) return null;
  if (env.PUBLIC_ORIGIN) throw new Error("ASR_CAPTURE_DIR нельзя включать на сервере, открытом в интернет (PUBLIC_ORIGIN): это только для проверок на вымышленных данных");
  if (!isAbsolute(raw)) throw new Error("ASR_CAPTURE_DIR должен быть полным путём, например C:/Users/<имя>/medsync-asr/captures");
  const dir = resolve(raw);
  if (/onedrive|dropbox|google drive|icloud/i.test(dir)) throw new Error("ASR_CAPTURE_DIR не должен быть в папке, которая синхронизируется в облако (OneDrive и т. п.)");
  const rel = relative(resolve(projectDir), dir);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error("ASR_CAPTURE_DIR не должен быть внутри папки проекта (записи могли бы попасть в git)");
  return new FileCapture(dir);
}
