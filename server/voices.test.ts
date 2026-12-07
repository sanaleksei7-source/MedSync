// Шаг 2.6: врач и пациент по голосу. Поток Deepgram — против подставного WebSocket; маршруты — через весь сервер.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler, type UserRecord } from "./app";
import { LoginThrottle, SessionStore, TokenStore, hashPassword, newTotpSecret, totpAt } from "./auth";
import { DemoSigner } from "./signer";
import { DeepgramEngine, type AsrResult, type AsrStream, type AsrWord, type WsLike } from "./asr/engine";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCapture, captureFromEnv, type CaptureMeta } from "./asr/capture";
import { SWITCH_MARGIN, VoiceSessions, linesToRelabel, newVoiceSession, observe, roleScore, splitByVoice } from "./voices";

let bad = 0;
const check = (name: string, ok: boolean) => { console.log(ok ? "ok " : "BAD", name); if (!ok) bad++; };
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---- поток Deepgram против подставного WebSocket ----
class FakeWs implements WsLike {
  readyState = 0;
  sent: (string | Uint8Array)[] = [];
  listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  constructor(public url: string, public protocols: string[]) {}
  addEventListener(type: string, f: (e: { data?: unknown }) => void) { (this.listeners[type] ??= []).push(f); }
  emit(type: string, data?: unknown) { for (const f of this.listeners[type] ?? []) f({ data }); }
  open() { this.readyState = 1; this.emit("open"); }
  send(d: string | Uint8Array) { this.sent.push(d); }
  close() { this.readyState = 3; this.emit("close"); }
  result(words: { w: string; s: number; t: number }[], opts: { final?: boolean; fromFinalize?: boolean; start?: number; duration?: number } = {}) {
    this.emit("message", JSON.stringify({
      type: "Results", is_final: opts.final ?? true, from_finalize: opts.fromFinalize ?? false, start: opts.start ?? 0, duration: opts.duration ?? 0.1,
      channel: { alternatives: [{ transcript: words.map((x) => x.w).join(" "), words: words.map((x) => ({ word: x.w.toLowerCase(), punctuated_word: x.w, confidence: 0.9, speaker: x.s, start: x.t })) }] },
    }));
  }
}
let ws!: FakeWs;
const engine = new DeepgramEngine("secret-key", { stream: true, wsFactory: (url, protocols) => (ws = new FakeWs(url, protocols)) });
const pcm = Int16Array.from({ length: 16000 }, (_, i) => Math.round(Math.sin(i / 8) * 8000));
{
  check("stream is offered only when asked", typeof engine.openStream === "function" && new DeepgramEngine("k").openStream === undefined);
  const stream = engine.openStream!();
  const u = new URL(ws.url);
  check("stream: wss to Deepgram /v1/listen with diarize, raw 16 kHz PCM and the privacy flag",
    u.protocol === "wss:" && u.host === "api.deepgram.com" && u.pathname === "/v1/listen" && u.searchParams.get("diarize") === "true"
    && u.searchParams.get("encoding") === "linear16" && u.searchParams.get("sample_rate") === "16000" && u.searchParams.get("mip_opt_out") === "true");
  check("stream: key goes in the subprotocol, never in the URL", ws.protocols.join() === "token,secret-key" && !ws.url.includes("secret-key"));
  const p1 = stream.transcribe(pcm);
  await tick();
  check("stream: waits for the socket to open before sending", ws.sent.length === 0);
  ws.open();
  await tick(); await tick();
  check("stream: sends the phrase audio, a second of silence (so Deepgram closes the phrase), then Finalize",
    ws.sent.length === 3 && (ws.sent[0] as Uint8Array).byteLength === pcm.byteLength && (ws.sent[1] as Uint8Array).byteLength === 32000 && (ws.sent[1] as Uint8Array).every((b) => b === 0) && ws.sent[2] === JSON.stringify({ type: "Finalize" }));
  ws.result([{ w: "Аллергия", s: 0, t: 0.1 }, { w: "есть?", s: 0, t: 0.4 }], { start: 0, duration: 0.5, fromFinalize: true });
  ws.result([{ w: "Нет.", s: 1, t: 0.7 }], { start: 0.5, duration: 0.5 });
  const r1 = await p1;
  check("stream: collects final results until they cover the phrase (an early from_finalize does not end it), with voice numbers", r1.text === "Аллергия есть? Нет." && r1.words?.map((w) => w.s).join() === "0,0,1" && r1.words?.[2].t === 0.7);
  const p2 = stream.transcribe(pcm);
  const p3 = stream.transcribe(pcm);
  await tick(); await tick();
  check("stream: phrases go one at a time (second waits for the first answer)", ws.sent.length === 6);
  ws.result([{ w: "Да.", s: 1, t: 2.2 }], { start: 2, duration: 1 });
  await p2; await tick(); await tick();
  check("stream: …then the next one is sent", ws.sent.length === 9);
  ws.emit("message", JSON.stringify({ type: "Results", is_final: false, from_finalize: false, channel: { alternatives: [{ transcript: "черновик", words: [] }] } }));
  ws.emit("message", "not json");
  ws.result([{ w: "Хорошо.", s: 0, t: 4.2 }], { start: 4, duration: 1 });
  const r3 = await p3;
  check("stream: interim results and junk are ignored", r3.text === "Хорошо.");
  const p4 = stream.transcribe(pcm);
  await tick(); await tick();
  ws.close();
  check("stream: a closed socket fails the waiting phrase and later ones", await p4.then(() => false, () => true) && stream.closed && await stream.transcribe(pcm).then(() => false, () => true));
  const s2 = engine.openStream!();
  const w2 = ws;
  w2.open();
  s2.close();
  check("stream: close says CloseStream to Deepgram", w2.sent.includes(JSON.stringify({ type: "CloseStream" })) && s2.closed);
  // Deepgram не всегда отвечает на Finalize: фраза закрывается, когда ответы покрыли весь отправленный звук…
  const s4 = engine.openStream!();
  const w4 = ws; w4.open();
  const p5 = s4.transcribe(pcm); // 1 с звука
  await tick(); await tick();
  w4.result([{ w: "Добрый", s: 0, t: 0.2 }], { start: 0, duration: 0.5 });
  let early = false; void p5.then(() => { early = true; });
  await tick();
  const waitedForRest = !early;
  w4.result([{ w: "день.", s: 0, t: 0.6 }], { start: 0.5, duration: 0.5 });
  const r5 = await p5;
  check("stream: a phrase is done when the answers cover all the audio sent (no Finalize reply needed)", waitedForRest && r5.text === "Добрый день.");
  const p6 = s4.transcribe(pcm); // теперь звук до 2 с от начала потока
  await tick(); await tick();
  // вторая фраза занимает 2…3 с потока (после первой — секунда тишины)
  w4.result([{ w: "поздно", s: 0, t: 0.9 }], { start: 0.9, duration: 0.1 }); // запоздавший хвост первой фразы
  w4.result([{ w: "Да.", s: 1, t: 2.2 }], { start: 2, duration: 0.5 });
  const started = Date.now();
  const r6 = await p6;
  check("stream: …or after a quiet spell when the answers never cover the tail", r6.text === "Да." && Date.now() - started >= 3900);
  check("stream: a late word from the previous phrase is not put into this one (matched by time)", !r6.words?.some((w) => w.w === "поздно"));
  s4.close();
  const s3 = new DeepgramEngine("k", { stream: true, timeoutMs: 50, wsFactory: (u, p) => (ws = new FakeWs(u, p)) }).openStream!();
  ws.open();
  check("stream: no answer → timeout error, not a hang", await s3.transcribe(pcm).then(() => false, (e: Error) => /timeout/.test(e.message)));
  s3.close();
}

// ---- карта голосов ----
const W = (w: string, s?: number): AsrWord => ({ w, p: 0.9, ...(s !== undefined ? { s, t: 0 } : {}) });
check("split by voice: question and quick answer become two runs", JSON.stringify(splitByVoice([W("Аллергия", 0), W("есть?", 0), W("Нет.", 1)]).map((r) => [r.voice, r.words.length])) === "[[0,2],[1,1]]");
check("split by voice: one stray word at the start joins the rest of the phrase", JSON.stringify(splitByVoice([W("Да.", 0), W("На", 1), W("пенициллин.", 1)]).map((r) => [r.voice, r.words.map((w) => w.w).join(" ")])) === '[[1,"Да. На пенициллин."]]');
check("split by voice: words without a voice stay with the previous run", splitByVoice([W("а", 0), W("б"), W("в", 0)]).length === 1);
{
  const fakeStream: AsrStream = { closed: false, transcribe: async () => ({ text: "" }), close() { (this as { closed: boolean }).closed = true; } };
  check("doctor-like phrases score above zero, patient-like below", roleScore("Добрый день. На что жалуетесь?") > 0 && roleScore("Назначаю амоксициллин по 500 миллиграммов 3 раза в день.") > 0 && roleScore("Оформляю больничный лист.") > 0
    && roleScore("У меня третий день болит горло.") < 0 && roleScore("Спасибо, доктор.") < 0 && roleScore("Сухой.") === 0);
  check("Cyrillic word edges: «вы» inside a word does not count", roleScore("выписка") === 0 && roleScore("вы") > 0);
  const sess = newVoiceSession(fakeStream, 0);
  check("with no evidence the first voice is the doctor", observe(sess, 0, "Здравствуйте.").length === 0 && sess.roles.get(0) === "Врач");
  check("a second voice starts as patient", observe(sess, 1, "Да.").length === 0 && sess.roles.get(1) === "Пациент");
  const flip = observe(sess, 1, "Проходите, присаживайтесь. Что беспокоит?");
  check("when the other voice clearly sounds like the doctor, roles swap and both voices are reported", flip.sort().join() === "0,1" && sess.roles.get(1) === "Врач" && sess.roles.get(0) === "Пациент");
  const s3 = newVoiceSession(fakeStream, 0);
  observe(s3, 0, "Доктор, можно? У меня ребенок заболел.");
  check("a first voice that talks like a patient loses the doctor role as soon as a second voice appears", observe(s3, 1, "Да.").join() === "0" && s3.roles.get(1) === "Врач" && s3.roles.get(0) === "Пациент");
  const s2 = newVoiceSession(fakeStream, 0);
  observe(s2, 0, "Сухой.");
  observe(s2, 1, "Понятно.");
  check(`a small lead (under ${SWITCH_MARGIN}) does not swap roles (no flapping)`, s2.roles.get(0) === "Врач");
  s2.manual = true;
  check("after the doctor corrected roles by hand, nothing changes on its own; a new voice is a patient",
    observe(s2, 1, "Назначаю, направляю, оформляю больничный, приходите через неделю.").length === 0 && s2.roles.get(1) === "Пациент" && s2.roles.get(0) === "Врач" && observe(s2, 2, "Здравствуйте.").length === 0 && s2.roles.get(2) === "Пациент");
  check("no voice number → nothing is decided here", observe(s2, undefined, "Назначаю").length === 0);
  sess.lineVoice.set(1, 0).set(2, 1).set(3, 0);
  check("relabel: only lines of that voice whose role differs", linesToRelabel(sess, [{ id: 1, speaker: "Врач", text: "a" }, { id: 2, speaker: "Пациент", text: "b" }, { id: 3, speaker: "Пациент", text: "c" }], 0, "Врач").join() === "3");
  let opened = 0;
  const pool = new VoiceSessions(() => { opened++; return { closed: false, transcribe: async () => ({ text: "" }), close() { (this as { closed: boolean }).closed = true; } }; }, 1000, 2);
  const s1 = pool.get("v1", 0);
  check("one stream per visit (same visit → same stream)", pool.get("v1", 10) === s1 && opened === 1);
  pool.get("v2", 20);
  let full = false; try { pool.get("v3", 30); } catch { full = true; }
  check("too many streams at once is refused", full);
  pool.sweep(2000);
  check("idle streams are closed", pool.size === 0 && s1.stream.closed && pool.peek("v1") === undefined);
  const again = pool.get("v1", 3000);
  check("after closing, a new stream starts with an empty voice map", again !== s1 && again.roles.size === 0 && opened === 3);
}

// ---- проверочная запись звука (ASR_CAPTURE_DIR) ----
{
  const refused = (env: NodeJS.ProcessEnv) => { try { captureFromEnv(env, "C:/proj/medsync"); return false; } catch { return true; } };
  check("capture is off unless ASR_CAPTURE_DIR is set", captureFromEnv({}) === null);
  check("capture is refused on an internet-facing server, in OneDrive, inside the project, or with a relative path",
    refused({ ASR_CAPTURE_DIR: "C:/medsync-captures", PUBLIC_ORIGIN: "https://x.example" }) && refused({ ASR_CAPTURE_DIR: "C:/Users/u/OneDrive/caps" })
    && refused({ ASR_CAPTURE_DIR: "C:/proj/medsync/caps" }) && refused({ ASR_CAPTURE_DIR: "caps" }));
  const dir = mkdtempSync(join(tmpdir(), "medsync-capture-"));
  const fc = new FileCapture(dir);
  fc.save("a".repeat(32), pcm, { selected: "Врач", status: 200, lines: [{ speaker: "Врач", text: "Добрый день", voice: 0 }] }, "2026-12-06T00:00:00.000Z");
  fc.save("../evil", pcm, { selected: "Врач", status: 200 }, "x");
  const files = readdirSync(dir).sort();
  const meta = JSON.parse(readFileSync(join(dir, "a".repeat(32) + ".jsonl"), "utf-8").trim());
  check("capture writes one WAV per phrase and a log line with what came out; odd visit ids are ignored",
    files.join() === `${"a".repeat(32)}-001.wav,${"a".repeat(32)}.jsonl` && meta.n === 1 && meta.lines[0].voice === 0 && meta.seconds === 1);
  rmSync(dir, { recursive: true, force: true });
}

// ---- маршруты через весь сервер ----
const secret = newTotpSecret();
const pw = "test-password-123";
const hash = await hashPassword(pw);
const users: UserRecord[] = [{ id: "doc1", username: "doc1", name: "doc1", role: "doctor", passwordHash: hash, totpSecret: secret, assignedPatients: ["p1", "p2"] }];
// подставной поток: отвечает заранее заданными словами с номерами голосов
const answers: AsrResult[] = [];
let streamsOpened = 0;
const fakeEngine = {
  name: "fake-stream", kind: "test" as const,
  transcribe: async () => ({ text: "x" }),
  openStream: (): AsrStream => { streamsOpened++; return { closed: false, transcribe: async () => answers.shift() ?? { text: "" }, close() { (this as { closed: boolean }).closed = true; } }; },
};
const server = http.createServer();
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
const captured: { visit: string; meta: CaptureMeta }[] = [];
const handler = createHandler({
  capture: { dir: "test", save: (visit, _pcm, meta) => { captured.push({ visit, meta }); } },
  users, asr: fakeEngine, ipLimitPerMinute: 100_000, loginLimitPerMinute: 1000, sessions: new SessionStore(), tokens: new TokenStore(),
  throttle: new LoginThrottle(5, 60_000), signer: new DemoSigner("k"), audit: [], persistAudit: async () => undefined, persistUser: async () => undefined,
  extract: async () => [], allowedOrigins: ["http://localhost:5173"], allowedHosts: [`127.0.0.1:${port}`], secureCookie: false, dummyHash: hash,
});
server.on("request", (req, res) => { handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end("{}"); }); });
const base = `http://127.0.0.1:${port}`;
const post = async (path: string, body: unknown, cookie: string) => {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "medsync", Cookie: cookie }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const audio = async (path: string, speaker: "doctor" | "patient", cookie: string) => {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Requested-With": "medsync", "X-Sample-Rate": "16000", "X-Speaker": speaker, Cookie: cookie }, body: new Uint8Array(pcm.buffer) });
  return { status: r.status, body: await r.json() };
};
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "medsync" }, body: JSON.stringify({ username: "doc1", password: pw, code: totpAt(secret, Date.now()) }) });
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
const me = await (await fetch(base + "/api/me", { headers: { Cookie: cookie } })).json();
check("/api/me tells the page that speakers come from the voice", me.speakers === "voice");
check("/api/me gives the highlight threshold (default 0.7 when the engine has none)", me.uncertainBelow === 0.7);
const visit = (await post("/api/visits", { patientId: "p1", docType: "osmotr" }, cookie)).body;
const words = (list: [string, number][]): AsrResult => ({ text: list.map((x) => x[0]).join(" "), words: list.map(([w, s], i) => ({ w, p: 0.9, s, t: i })) });

// пациент заговорил первым: сначала его голос считается врачом, потом роли поправляются сами
answers.push(words([["Доктор,", 0], ["можно?", 0], ["У", 0], ["меня", 0], ["горло", 0], ["болит.", 0]]));
const a1 = await audio(`/api/visits/${visit.id}/asr`, "doctor", cookie);
check("first phrase: no evidence yet, the first voice is shown as the doctor", a1.status === 200 && a1.body.lines.length === 1 && a1.body.lines[0].line.speaker === "Врач" && a1.body.relabeled.length === 0);
check("words go back without voice numbers or times", a1.body.lines[0].words.every((w: { s?: number; t?: number }) => w.s === undefined && w.t === undefined));
answers.push(words([["Проходите,", 1], ["присаживайтесь.", 1], ["Что", 1], ["беспокоит?", 1]]));
const a2 = await audio(`/api/visits/${visit.id}/asr`, "patient", cookie);
check("the real doctor speaks: their line is the doctor's and the earlier line is relabelled as the patient's (switch ignored)",
  a2.body.lines[0].line.speaker === "Врач" && a2.body.relabeled.length === 1 && a2.body.relabeled[0].id === a1.body.line.id && a2.body.relabeled[0].speaker === "Пациент");
answers.push(words([["Аллергия", 1], ["на", 1], ["лекарства", 1], ["есть?", 1], ["На", 0], ["пенициллин.", 0]]));
const a3 = await audio(`/api/visits/${visit.id}/asr`, "doctor", cookie);
check("a phrase with two voices becomes two lines with the right roles", a3.body.lines.length === 2 && a3.body.lines[0].line.speaker === "Врач" && a3.body.lines[1].line.text === "На пенициллин." && a3.body.lines[1].line.speaker === "Пациент");
const view = (await (await fetch(`${base}/api/visits/${visit.id}`, { headers: { Cookie: cookie } })).json());
check("the stored transcript has the corrected roles, and the automatic change is in the edit history as «auto»",
  view.lines.map((l: { speaker: string }) => l.speaker).join() === "Пациент,Врач,Врач,Пациент" && view.lineLog.some((c: { op: string; actor: string; lineId: number }) => c.op === "speaker" && c.actor === "auto" && c.lineId === a1.body.line.id));
const fix = await post(`/api/visits/${visit.id}/voices`, { voice: 0, role: "doctor" }, cookie);
check("the ⇄ correction swaps both voices (one doctor) and is logged under the user",
  fix.status === 200 && fix.body.voices["0"] === "Врач" && fix.body.voices["1"] === "Пациент" && fix.body.lines.map((l: { speaker: string }) => l.speaker).join() === "Врач,Пациент,Пациент,Врач"
  && fix.body.lineLog.some((c: { op: string; actor: string }) => c.op === "speaker" && c.actor === "doc1"));
answers.push(words([["Назначаю", 1], ["ибупрофен", 1], ["по", 1], ["400", 1], ["мг", 1], ["3", 1], ["раза", 1], ["в", 1], ["день.", 1]]));
const a4 = await audio(`/api/visits/${visit.id}/asr`, "doctor", cookie);
check("after a manual correction the roles stay as the doctor set them", a4.body.lines[0].line.speaker === "Пациент" && a4.body.relabeled.length === 0);
answers.push({ text: "Без номеров голоса" });
const a5 = await audio(`/api/visits/${visit.id}/asr`, "patient", cookie);
check("no voice numbers → one line with the switch's role", a5.body.lines.length === 1 && a5.body.lines[0].line.speaker === "Пациент" && a5.body.lines[0].voice === undefined);
check("the page is told how many voices were heard", a5.body.voicesHeard === 2 && a1.body.voicesHeard === 1);
check("with capture on, every phrase is captured with what came out of it", captured.filter((c) => c.visit === visit.id).length === 5 && captured[0].meta.lines?.[0].speaker === "Врач" && captured[0].meta.selected === "Врач");
check("/api/me tells the page that audio is being captured", me.captureAudio === true);

check("one stream for the whole visit", streamsOpened === 1);
check("bad voice requests are refused", (await post(`/api/visits/${visit.id}/voices`, { voice: 7, role: "patient" }, cookie)).status === 400 && (await post(`/api/visits/${visit.id}/voices`, { voice: 0, role: "nurse" }, cookie)).status === 400);
const other = (await post("/api/visits", { patientId: "p2", docType: "osmotr" }, cookie)).body;
check("a visit with no voice stream cannot swap voices", (await post(`/api/visits/${other.id}/voices`, { voice: 0, role: "doctor" }, cookie)).status === 409);
answers.push(words([["Добрый", 0], ["день.", 0]]));
await audio(`/api/visits/${other.id}/asr`, "patient", cookie);
check("each visit has its own stream and its own voice map", streamsOpened === 2 && (await post(`/api/visits/${other.id}/voices`, { voice: 0, role: "patient" }, cookie)).body.lines[0].speaker === "Пациент");

// один голос, а врач поправил одну строку: автоматика её больше не переписывает
{
  const v3 = (await post("/api/visits", { patientId: "p2", docType: "osmotr" }, cookie)).body;
  answers.push(words([["Здравствуйте.", 0]]));
  const l1 = (await audio(`/api/visits/${v3.id}/asr`, "doctor", cookie)).body.lines[0].line;
  await post(`/api/visits/${v3.id}/lines`, { ops: [{ op: "speaker", id: l1.id, speaker: "Пациент" }] }, cookie);
  answers.push(words([["Проходите,", 1], ["присаживайтесь.", 1], ["Что", 1], ["беспокоит?", 1], ["Давайте", 1], ["посмотрим.", 1]]));
  await audio(`/api/visits/${v3.id}/asr`, "doctor", cookie);
  answers.push(words("Назначаю вам амоксициллин по 500 мг 3 раза в день, оформляю больничный, приходите через неделю, давайте.".split(" ").map((w) => [w, 0] as [string, number])));
  const back = (await audio(`/api/visits/${v3.id}/asr`, "doctor", cookie)).body;
  const view3 = await (await fetch(`${base}/api/visits/${v3.id}`, { headers: { Cookie: cookie } })).json();
  check("a line the doctor fixed by hand keeps its role when the voice's role changes later",
    back.relabeled.length >= 1 && view3.lines[0].speaker === "Пациент" && view3.lines[2].speaker === "Врач" && !back.relabeled.some((x: { id: number }) => x.id === l1.id));
}
// Закрываем соединения и ждём сервер: process.exit() во время закрытия роняет libuv на Windows.
server.closeAllConnections();
await new Promise<void>((r) => server.close(() => r()));
process.exitCode = bad ? 1 : 0;
