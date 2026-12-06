import http from "node:http";
import type { AddressInfo } from "node:net";
import { DeepgramEngine, HttpWhisperEngine, MockEngine, SAMPLE_RATE, assertAllowedAsrUrl, engineFromEnv, isHallucination, isNonSpeechAnnotation, mergeTokens, pcmToWav, rms, wavToPcm } from "./engine";

const t: [string, boolean][] = [];
const throws = (f: () => unknown) => { try { f(); return false; } catch { return true; } };

// WAV туда и обратно
const pcm = Int16Array.from({ length: 1600 }, (_, i) => Math.round(Math.sin(i / 10) * 8000));
const wav = pcmToWav(pcm);
t.push(["wav header", wav.toString("ascii", 0, 4) === "RIFF" && wav.readUInt32LE(24) === SAMPLE_RATE && wav.length === 44 + 3200]);
t.push(["wav roundtrip", wavToPcm(wav).every((v, i) => v === pcm[i]) && wavToPcm(wav).length === pcm.length]);
const stereo = Buffer.from(wav); stereo.writeUInt16LE(2, 22);
t.push(["stereo wav rejected", throws(() => wavToPcm(stereo))]);
const wrongRate = Buffer.from(wav); wrongRate.writeUInt32LE(44100, 24);
t.push(["44.1 kHz wav rejected", throws(() => wavToPcm(wrongRate))]);
t.push(["garbage rejected", throws(() => wavToPcm(Buffer.from("not a wav file at all, definitely not")))]);

t.push(["rms of silence is 0", rms(new Int16Array(100)) === 0]);
t.push(["rms of loud signal", rms(pcm) > 4000]);

// Политика адреса: аудио не должно уходить за пределы клиники
t.push(["localhost http ok", !throws(() => assertAllowedAsrUrl("http://127.0.0.1:8080"))]);
t.push(["localhost name ok", !throws(() => assertAllowedAsrUrl("http://localhost:8080"))]);
t.push(["ipv6 loopback ok", !throws(() => assertAllowedAsrUrl("http://[::1]:8080"))]);
t.push(["LAN http rejected", throws(() => assertAllowedAsrUrl("http://192.168.1.20:8080"))]);
t.push(["LAN https ok", !throws(() => assertAllowedAsrUrl("https://192.168.1.20:8443"))]);
t.push(["10.x https ok", !throws(() => assertAllowedAsrUrl("https://10.0.0.5"))]);
t.push(["public host rejected", throws(() => assertAllowedAsrUrl("https://api.example.com"))]);
t.push(["public https needs explicit allow", !throws(() => assertAllowedAsrUrl("https://api.example.com", true))]);
t.push(["public http rejected even if allowed", throws(() => assertAllowedAsrUrl("http://api.example.com", true))]);
t.push(["trick hostname rejected", throws(() => assertAllowedAsrUrl("http://127.0.0.1.evil.example"))]);
t.push(["172.32 is public", throws(() => assertAllowedAsrUrl("https://172.32.0.1"))]);

// Галлюцинации
t.push(["hallucination caught", isHallucination("Продолжение следует...") && isHallucination("Субтитры сделал DimaTorzok") && isHallucination("Спасибо за просмотр!")]);
t.push(["real text kept", !isHallucination("Температура тридцать семь и восемь.") && !isHallucination("")]);

// Звуковые пометки вместо речи
t.push(["annotation: [звук растрейки]", isNonSpeechAnnotation("[звук растрейки]") && isNonSpeechAnnotation(" [Музыка] ") && isNonSpeechAnnotation("(смех)") && isNonSpeechAnnotation("[шум] [музыка]")]);
t.push(["annotation: real speech kept", !isNonSpeechAnnotation("Пульс [88] в минуту") && !isNonSpeechAnnotation("Температура 37,8") && !isNonSpeechAnnotation("")]);

// Слияние подслов и уверенность по словам
const mt = mergeTokens([
  { word: " А", probability: 0.2 }, { word: "м", probability: 0.8 }, { word: "ок", probability: 0.3 }, { word: "сицилин", probability: 0.95 },
  { word: " по", probability: 0.99 }, { word: " 500", probability: 0.98 }, { word: ".", probability: 0.5 },
  { word: " -", probability: 0.9 }, { word: "У", probability: 0.7 }, { word: " [_TT_5]", probability: 1 },
]);
t.push(["words merged, min probability", mt[0].w === "Амоксицилин" && mt[0].p === 0.2]);
t.push(["punctuation after a word attaches without changing probability", mt[2].w === "500." && mt[2].p === 0.98]);
t.push(["opening dash attaches to next word", mt[3].w === "-У" && mt[3].p === 0.7]);
t.push(["special tokens skipped", mt.length === 4]);
t.push(["empty input", mergeTokens([]).length === 0]);

// Движки
const m = new MockEngine();
const mockText = (await m.transcribe(pcm)).text;
t.push(["mock labelled", mockText.startsWith("Тестовое распознавание")]);
t.push(["mock text is not dropped as a sound annotation or a hallucination", !isNonSpeechAnnotation(mockText) && !isHallucination(mockText)]);
t.push(["no engine by default", engineFromEnv({}) === null]);
t.push(["mock via env", engineFromEnv({ ASR_ENGINE: "mock" })?.name === "mock"]);
t.push(["unsafe env url throws", throws(() => engineFromEnv({ ASR_URL: "https://api.example.com" }))]);

// HTTP-движок против поддельного сервиса whisper.cpp
let received: { path?: string; type?: string; body?: Buffer } = {};
let lastBody = "";
const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    received = { path: req.url, type: req.headers["content-type"], body: Buffer.concat(chunks) };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      text: "  Температура тридцать семь и восемь.  ",
      segments: [{ words: [{ word: " Температура", probability: 0.99 }, { word: " 37", probability: 0.4 }, { word: ",", probability: 0.9 }, { word: "8", probability: 0.8 }, { word: ".", probability: 0.9 }] }],
    }));
  });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const port = (fake.address() as AddressInfo).port;
const eng = new HttpWhisperEngine(`http://127.0.0.1:${port}`);
const got = await eng.transcribe(pcm);
const text = got.text;
const bodyStr = received.body?.toString("latin1") ?? "";
t.push(["http engine returns trimmed text", text === "Температура тридцать семь и восемь."]);
t.push(["http engine returns merged words with confidence", got.words?.length === 2 && got.words[1].w === "37,8." && got.words[1].p === 0.4]);
t.push(["http engine posts to /inference as multipart", received.path === "/inference" && /multipart\/form-data/.test(received.type ?? "")]);
t.push(["request carries a WAV and language=ru", bodyStr.includes("RIFF") && bodyStr.includes('name="language"') && bodyStr.includes("ru") && bodyStr.includes("verbose_json")]);
const plain = new HttpWhisperEngine(`http://127.0.0.1:${port}`, false, false);
await plain.transcribe(pcm);
lastBody = received.body?.toString("latin1") ?? "";
t.push(["confidence can be turned off (plain json requested)", lastBody.includes("json") && !lastBody.includes("verbose_json")]);
fake.closeAllConnections();
fake.close();
const bad = http.createServer((_q, res) => { res.statusCode = 500; res.end("boom"); });
await new Promise<void>((r) => bad.listen(0, "127.0.0.1", r));
const badEng = new HttpWhisperEngine(`http://127.0.0.1:${(bad.address() as AddressInfo).port}`);
t.push(["http error surfaces as error", await badEng.transcribe(pcm).then(() => false, () => true)]);
bad.closeAllConnections();
bad.close();

// Deepgram против подставного fetch: проверяем запрос (адрес, ключ, настройки приватности) и разбор ответа
{
  let url = "";
  let init: RequestInit | undefined;
  const reply = (status: number, body: unknown) => (async (u: string | URL | Request, i?: RequestInit) => {
    url = String(u);
    init = i;
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const ok = { results: { channels: [{ alternatives: [{ transcript: "  Температура 37,8.  ", words: [
    { word: "температура", punctuated_word: "Температура", confidence: 0.99 },
    { word: "37,8", punctuated_word: "37,8.", confidence: 0.4321 },
    { word: "лишнее", confidence: "x" },
  ] }] }] } };
  const dg = new DeepgramEngine("test-key", { fetchFn: reply(200, ok) });
  const r = await dg.transcribe(pcm);
  const u = new URL(url);
  t.push(["deepgram: names itself and is marked as cloud", dg.name === "deepgram" && dg.kind === "cloud"]);
  t.push(["deepgram: posts to api.deepgram.com /v1/listen by default", u.origin === "https://api.deepgram.com" && u.pathname === "/v1/listen"]);
  t.push(["deepgram: Russian nova-3 by default", u.searchParams.get("model") === "nova-3" && u.searchParams.get("language") === "ru"]);
  t.push(["deepgram: always opts out of model improvement", u.searchParams.get("mip_opt_out") === "true"]);
  t.push(["deepgram: key goes in the Authorization header, never in the URL", (init?.headers as Record<string, string>).Authorization === "Token test-key" && !url.includes("test-key")]);
  t.push(["deepgram: body is a WAV", Buffer.from(init?.body as Uint8Array).toString("latin1", 0, 4) === "RIFF"]);
  t.push(["deepgram: transcript trimmed", r.text === "Температура 37,8."]);
  t.push(["deepgram: words use punctuated form, rounded confidence, bad entries dropped", r.words?.length === 2 && r.words[1].w === "37,8." && r.words[1].p === 0.43]);
  const eu = new DeepgramEngine("k", { region: "eu", model: "nova-3-medical", language: "multi", fetchFn: reply(200, ok) });
  await eu.transcribe(pcm);
  t.push(["deepgram: EU region and model/language are configurable", new URL(url).origin === "https://api.eu.deepgram.com" && new URL(url).searchParams.get("model") === "nova-3-medical" && new URL(url).searchParams.get("language") === "multi"]);
  t.push(["deepgram: no speaker separation unless asked", u.searchParams.get("diarize") === null && r.words?.every((w) => w.s === undefined && w.t === undefined) === true]);
  const diar = { results: { channels: [{ alternatives: [{ transcript: "Да. Нет.", words: [
    { word: "да", punctuated_word: "Да.", confidence: 0.9, speaker: 0, start: 0.5 },
    { word: "нет", punctuated_word: "Нет.", confidence: 0.8, speaker: 1, start: 1.25 },
  ] }] }] } };
  const dz = new DeepgramEngine("k", { diarize: true, fetchFn: reply(200, diar) });
  const rd = await dz.transcribe(pcm);
  t.push(["deepgram: diarize asks for speakers and keeps the privacy flag", new URL(url).searchParams.get("diarize") === "true" && new URL(url).searchParams.get("mip_opt_out") === "true"]);
  t.push(["deepgram: diarize returns speaker number and start time per word", rd.words?.[0].s === 0 && rd.words?.[1].s === 1 && rd.words?.[1].t === 1.25]);
  const kt = new DeepgramEngine("k", { keyterms: ["амоксициллин", "больничный лист"], fetchFn: reply(200, ok) });
  await kt.transcribe(pcm);
  t.push(["deepgram: key terms go as repeated keyterm parameters, privacy flag kept", new URL(url).searchParams.getAll("keyterm").join("|") === "амоксициллин|больничный лист" && new URL(url).searchParams.get("mip_opt_out") === "true"]);
  t.push(["deepgram: has its own highlight threshold (its confidence scale differs from whisper's)", dg.uncertainBelow === 0.95]);
  t.push(["deepgram: no key terms unless asked", u.searchParams.getAll("keyterm").length === 0]);
  t.push(["deepgram: odd or too many key terms refused", throws(() => new DeepgramEngine("k", { keyterms: ["x&mip_opt_out=false"] })) && throws(() => new DeepgramEngine("k", { keyterms: Array.from({ length: 101 }, (_, i) => `слово${i}`) }))]);
  t.push(["deepgram: DEEPGRAM_KEYTERMS=1 builds the list from the formulary", (() => { const e = engineFromEnv({ ASR_ENGINE: "deepgram", DEEPGRAM_API_KEY: "k", DEEPGRAM_ACK_CLOUD: "1", DEEPGRAM_KEYTERMS: "1" }); return !!e && (e as unknown as { keyterms: string[] }).keyterms.includes("амоксициллин") && (e as unknown as { keyterms: string[] }).keyterms.length <= 100; })()]);
  t.push(["deepgram: unknown region refused (the key cannot be sent elsewhere)", throws(() => new DeepgramEngine("k", { region: "evil.example" }))]);
  t.push(["deepgram: odd model or language refused", throws(() => new DeepgramEngine("k", { model: "x&mip_opt_out=false" })) && throws(() => new DeepgramEngine("k", { language: "ru&x=1" }))]);
  t.push(["deepgram: empty key refused", throws(() => new DeepgramEngine(" "))]);
  const failed = new DeepgramEngine("k", { fetchFn: reply(401, { err_msg: "secret transcript text" }) });
  const msg = await failed.transcribe(pcm).then(() => "", (e: Error) => e.message);
  t.push(["deepgram: HTTP error reported by status only (body not copied into the message)", msg === "Deepgram returned 401"]);
  const odd = new DeepgramEngine("k", { fetchFn: reply(200, { results: {} }) });
  t.push(["deepgram: unexpected response is an error", await odd.transcribe(pcm).then(() => false, () => true)]);
  t.push(["deepgram: needs the explicit acknowledgement", throws(() => engineFromEnv({ ASR_ENGINE: "deepgram", DEEPGRAM_API_KEY: "k" }))]);
  t.push(["deepgram: with acknowledgement it starts", engineFromEnv({ ASR_ENGINE: "deepgram", DEEPGRAM_API_KEY: "k", DEEPGRAM_ACK_CLOUD: "1" })?.name === "deepgram"]);
  t.push(["deepgram: refused on an internet-facing server without the production flag", throws(() => engineFromEnv({ ASR_ENGINE: "deepgram", DEEPGRAM_API_KEY: "k", DEEPGRAM_ACK_CLOUD: "1", PUBLIC_ORIGIN: "https://medsync.example.kg" }))]);
  t.push(["deepgram: internet-facing server allowed only with DEEPGRAM_ALLOW_PRODUCTION=1", engineFromEnv({ ASR_ENGINE: "deepgram", DEEPGRAM_API_KEY: "k", DEEPGRAM_ACK_CLOUD: "1", PUBLIC_ORIGIN: "https://medsync.example.kg", DEEPGRAM_ALLOW_PRODUCTION: "1" })?.name === "deepgram"]);
  t.push(["local and mock engines are not marked as cloud", new MockEngine().kind === "test" && new HttpWhisperEngine("http://127.0.0.1:9").kind === undefined]);
}

let n = 0;
for (const [name, ok] of t) if (!ok) { n++; console.error("FAIL", name); }
console.log(n ? `BAD asr-engine (${n})` : `ok asr-engine (${t.length})`);
process.exitCode = n ? 1 : 0; // без process.exit: на Windows он может оборвать закрывающиеся соединения
