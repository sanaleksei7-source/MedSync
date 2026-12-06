import { defaultKeyterms } from "./keyterms";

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
  /** Номер говорящего (0, 1, …) — только если включено разделение говорящих (Deepgram diarize, шаг 2.6). */
  s?: number;
  /** Начало слова, секунды от начала отправленного звука (вместе с s). */
  t?: number;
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
  /** Ниже этой уверенности слово подсвечивается жёлтым. У каждого сервиса своя шкала, поэтому порог свой (раздел 13). */
  readonly uncertainBelow?: number;
  /** PCM 16 кГц, моно, Int16. Возвращает текст сегмента и, если сервис умеет, уверенность по словам. */
  transcribe(pcm: Int16Array): Promise<AsrResult>;
  /**
   * Один непрерывный поток на весь приём (шаг 2.6): номера голосов (слово.s) не меняются от фразы к фразе.
   * Есть только у движков, которые умеют различать говорящих в потоке.
   */
  openStream?(): AsrStream;
}

/** Поток распознавания одного приёма. Фразы отправляются по одной, по очереди. */
export interface AsrStream {
  transcribe(pcm: Int16Array): Promise<AsrResult>;
  close(): void;
  readonly closed: boolean;
}

/** Минимум WebSocket, который нужен потоку (в Node 22+ есть встроенный; в тестах — подставной). */
export interface WsLike {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (e: { data?: unknown }) => void): void;
}
export type WsFactory = (url: string, protocols: string[]) => WsLike;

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
  /** Разделение говорящих (diarize): у каждого слова номер голоса. Номера свои в каждом запросе (шаг 2.6). */
  diarize?: boolean;
  /** Поток на весь приём с разделением говорящих (openStream). Номера голосов общие для всего потока. */
  stream?: boolean;
  /** Для тестов: подставной WebSocket. */
  wsFactory?: WsFactory;
  /** Ключевые слова (keyterm prompting, только Nova-3): препараты и врачебные термины, которые распознавание предпочитает. */
  keyterms?: string[];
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
  // Deepgram почти всегда уверен, даже в ошибках: при 0.7 ловилось 3–6 % ошибок, при 0.95 — 28–38 % при 4–6 % ложных тревог
  // (проверка 2026-12-06, docs/ASR_DESIGN.md раздел 13).
  readonly uncertainBelow = 0.95;
  private base: string;
  private model: string;
  private language: string;
  private timeoutMs: number;
  private diarize: boolean;
  private fetchFn: typeof fetch;
  private wsFactory?: WsFactory;
  private keyterms: string[];
  readonly openStream?: () => AsrStream;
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
    this.diarize = opts.diarize === true;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.wsFactory = opts.wsFactory;
    // Ключевые слова уходят параметрами адреса: проверяем, чтобы туда не попало ничего, кроме слов (и не больше 100).
    this.keyterms = opts.keyterms ?? [];
    if (this.keyterms.length > 100 || this.keyterms.some((k) => !/^[\p{L}\d][\p{L}\d .-]{0,49}$/u.test(k))) throw new Error("Некорректные ключевые слова (DEEPGRAM_KEYTERMS)");
    if (opts.stream) this.openStream = () => this.newStream();
  }
  async transcribe(pcm: Int16Array): Promise<AsrResult> {
    const q = new URLSearchParams({ model: this.model, language: this.language, punctuate: "true", smart_format: "true", mip_opt_out: "true", ...(this.diarize ? { diarize: "true" } : {}) });
    for (const k of this.keyterms) q.append("keyterm", k);
    const r = await this.fetchFn(`${this.base}/v1/listen?${q}`, {
      method: "POST",
      headers: { Authorization: `Token ${this.apiKey}`, "Content-Type": "audio/wav" },
      body: new Uint8Array(pcmToWav(pcm)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) throw new Error(`Deepgram returned ${r.status}`); // тело ответа не логируем: в нём может быть распознанный текст
    const data = (await r.json()) as { results?: { channels?: { alternatives?: { transcript?: unknown; words?: { word?: unknown; punctuated_word?: unknown; confidence?: unknown; speaker?: unknown; start?: unknown }[] }[] }[] } };
    const alt = data.results?.channels?.[0]?.alternatives?.[0];
    if (!alt || typeof alt.transcript !== "string") throw new Error("Deepgram returned an unexpected response");
    const result: AsrResult = { text: alt.transcript.trim() };
    const words = deepgramWords(alt.words, this.diarize);
    if (words.length > 0) result.words = words;
    return result;
  }

  private newStream(): AsrStream {
    const q = new URLSearchParams({
      model: this.model, language: this.language, encoding: "linear16", sample_rate: String(SAMPLE_RATE), channels: "1",
      diarize: "true", punctuate: "true", smart_format: "true", interim_results: "false", mip_opt_out: "true",
    });
    for (const k of this.keyterms) q.append("keyterm", k);
    const factory = this.wsFactory ?? ((url: string, protocols: string[]) => new WebSocket(url, protocols) as unknown as WsLike);
    return new DeepgramStream(`${this.base.replace(/^https:/, "wss:")}/v1/listen?${q}`, this.apiKey, factory, Math.min(this.timeoutMs, 20_000));
  }
}

/** Слова ответа Deepgram (пакетного или потокового) → AsrWord. */
function deepgramWords(raw: unknown, withSpeakers: boolean): AsrWord[] {
  const list = Array.isArray(raw) ? (raw as { word?: unknown; punctuated_word?: unknown; confidence?: unknown; speaker?: unknown; start?: unknown }[]) : [];
  return list
    .map((x) => ({ w: typeof x.punctuated_word === "string" ? x.punctuated_word : x.word, p: x.confidence, s: x.speaker, t: x.start }))
    .filter((x): x is { w: string; p: number; s: unknown; t: unknown } => typeof x.w === "string" && x.w.length > 0 && typeof x.p === "number")
    .map((x): AsrWord => ({
      w: x.w, p: Math.round(x.p * 100) / 100,
      ...(withSpeakers && Number.isInteger(x.s) && typeof x.t === "number" ? { s: x.s as number, t: x.t } : {}),
    }));
}

const PAD_SECONDS = 1;
// Deepgram разбирает присланный звук примерно в темпе реального времени, поэтому ответ на фразу приходит
// частями за время, близкое к её длине. Запасные сроки, если покрытие так и не пришло:
const QUIET_MS = 4_000; // после последнего ответа
const FIRST_ANSWER_MS = 8_000; // до первого ответа
const KEEPALIVE_MS = 5_000; // Deepgram закрывает поток примерно через 10 с без звука и без KeepAlive

/**
 * Поток Deepgram на один приём: wss://…/v1/listen с diarize. Каждая фраза отправляется отдельно, затем Finalize;
 * ответ собирается до сообщения с from_finalize. Ключ — в подпротоколе ("token", ключ), не в адресе.
 * Звук не сохраняется; поток закрывается, когда приём больше не пишется.
 */
export class DeepgramStream implements AsrStream {
  private ws: WsLike;
  private ready: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private pending: { texts: string[]; words: AsrWord[]; from: number; until: number; done: (r: AsrResult) => void; fail: (e: Error) => void; quiet?: ReturnType<typeof setTimeout> } | null = null;
  /** Сколько секунд звука уже отправлено в поток (время в ответах Deepgram отсчитывается от начала потока). */
  private sentSeconds = 0;
  private keepAlive: ReturnType<typeof setInterval>;
  closed = false;
  constructor(url: string, key: string, factory: WsFactory, private timeoutMs: number) {
    this.ws = factory(url, ["token", key]);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("Deepgram stream failed")));
      this.ws.addEventListener("close", () => reject(new Error("Deepgram stream closed")));
    });
    this.ready.catch(() => undefined);
    this.ws.addEventListener("message", (e) => this.onMessage(e.data));
    const end = () => {
      this.closed = true;
      clearInterval(this.keepAlive);
      this.pending?.fail(new Error("Deepgram stream closed"));
      this.pending = null;
    };
    this.ws.addEventListener("close", end);
    this.ws.addEventListener("error", end);
    this.keepAlive = setInterval(() => { if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: "KeepAlive" })); }, KEEPALIVE_MS);
    this.keepAlive.unref?.();
  }
  private onMessage(data: unknown) {
    if (typeof data !== "string" || !this.pending) return;
    let m: { type?: unknown; is_final?: unknown; channel?: { alternatives?: { transcript?: unknown; words?: unknown }[] } };
    try { m = JSON.parse(data); } catch { return; }
    if (m.type !== "Results") return;
    const p = this.pending;
    const alt = m.channel?.alternatives?.[0];
    if (m.is_final === true && alt && typeof alt.transcript === "string") {
      // Слова сопоставляются фразе по времени: запоздавший хвост прежней фразы сюда не попадает.
      const mine = deepgramWords(alt.words, true).filter((w) => w.t === undefined || w.t >= p.from - 0.05);
      p.words.push(...mine);
      if (mine.length) p.texts.push(mine.map((w) => w.w).join(" "));
    }
    // Фраза готова, когда ответы покрыли весь её звук (время в ответах — от начала потока).
    // Признак from_finalize не годится: проверка 2026-11-30 показала, что он приходит посреди фразы.
    const end = (m as { start?: unknown }).start, dur = (m as { duration?: unknown }).duration;
    const covered = m.is_final === true && typeof end === "number" && typeof dur === "number" && end + dur >= p.until - 0.05;
    if (covered) return this.finish();
    this.armQuiet();
  }
  /** Нет новых ответов QUIET_MS — считаем фразу законченной (речь в хвосте фразы уже распознана). */
  private armQuiet(ms = QUIET_MS) {
    const p = this.pending;
    if (!p) return;
    if (p.quiet) clearTimeout(p.quiet);
    p.quiet = setTimeout(() => this.finish(), ms);
  }
  private finish() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.quiet) clearTimeout(p.quiet);
    p.done({ text: p.texts.join(" "), ...(p.words.length ? { words: p.words } : {}) });
  }
  transcribe(pcm: Int16Array): Promise<AsrResult> {
    const run = async (): Promise<AsrResult> => {
      if (this.closed) throw new Error("Deepgram stream closed");
      await this.ready;
      return new Promise<AsrResult>((resolve, reject) => {
        const timer = setTimeout(() => { if (this.pending) { if (this.pending.quiet) clearTimeout(this.pending.quiet); this.pending = null; reject(new Error("Deepgram stream timeout")); } }, this.timeoutMs);
        const from = this.sentSeconds;
        const until = from + pcm.length / SAMPLE_RATE;
        this.sentSeconds = until + PAD_SECONDS;
        this.pending = {
          texts: [], words: [], from, until,
          done: (r) => { clearTimeout(timer); resolve(r); },
          fail: (e) => { clearTimeout(timer); reject(e); },
        };
        this.ws.send(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        // Страница присылает только речь, без пауз между фразами; без паузы Deepgram ждёт продолжения и отвечает
        // с опозданием (текст уезжал в следующую реплику). Секунда тишины закрывает фразу.
        this.ws.send(new Uint8Array(PAD_SECONDS * SAMPLE_RATE * 2));
        this.ws.send(JSON.stringify({ type: "Finalize" }));
        this.armQuiet(FIRST_ANSWER_MS); // до первого ответа ждём дольше: медленный ответ не должен потеряться
      });
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    try { if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: "CloseStream" })); this.ws.close(); } catch { /* уже закрыт */ }
  }
}

export function engineFromEnv(env: NodeJS.ProcessEnv): AsrEngine | null {
  if (env.ASR_ENGINE === "mock") return new MockEngine();
  if (env.ASR_ENGINE === "deepgram") {
    if (env.DEEPGRAM_ACK_CLOUD !== "1")
      throw new Error("ASR_ENGINE=deepgram отправляет звук разговоров на серверы Deepgram. Только вымышленные данные и только после юридического разрешения. Подтвердите, что понимаете это: DEEPGRAM_ACK_CLOUD=1");
    if (env.PUBLIC_ORIGIN && env.DEEPGRAM_ALLOW_PRODUCTION !== "1")
      throw new Error("Deepgram не включается на сервере, открытом в интернет (PUBLIC_ORIGIN), пока нет юридического разрешения. Если оно есть: DEEPGRAM_ALLOW_PRODUCTION=1");
    // DEEPGRAM_SPEAKERS=1: один поток на приём, врач и пациент определяются по голосу (шаг 2.6)
    return new DeepgramEngine(env.DEEPGRAM_API_KEY ?? "", { model: env.DEEPGRAM_MODEL, language: env.DEEPGRAM_LANGUAGE, region: env.DEEPGRAM_REGION, stream: env.DEEPGRAM_SPEAKERS === "1",
      // DEEPGRAM_KEYTERMS=1: подсказать распознаванию препараты формуляра и врачебные слова (раздел 13)
      ...(env.DEEPGRAM_KEYTERMS === "1" ? { keyterms: defaultKeyterms() } : {}) });
  }
  if (env.ASR_URL) return new HttpWhisperEngine(env.ASR_URL, env.ASR_ALLOW_REMOTE === "1", env.ASR_CONFIDENCE !== "0");
  return null;
}
