// Распознавание речи на оборудовании клиники. Аудио уходит только в локальный сервис
// (например whisper.cpp server) и нигде не сохраняется: ни на диск, ни в журнал.

export const SAMPLE_RATE = 16_000;
export const MIN_SECONDS = 0.3;
export const MAX_SECONDS = 30;
/** Среднеквадратичная громкость ниже порога считается тишиной (шкала Int16). */
export const SILENCE_RMS = 150;

/** Слово и уверенность модели в нём (0…1). Низкая уверенность — повод для врача посмотреть слово. */
export interface AsrWord {
  w: string;
  p: number;
}

export interface AsrResult {
  text: string;
  words?: AsrWord[];
}

/** Куда уходит звук: local — на компьютер клиники; cloud — во внешний облачный сервис; test — никуда (заглушка). */
export type AsrKind = "local" | "cloud" | "test";

export interface AsrEngine {
  readonly name: string;
  /** Без значения считается local. От этого зависит предупреждение на странице записи. */
  readonly kind?: AsrKind;
  /** PCM 16 кГц, моно, Int16. Возвращает текст сегмента и, если сервис умеет, уверенность по словам. */
  transcribe(pcm: Int16Array): Promise<AsrResult>;
}

export function rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length);
}

/** WAV собирается в памяти; временных файлов нет. */
export function pcmToWav(pcm: Int16Array, sampleRate = SAMPLE_RATE): Buffer {
  const dataLen = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // моно
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataLen, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, dataLen).copy(buf, 44);
  return buf;
}

/** Читает 16-bit PCM моно 16 кГц WAV. Другие форматы отклоняются (конвертируйте ffmpeg-ом заранее). */
export function wavToPcm(wav: Buffer): Int16Array {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("Не WAV-файл");
  let pos = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (pos + 8 <= wav.length) {
    const id = wav.toString("ascii", pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    if (id === "fmt ") {
      fmt = { format: wav.readUInt16LE(pos + 8), channels: wav.readUInt16LE(pos + 10), rate: wav.readUInt32LE(pos + 12), bits: wav.readUInt16LE(pos + 22) };
    } else if (id === "data") {
      if (!fmt) throw new Error("Нет блока fmt");
      if (fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || fmt.rate !== SAMPLE_RATE)
        throw new Error("Нужен WAV: PCM 16 бит, моно, 16000 Гц (ffmpeg -i in.mp3 -ac 1 -ar 16000 out.wav)");
      const end = Math.min(pos + 8 + size, wav.length);
      const bytes = wav.subarray(pos + 8, end - ((end - pos - 8) % 2));
      return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    }
    pos += 8 + size + (size % 2);
  }
  throw new Error("Нет блока data");
}

// ---- Политика адреса сервиса: аудио не должно случайно уйти за пределы клиники ----
const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export function assertAllowedAsrUrl(raw: string, allowRemote = false): URL {
  const u = new URL(raw);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const lan = PRIVATE_V4.test(host);
  if (loopback) return u; // та же машина: http допустим
  if (lan) {
    if (u.protocol !== "https:") throw new Error("ASR_URL в локальной сети должен быть https: аудио нельзя передавать открытым текстом");
    return u;
  }
  if (!allowRemote) throw new Error("ASR_URL указывает не на локальный адрес. Аудио пациентов нельзя отправлять вне клиники (ASR_ALLOW_REMOTE=1 снимает запрет, но только вместе с https и юридическим разрешением)");
  if (u.protocol !== "https:") throw new Error("Удалённый ASR_URL должен быть https");
  return u;
}

/** Типичные «галлюцинации» Whisper на тишине и шуме. Такой текст отбрасывается, а не попадает в протокол. */
const HALLUCINATIONS = [
  "продолжение следует",
  "субтитры",
  "спасибо за просмотр",
  "подписывайтесь на канал",
  "редактор субтитров",
  "до новых встреч",
];
const norm = (s: string) =>
  s.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export function isHallucination(text: string): boolean {
  const n = norm(text);
  return n.length > 0 && HALLUCINATIONS.some((h) => n.includes(h));
}

/** Описания звуков вместо речи: «[звук растрейки]», «(смех)», «[Музыка]». Это не слова врача или пациента. */
export function isNonSpeechAnnotation(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && /^(?:\s*[\[(][^\])]*[\])]\s*)+$/u.test(t);
}

/** Склеивает подслова модели в слова. Уверенность слова — минимальная из его частей; знаки препинания её не меняют. */
export function mergeTokens(tokens: { word: string; probability: number }[]): AsrWord[] {
  const out: AsrWord[] = [];
  let prefix = ""; // открывающие знаки («, «-», «[») прикрепляются к следующему слову
  for (const tk of tokens) {
    const piece = tk.word;
    if (!piece.trim() || /^\[_[A-Za-z]+(?:_\d*)?\]$/.test(piece.trim())) continue; // служебные метки
    const leadingSpace = /^\s/.test(piece);
    if (/^[\p{P}\s]+$/u.test(piece)) {
      if (leadingSpace || out.length === 0) prefix += piece.trim();
      else out[out.length - 1].w += piece.trim(); // знак после слова; уверенность не меняет
      continue;
    }
    if (leadingSpace || out.length === 0 || prefix !== "") {
      out.push({ w: prefix + piece.trim(), p: tk.probability });
      prefix = "";
    } else {
      const last = out[out.length - 1];
      last.w += piece.trim();
      last.p = Math.min(last.p, tk.probability);
    }
  }
  return out.map((x) => ({ w: x.w, p: Math.round(x.p * 100) / 100 }));
}

// ---- Движки ----

/** Для проверки цепочки микрофон → сервер без модели. Текст помечен явно. */
export class MockEngine implements AsrEngine {
  readonly name = "mock";
  readonly kind = "test" as const;
  private n = 0;
  async transcribe(pcm: Int16Array): Promise<AsrResult> {
    this.n++;
    // Без скобок: текст в [квадратных] или (круглых) скобках сервер считает описанием звука и отбрасывает (isNonSpeechAnnotation).
    return { text: `Тестовое распознавание ${this.n}: фрагмент ${(pcm.length / SAMPLE_RATE).toFixed(1)} с, модели нет` };
  }
}

/** whisper.cpp `whisper-server`: POST /inference (multipart: file, language, response_format=json) → {"text": "..."}. */
export class HttpWhisperEngine implements AsrEngine {
  readonly name = "whisper.cpp-http";
  private base: URL;
  /** withConfidence: запрашивать уверенность по словам. На слабом процессоре это примерно вдвое медленнее. */
  constructor(url: string, allowRemote = false, private withConfidence = true, private timeoutMs = 120_000) {
    this.base = assertAllowedAsrUrl(url, allowRemote);
  }
  async transcribe(pcm: Int16Array): Promise<AsrResult> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(pcmToWav(pcm))], { type: "audio/wav" }), "segment.wav");
    form.append("language", "ru");
    form.append("temperature", "0.0");
    form.append("response_format", this.withConfidence ? "verbose_json" : "json");
    const r = await fetch(new URL("/inference", this.base), { method: "POST", body: form, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new Error(`ASR service returned ${r.status}`);
    const data = (await r.json()) as { text?: unknown; segments?: { words?: { word?: unknown; probability?: unknown }[] }[] };
    if (typeof data.text !== "string") throw new Error("ASR service returned an unexpected response");
    const tokens = (data.segments ?? [])
      .flatMap((sg) => sg.words ?? [])
      .filter((x): x is { word: string; probability: number } => typeof x.word === "string" && typeof x.probability === "number");
    const result: AsrResult = { text: data.text.trim() };
    if (tokens.length > 0) result.words = mergeTokens(tokens);
    return result;
  }
}

// ---- Deepgram (облако): только по явному согласию, только вымышленные данные ----

/** Адреса, на которые разрешено отправлять звук и ключ. Любой другой адрес отвергается, чтобы ключ и записи не ушли чужому серверу. */
const DEEPGRAM_BASES: Record<string, string> = { us: "https://api.deepgram.com", eu: "https://api.eu.deepgram.com" };

export interface DeepgramOptions {
  /** nova-3 (по умолчанию) или, например, nova-3-medical; язык ru, для medical-multilingual — multi. Названия и сочетания проверять по документации Deepgram. */
  model?: string;
  language?: string;
  /** us или eu: где Deepgram обрабатывает запрос. */
  region?: string;
  timeoutMs?: number;
  /** Для тестов: подставной fetch. */
  fetchFn?: typeof fetch;
}

/**
 * Deepgram: POST /v1/listen с WAV в теле, ключ в заголовке Authorization. Звук уходит на серверы Deepgram, поэтому:
 *  - всегда mip_opt_out=true (запрос не используется для улучшения моделей и не покидает регион);
 *  - запись не сохраняется нами; у Deepgram остаются только метаданные запроса (без звука и текста, по их документации — 90 дней);
 *  - включается только вместе с DEEPGRAM_ACK_CLOUD=1 (см. engineFromEnv).
 */
export class DeepgramEngine implements AsrEngine {
  readonly name = "deepgram";
  readonly kind = "cloud" as const;
  private base: string;
  private model: string;
  private language: string;
  private timeoutMs: number;
  private fetchFn: typeof fetch;
  constructor(private apiKey: string, opts: DeepgramOptions = {}) {
    if (!apiKey.trim()) throw new Error("Не задан DEEPGRAM_API_KEY");
    const region = opts.region ?? "us";
    const base = DEEPGRAM_BASES[region];
    if (!base) throw new Error(`DEEPGRAM_REGION: допустимо ${Object.keys(DEEPGRAM_BASES).join(" или ")}`);
    this.base = base;
    this.model = opts.model ?? "nova-3";
    this.language = opts.language ?? "ru";
    if (!/^[a-z0-9.-]{1,40}$/i.test(this.model) || !/^[a-z-]{1,12}$/i.test(this.language)) throw new Error("Некорректные DEEPGRAM_MODEL или DEEPGRAM_LANGUAGE");
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.fetchFn = opts.fetchFn ?? fetch;
  }
  async transcribe(pcm: Int16Array): Promise<AsrResult> {
    const q = new URLSearchParams({ model: this.model, language: this.language, punctuate: "true", smart_format: "true", mip_opt_out: "true" });
    const r = await this.fetchFn(`${this.base}/v1/listen?${q}`, {
      method: "POST",
      headers: { Authorization: `Token ${this.apiKey}`, "Content-Type": "audio/wav" },
      body: new Uint8Array(pcmToWav(pcm)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) throw new Error(`Deepgram returned ${r.status}`); // тело ответа не логируем: в нём может быть распознанный текст
    const data = (await r.json()) as { results?: { channels?: { alternatives?: { transcript?: unknown; words?: { word?: unknown; punctuated_word?: unknown; confidence?: unknown }[] }[] }[] } };
    const alt = data.results?.channels?.[0]?.alternatives?.[0];
    if (!alt || typeof alt.transcript !== "string") throw new Error("Deepgram returned an unexpected response");
    const result: AsrResult = { text: alt.transcript.trim() };
    const words = (alt.words ?? [])
      .map((x) => ({ w: typeof x.punctuated_word === "string" ? x.punctuated_word : x.word, p: x.confidence }))
      .filter((x): x is AsrWord => typeof x.w === "string" && x.w.length > 0 && typeof x.p === "number")
      .map((x) => ({ w: x.w, p: Math.round(x.p * 100) / 100 }));
    if (words.length > 0) result.words = words;
    return result;
  }
}

export function engineFromEnv(env: NodeJS.ProcessEnv): AsrEngine | null {
  if (env.ASR_ENGINE === "mock") return new MockEngine();
  if (env.ASR_ENGINE === "deepgram") {
    if (env.DEEPGRAM_ACK_CLOUD !== "1")
      throw new Error("ASR_ENGINE=deepgram отправляет звук разговоров на серверы Deepgram. Только вымышленные данные и только после юридического разрешения. Подтвердите, что понимаете это: DEEPGRAM_ACK_CLOUD=1");
    if (env.PUBLIC_ORIGIN && env.DEEPGRAM_ALLOW_PRODUCTION !== "1")
      throw new Error("Deepgram не включается на сервере, открытом в интернет (PUBLIC_ORIGIN), пока нет юридического разрешения. Если оно есть: DEEPGRAM_ALLOW_PRODUCTION=1");
    return new DeepgramEngine(env.DEEPGRAM_API_KEY ?? "", { model: env.DEEPGRAM_MODEL, language: env.DEEPGRAM_LANGUAGE, region: env.DEEPGRAM_REGION });
  }
  if (env.ASR_URL) return new HttpWhisperEngine(env.ASR_URL, env.ASR_ALLOW_REMOTE === "1", env.ASR_CONFIDENCE !== "0");
  return null;
}
