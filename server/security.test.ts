// Шаг 6.2: систематические проверки безопасности API.
//  1. Матрица доступа: каждая роль × каждая точка API (кто должен получить отказ, а кто нет).
//  2. Чужие данные (IDOR): чужой приём, чужой пациент, чужие действия над приёмом.
//  3. Сессии и повтор: истечение по бездействию и по сроку, выход, повтор токена, смешение cookie и токена, CSRF, Host.
//  4. Перебор входных данных (fuzzing) для всех POST-точек, звука и адресов: никогда не 5xx, сервер жив, журнал цел.
// Генератор случайных данных с постоянным зерном: прогон повторяется один в один.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler, type UserRecord } from "./app";
import { LoginThrottle, SessionStore, TokenStore, hashPassword, newTotpSecret, totpAt } from "./auth";
import { verifyChain, type AuditRecord } from "./audit";
import { patients } from "./patients";
import { DemoSigner } from "./signer";
import type { AsrEngine } from "./asr/engine";

const t: [string, boolean][] = [];
const check = (n: string, ok: boolean) => t.push([n, ok]);

// ---- сервер с управляемыми часами ----
let clock = Date.parse("2026-11-30T05:00:00Z"); // 11:00 в Бишкеке, рабочее время
const pw = "security-test-password-1";
const hash = await hashPassword(pw);
const sec = { a: newTotpSecret(), b: newTotpSecret(), adm: newTotpSecret(), aud: newTotpSecret(), setup: newTotpSecret(), off: newTotpSecret() };
const mk = (id: string, role: UserRecord["role"], secret: string, assigned: string[], extra: Partial<UserRecord> = {}): UserRecord => ({ id, username: id, name: id, role, passwordHash: hash, totpSecret: secret, assignedPatients: assigned, ...extra });
const users: UserRecord[] = [
  mk("docA", "doctor", sec.a, ["p1", "p2"]),
  mk("docB", "doctor", sec.b, ["p3"]),
  mk("adm", "admin", sec.adm, []),
  mk("aud", "auditor", sec.aud, []),
  mk("fresh", "doctor", sec.setup, ["p4"], { setup: "password" }),
  mk("gone", "doctor", sec.off, ["p4"], { disabled: true }),
];
const audit: AuditRecord[] = [];
const fakeAsr: AsrEngine = { name: "fake", transcribe: async () => ({ text: "Температура тридцать семь и восемь." }) };
const server = http.createServer();
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
const host = `127.0.0.1:${port}`;
const handler = createHandler({
  users, asr: fakeAsr, ipLimitPerMinute: 1_000_000, loginLimitPerMinute: 100_000,
  sessions: new SessionStore(), tokens: new TokenStore(), appOrigins: ["https://localhost"], throttle: new LoginThrottle(1000, 60_000),
  signer: new DemoSigner("k"), audit, persistAudit: () => {},
  extract: async (_t, _s, lines) => [{ title: "Жалобы", statements: [{ text: "Боль в горле.", sourceIds: [lines[0]?.id ?? 1] }] }],
  allowedOrigins: ["http://localhost:5173"], allowedHosts: [host], secureCookie: false, dummyHash: hash, now: () => clock,
});
let crashed = 0;
const errors: string[] = [];
server.on("request", (req, res) => {
  handler(req, res).catch((e) => { crashed++; errors.push(String(e)); if (!res.headersSent) res.writeHead(500); res.end("{}"); });
});

interface Res { status: number; text: string; body: any; setCookie?: string }
interface Opt { body?: unknown; raw?: Buffer | string; cookie?: string; bearer?: string; origin?: string; xrw?: boolean; ct?: string; host?: string; rate?: string; speaker?: string }
function call(method: string, path: string, o: Opt = {}): Promise<Res> {
  const payload = o.raw !== undefined ? (typeof o.raw === "string" ? Buffer.from(o.raw) : o.raw) : o.body !== undefined ? Buffer.from(JSON.stringify(o.body)) : undefined;
  const headers: Record<string, string> = { Host: o.host ?? host };
  if (payload) { headers["Content-Type"] = o.ct ?? (o.raw instanceof Buffer ? "application/octet-stream" : "application/json"); headers["Content-Length"] = String(payload.length); }
  if (method === "POST" && o.xrw !== false) headers["X-Requested-With"] = "medsync";
  if (o.cookie) headers.Cookie = o.cookie;
  if (o.bearer) headers.Authorization = `Bearer ${o.bearer}`;
  if (o.origin) headers.Origin = o.origin;
  if (o.rate) headers["X-Sample-Rate"] = o.rate;
  if (o.speaker) headers["X-Speaker"] = o.speaker;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        let body: any = null; try { body = JSON.parse(text); } catch { /* не JSON */ }
        const sc = res.headers["set-cookie"];
        resolve({ status: res.statusCode ?? 0, text, body, setCookie: Array.isArray(sc) ? sc[0] : sc });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}
async function login(id: string, secret: string): Promise<string> {
  const r = await call("POST", "/api/login", { body: { username: id, password: pw, code: totpAt(secret, clock) } });
  if (r.status !== 200 || !r.setCookie) throw new Error(`login ${id}: ${r.status}`);
  return r.setCookie.split(";")[0];
}
async function appLogin(id: string, secret: string) {
  const r = await call("POST", "/api/login", { origin: "https://localhost", body: { username: id, password: pw, code: totpAt(secret, clock), client: "app" } });
  if (r.status !== 200) throw new Error(`app login ${id}: ${r.status}`);
  return r.body as { accessToken: string; refreshToken: string };
}
const pcm = (seconds: number) => Buffer.from(Int16Array.from({ length: Math.round(seconds * 16000) }, (_, i) => Math.round(Math.sin(i / 8) * 8000)).buffer);
const DENIED = new Set([401, 403, 404]);

// ---- подготовка: сессии всех ролей и приёмы ----
const A = await login("docA", sec.a);
const B = await login("docB", sec.b);
const ADM = await login("adm", sec.adm);
const AUD = await login("aud", sec.aud);
const FRESH = await login("fresh", sec.setup);
const newVisit = async (cookie: string, patientId: string) => {
  const v = (await call("POST", "/api/visits", { cookie, body: { patientId, docType: "osmotr" } })).body;
  await call("POST", `/api/visits/${v.id}/transcript`, { cookie, body: { lines: [{ id: 1, speaker: "Пациент", text: "Болит горло." }] } });
  return v.id as string;
};
const visitA = await newVisit(A, "p1");
const visitB = await newVisit(B, "p3");

// ---- 1. матрица доступа ----
type Role = "anon" | "doctorA" | "doctorB" | "admin" | "auditor" | "setupPending";
const cookieOf: Record<Role, string | undefined> = { anon: undefined, doctorA: A, doctorB: B, admin: ADM, auditor: AUD, setupPending: FRESH };
interface Ep { name: string; method: "GET" | "POST"; path: string; body?: unknown; audio?: boolean; allowed: Role[] }
const doctors: Role[] = ["doctorA", "doctorB"];
const endpoints: Ep[] = [
  { name: "me", method: "GET", path: "/api/me", allowed: ["doctorA", "doctorB", "admin", "auditor", "setupPending"] },
  { name: "patients", method: "GET", path: "/api/patients", allowed: doctors },
  { name: "history", method: "GET", path: "/api/visits", allowed: doctors },
  { name: "create visit (own patient p1)", method: "POST", path: "/api/visits", body: { patientId: "p1", docType: "osmotr" }, allowed: ["doctorA"] },
  { name: "read visit A", method: "GET", path: `/api/visits/${visitA}`, allowed: ["doctorA"] },
  { name: "transcript of visit A", method: "POST", path: `/api/visits/${visitA}/transcript`, body: { lines: [{ id: 1, speaker: "Пациент", text: "Болит горло." }] }, allowed: ["doctorA"] },
  { name: "line edits of visit A", method: "POST", path: `/api/visits/${visitA}/lines`, body: { ops: [{ op: "edit", id: 1, text: "Болит горло." }] }, allowed: ["doctorA"] },
  { name: "draft of visit A", method: "POST", path: `/api/visits/${visitA}/extract`, body: {}, allowed: ["doctorA"] },
  { name: "decisions on visit A", method: "POST", path: `/api/visits/${visitA}/decisions`, body: { changes: [{ key: "0-0", action: "kept" }] }, allowed: ["doctorA"] },
  { name: "prescriptions on visit A", method: "POST", path: `/api/visits/${visitA}/prescriptions`, body: { items: [] }, allowed: ["doctorA"] },
  { name: "speech into visit A", method: "POST", path: `/api/visits/${visitA}/asr`, audio: true, allowed: ["doctorA"] },
  { name: "speech recognition", method: "POST", path: "/api/asr", audio: true, allowed: doctors },
  { name: "emergency access list", method: "GET", path: "/api/breakglass", allowed: doctors },
  { name: "admin: user list", method: "GET", path: "/api/admin/users", allowed: ["admin"] },
  { name: "admin: create user", method: "POST", path: "/api/admin/users", body: { username: "x", name: "", role: "doctor" }, allowed: ["admin"] },
  { name: "admin: block user", method: "POST", path: "/api/admin/users/gone/disable", body: {}, allowed: ["admin"] }, // «gone» уже заблокирован: повтор безвреден
  { name: "audit: verify chain", method: "GET", path: "/api/audit/verify", allowed: ["auditor"] },
  { name: "audit: alerts", method: "GET", path: "/api/audit/alerts", allowed: ["auditor"] },
  { name: "audit: transcript edits", method: "GET", path: "/api/audit/edits", allowed: ["auditor"] },
  { name: "audit: edits of visit A", method: "GET", path: `/api/audit/edits/${visitA}`, allowed: ["auditor"] },
];
const roles: Role[] = ["anon", "doctorA", "doctorB", "admin", "auditor", "setupPending"];
const wrong: string[] = [];
let cells = 0;
for (const ep of endpoints) {
  for (const role of roles) {
    const o: Opt = { cookie: cookieOf[role] };
    if (ep.audio) Object.assign(o, { raw: pcm(1.5), rate: "16000", speaker: "doctor" });
    else if (ep.body !== undefined) o.body = ep.body;
    const r = await call(ep.method, ep.path, o);
    cells++;
    const shouldAllow = ep.allowed.includes(role);
    const denied = DENIED.has(r.status);
    if (shouldAllow === denied || r.status >= 500) wrong.push(`${role} → ${ep.name}: ${r.status}`);
    if (role === "anon" && r.status !== 401) wrong.push(`anon → ${ep.name}: ${r.status} (ожидалось 401)`);
  }
}
check(`access matrix: ${cells} role × endpoint pairs, every one allowed or refused as intended`, wrong.length === 0);
if (wrong.length) console.error("  несоответствия:", wrong.join("; "));

// ---- 2. чужие данные (IDOR) ----
const foreign = await Promise.all(["", "/transcript", "/lines", "/extract", "/decisions", "/prescriptions", "/sign"].map((a) =>
  call(a ? "POST" : "GET", `/api/visits/${visitB}${a}`, { cookie: A, body: a ? {} : undefined })));
check("doctor A gets 404 on every action of doctor B's visit (indistinguishable from a missing one)", foreign.every((r) => r.status === 404));
const missing = await call("GET", `/api/visits/${"f".repeat(32)}`, { cookie: A });
check("same answer for a visit that does not exist", missing.status === 404 && missing.text === foreign[0].text);
check("doctor A cannot start a visit for doctor B's patient", (await call("POST", "/api/visits", { cookie: A, body: { patientId: "p3", docType: "osmotr" } })).status === 403);
check("doctor A's patient list and history hold nothing of doctor B", await (async () => {
  const p = await call("GET", "/api/patients", { cookie: A });
  const h = await call("GET", "/api/visits", { cookie: A });
  return !p.text.includes("p3") && !h.text.includes(visitB) && !p.text.includes(patients.find((x) => x.id === "p3")!.name);
})());
check("admin and auditor see no visit, transcript or patient text", await (async () => {
  const texts = [await call("GET", `/api/visits/${visitA}`, { cookie: ADM }), await call("GET", `/api/visits/${visitA}`, { cookie: AUD }), await call("GET", "/api/audit/edits", { cookie: AUD }), await call("GET", "/api/admin/users", { cookie: ADM })].map((r) => r.text).join(" ");
  return !texts.includes("Болит горло") && !texts.includes(patients[0].name) && !texts.includes(patients[0].pin);
})());
check("an id with extra characters or path tricks is not a visit", (await Promise.all([`/api/visits/${visitA}x`, `/api/visits/${visitA}/../${visitB}`, `/api/visits/${visitA.toUpperCase()}`, `/api/visits/${visitA}%2F..%2F${visitB}`].map((p) => call("GET", p, { cookie: A })))).every((r) => r.status === 404));

// ---- 3. сессии, повтор, смешение способов входа ----
const C1 = await login("docA", sec.a);
clock += 14 * 60_000;
check("a browser session survives 14 minutes of inactivity", (await call("GET", "/api/me", { cookie: C1 })).status === 200);
clock += 16 * 60_000;
check("a browser session dies after 15 minutes of inactivity", (await call("GET", "/api/me", { cookie: C1 })).status === 401);
const C2 = await login("docA", sec.a);
let alive = true;
for (let i = 0; i < 49 && alive; i++) { clock += 10 * 60_000; alive = (await call("GET", "/api/me", { cookie: C2 })).status === 200; }
check("an active browser session still ends after 8 hours", !alive);
const C3 = await login("docA", sec.a);
await call("POST", "/api/logout", { cookie: C3, body: {} });
check("a cookie replayed after logout is refused", (await call("GET", "/api/me", { cookie: C3 })).status === 401);
check("a made-up cookie is refused", (await call("GET", "/api/me", { cookie: "medsync_session=" + "A".repeat(43) })).status === 401);

const tok = await appLogin("docA", sec.a);
check("an app access token works with no cookie", (await call("GET", "/api/me", { bearer: tok.accessToken, origin: "https://localhost" })).status === 200);
clock += 6 * 60_000;
check("an access token expires after 5 minutes", (await call("GET", "/api/me", { bearer: tok.accessToken, origin: "https://localhost" })).status === 401);
const tok2 = await appLogin("docA", sec.a);
const ref = await call("POST", "/api/token/refresh", { origin: "https://localhost", body: { refreshToken: tok2.refreshToken } });
const replay = await call("POST", "/api/token/refresh", { origin: "https://localhost", body: { refreshToken: tok2.refreshToken } });
check("a refresh token works once; a replay is refused and kills the whole login", ref.status === 200 && replay.status === 401 && (await call("GET", "/api/me", { bearer: ref.body.accessToken, origin: "https://localhost" })).status === 401);
const tok3 = await appLogin("docA", sec.a);
await call("POST", "/api/logout", { bearer: tok3.accessToken, origin: "https://localhost", body: {} });
check("after app logout neither the access nor the refresh token works", (await call("GET", "/api/me", { bearer: tok3.accessToken, origin: "https://localhost" })).status === 401 && (await call("POST", "/api/token/refresh", { origin: "https://localhost", body: { refreshToken: tok3.refreshToken } })).status === 401);
const C4 = await login("docA", sec.a);
check("cookie and token together are refused", (await call("GET", "/api/me", { cookie: C4, bearer: (await appLogin("docA", sec.a)).accessToken })).status === 400);
check("the app origin cannot use a cookie", (await call("GET", "/api/me", { cookie: C4, origin: "https://localhost" })).status === 401);
check("a web page cannot ask for tokens", (await call("POST", "/api/login", { origin: "http://localhost:5173", body: { username: "docA", password: pw, code: totpAt(sec.a, clock), client: "app" } })).status === 400);
check("a blocked user cannot log in", (await call("POST", "/api/login", { body: { username: "gone", password: pw, code: totpAt(sec.off, clock) } })).status === 401);
check("a one-time code from 2 minutes ago is refused", (await call("POST", "/api/login", { body: { username: "docA", password: pw, code: totpAt(sec.a, clock - 120_000) } })).status === 401);

const csrf = await Promise.all(["/api/visits", "/api/logout", `/api/visits/${visitA}/sign`, "/api/admin/users", "/api/account/password", "/api/breakglass"].map((p) => call("POST", p, { cookie: C4, body: {}, xrw: false })));
check("every state-changing request without X-Requested-With is refused (CSRF)", csrf.every((r) => r.status === 403));
check("a form or text body is refused (no simple cross-site POST)", (await call("POST", "/api/visits", { cookie: C4, raw: "patientId=p1", ct: "application/x-www-form-urlencoded" })).status === 415 && (await call("POST", "/api/visits", { cookie: C4, raw: "{}", ct: "text/plain" })).status === 415);
check("a foreign Origin is refused", (await call("POST", "/api/visits", { cookie: C4, origin: "https://evil.example", body: { patientId: "p1", docType: "osmotr" } })).status === 403);
check("a foreign Host is refused (DNS rebinding)", (await call("GET", "/api/me", { cookie: C4, host: "evil.example" })).status === 403);

// ---- 4. перебор входных данных ----
let seed = 42;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const strs = ["", " ", "a".repeat(5000), "\u0000", "<script>alert(1)</script>", "' OR 1=1 --", "../../etc/passwd", "😀".repeat(50), "\uD800", "Ж".repeat(3000), "${7*7}", "%00", "p1", "osmotr", "kept", "Врач"];
function value(depth: number): unknown {
  const k = rnd();
  if (depth > 3 || k < 0.25) return pick<unknown>([null, true, false, 0, -1, 1e308, -0, NaN, 2 ** 53, 1.5, ...strs]);
  if (k < 0.55) return Array.from({ length: Math.floor(rnd() * 6) }, () => value(depth + 1));
  const o: Record<string, unknown> = {};
  const keys = ["patientId", "docType", "demo", "lines", "ops", "changes", "ack", "items", "id", "text", "speaker", "op", "key", "action", "code", "username", "password", "next", "current", "role", "pin", "reason", "__proto__", "constructor", "prototype", "toString"];
  for (let i = 0; i < 1 + Math.floor(rnd() * 5); i++) o[pick(keys)] = value(depth + 1);
  return o;
}
const posts = [
  "/api/login", "/api/token/refresh", "/api/visits", `/api/visits/${visitA}/transcript`, `/api/visits/${visitA}/lines`, `/api/visits/${visitA}/extract`,
  `/api/visits/${visitA}/decisions`, `/api/visits/${visitA}/prescriptions`, `/api/visits/${visitA}/sign`, "/api/breakglass", "/api/breakglass/end",
  "/api/account/password", "/api/account/totp/start", "/api/account/totp/confirm", "/api/admin/users", "/api/admin/users/docB/assign",
];
const F = await login("docA", sec.a);
const FA = await login("adm", sec.adm);
let fuzzCalls = 0, fuzz5xx = 0, stack = 0, resets = 0;
// Слишком большое тело сервер отклоняет, не дочитав, и закрывает соединение: клиент видит обрыв. Это отказ, а не сбой.
const tryCall = async (m: string, p: string, o: Opt): Promise<Res | null> => {
  try { return await call(m, p, o); } catch (e) { if (/ECONNRESET|EPIPE|socket hang up/.test(String(e))) { resets++; return null; } throw e; }
};
const bad5: string[] = [];
for (const p of posts) {
  const cookie = p.startsWith("/api/admin") ? FA : F;
  const bodies: Opt[] = [
    ...Array.from({ length: 40 }, () => ({ body: value(0) })),
    { raw: "{" }, { raw: "" }, { raw: "null" }, { raw: "[]" }, { raw: "\"x\"" }, { raw: "1e999" }, { raw: Buffer.from([0xff, 0xfe, 0x00, 0x7b]) , ct: "application/json" },
    { raw: '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}' },
    { raw: "[" .repeat(5000) + "]".repeat(5000) },
    { raw: Buffer.alloc(1_100_000, 0x20), ct: "application/json" },
  ];
  for (const o of bodies) {
    const r = await tryCall("POST", p, { ...o, cookie });
    fuzzCalls++;
    if (!r) continue;
    if (r.status >= 500) { fuzz5xx++; if (bad5.length < 5) bad5.push(`${p} → ${r.status}`); }
    if (/\bat .+\.(ts|js):\d+/.test(r.text) || /node:internal/.test(r.text)) stack++;
  }
}
check(`fuzzing ${fuzzCalls} malformed bodies over ${posts.length} POST endpoints: no 5xx`, fuzz5xx === 0);
if (bad5.length) console.error("  5xx:", bad5.join("; "));
check("no stack trace or internal path ever reaches a response", stack === 0);
check("prototype pollution through JSON bodies does not happen", ({} as { polluted?: unknown }).polluted === undefined && (Object.prototype as { polluted?: unknown }).polluted === undefined);

let audio5xx = 0, audioCalls = 0;
for (const len of [0, 1, 2, 3, 15999, 16000 * 0.2, 16000 * 2, 16000 * 30, 16000 * 30 + 1, 16000 * 31, 16000 * 60]) {
  for (const path of ["/api/asr", `/api/visits/${visitA}/asr`]) {
    for (const rate of ["16000", "8000", "", "abc"]) {
      const buf = Buffer.from(Array.from({ length: Math.min(len * 2 + (len % 2), 4_000_000) }, () => Math.floor(rnd() * 256)));
      const r = await tryCall("POST", path, { cookie: F, raw: buf, rate: rate || undefined, speaker: pick(["doctor", "patient", "", "x"]) || undefined });
      audioCalls++;
      if (r && r.status >= 500) audio5xx++;
    }
  }
}
check(`fuzzing ${audioCalls} audio uploads (empty, odd length, too long, wrong rate): no server error`, audio5xx === 0);

let path5xx = 0, pathCalls = 0;
const segs = ["api", "visits", "..", ".", "%2e%2e", "%2F", "%00", "x".repeat(300), visitA, "admin", "users", "audit", "edits", "sign", "%E0%A4%A", "😀", "?a=1", "#x", "\\", "~"];
for (let i = 0; i < 200; i++) {
  const p = "/" + Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(segs)).join("/");
  for (const m of ["GET", "POST"]) {
    let r: Res;
    try { r = await call(m, p.replace(/#.*/, ""), { cookie: F, body: m === "POST" ? {} : undefined }); } catch { continue; }
    pathCalls++;
    if (r.status >= 500) path5xx++;
  }
}
check(`fuzzing ${pathCalls} odd URLs: no 5xx`, path5xx === 0);
check("the handler never threw during the whole run", crashed === 0);
if (errors.length) console.error("  ошибки:", errors.slice(0, 3).join("; "));
check("the server still answers and the audit chain is intact after everything", (await call("GET", "/api/health")).status === 200 && verifyChain(audit).ok);
check("no patient name, PIN or transcript text reached the audit log", (() => { const d = JSON.stringify(audit); return !d.includes("Болит горло") && !patients.some((p) => d.includes(p.name) || d.includes(p.pin)); })());

await new Promise((r) => server.close(r));
let bad = 0;
for (const [n, ok] of t) { if (!ok) { bad++; console.error("FAIL", n); } else if (process.argv.includes("--verbose")) console.log("ok ", n); }
console.log(bad ? `BAD security (${bad}/${t.length})` : `ok security (${t.length})`);
process.exitCode = bad ? 1 : 0;
