// Роли без различения голосов (раздел 15): по словам и очерёдности во время записи, проверка моделью перед документом.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler, type UserRecord } from "./app";
import { LoginThrottle, SessionStore, TokenStore, hashPassword, newTotpSecret, totpAt } from "./auth";
import { DemoSigner } from "./signer";
import type { AsrEngine } from "./asr/engine";
import { buildRolesPrompt, roleChanges, sanitizeRoles, wordRole } from "./roles";
import type { Line } from "../src/data/script";

let bad = 0;
const check = (name: string, ok: boolean) => { console.log(ok ? "ok " : "BAD", name); if (!ok) bad++; };

// ---- по словам и очерёдности ----
check("clear doctor words → doctor, clear patient words → patient", wordRole("Добрый день. На что жалуетесь?", "Пациент") === "Врач" && wordRole("У меня болит горло.", "Пациент") === "Пациент");
check("a neutral line goes to the other person than the line before", wordRole("Где именно?", "Пациент") === "Врач" && wordRole("Сухой.", "Врач") === "Пациент");
check("the first neutral line is the doctor's", wordRole("Здравствуйте", undefined) === "Врач" || wordRole("Ну", undefined) === "Врач");

// ---- ответ модели ----
const L = (id: number, speaker: Line["speaker"], text: string): Line => ({ id, speaker, text });
const lines = [L(1, "Врач", "Что беспокоит?"), L(2, "Врач", "Болит горло."), L(3, "Пациент", "Откройте рот.")];
check("the model sees the lines without the program's role labels", !buildRolesPrompt(lines).includes("Врач") && !buildRolesPrompt(lines).includes("Пациент") && buildRolesPrompt(lines).includes("#2: Болит горло."));
const m = sanitizeRoles({ roles: [{ id: 2, speaker: "Пациент" }, { id: 2, speaker: "Врач" }, { id: 9, speaker: "Врач" }, { id: 3, speaker: "Медсестра" }, { id: "1", speaker: "Врач" }, { id: 3, speaker: "Врач" }] }, lines);
check("model answer is checked: real line numbers, two roles only, first answer per line", m.get(2) === "Пациент" && m.get(3) === "Врач" && !m.has(9) && !m.has(1) && m.size === 2);
check("a malformed answer is an error", (() => { try { sanitizeRoles({ nope: 1 }, lines); return false; } catch { return true; } })());
check("only lines whose role differs, and not the ones the doctor fixed, are changed", JSON.stringify(roleChanges(lines, m, new Set([3]))) === JSON.stringify([{ id: 2, speaker: "Пациент" }]));

// ---- через весь сервер ----
const secret = newTotpSecret();
const pw = "test-password-123";
const hash = await hashPassword(pw);
const users: UserRecord[] = [{ id: "doc1", username: "doc1", name: "doc1", role: "doctor", passwordHash: hash, totpSecret: secret, assignedPatients: ["p1", "p2"] }];
const phrases: string[] = [];
const asr: AsrEngine = { name: "fake", kind: "test", transcribe: async () => ({ text: phrases.shift() ?? "" }) };
let modelRoles: Map<number, Line["speaker"]> | Error = new Map();
let rolesSeen: Line[] = [];
let extractSaw: Line[] = [];
const server = http.createServer();
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
const handler = createHandler({
  users, asr, rolesFromWords: true,
  assignRoles: async (ls) => { rolesSeen = ls.map((l) => ({ ...l })); if (modelRoles instanceof Error) throw modelRoles; return modelRoles; },
  ipLimitPerMinute: 100_000, loginLimitPerMinute: 1000, sessions: new SessionStore(), tokens: new TokenStore(),
  throttle: new LoginThrottle(5, 60_000), signer: new DemoSigner("k"), audit: [], persistAudit: async () => undefined, persistUser: async () => undefined,
  extract: async (_t, titles, ls) => { extractSaw = ls.map((l) => ({ ...l })); return [{ title: titles[0], statements: [{ text: "Жалобы на боль в горле.", sourceIds: [ls[1]?.id ?? 1] }] }]; },
  allowedOrigins: ["http://localhost:5173"], allowedHosts: [`127.0.0.1:${port}`], secureCookie: false, dummyHash: hash,
});
server.on("request", (req, res) => { handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end("{}"); }); });
const base = `http://127.0.0.1:${port}`;
const H = (cookie: string, extra: Record<string, string> = {}) => ({ "X-Requested-With": "medsync", Cookie: cookie, ...extra });
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "medsync" }, body: JSON.stringify({ username: "doc1", password: pw, code: totpAt(secret, Date.now()) }) });
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
const post = async (path: string, body: unknown) => { const r = await fetch(base + path, { method: "POST", headers: H(cookie, { "Content-Type": "application/json" }), body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const pcm = Int16Array.from({ length: 16000 }, (_, i) => Math.round(Math.sin(i / 8) * 8000));
const say = async (id: string, text: string, sw: "doctor" | "patient" = "doctor") => {
  phrases.push(text);
  const r = await fetch(`${base}/api/visits/${id}/asr`, { method: "POST", headers: H(cookie, { "Content-Type": "application/octet-stream", "X-Sample-Rate": "16000", "X-Speaker": sw }), body: new Uint8Array(pcm.buffer) });
  return (await r.json()).line as Line;
};
const me = await (await fetch(base + "/api/me", { headers: { Cookie: cookie } })).json();
check("/api/me says roles come from the words", me.speakers === "words");

const v = (await post("/api/visits", { patientId: "p1", docType: "osmotr" })).body;
const l1 = await say(v.id, "Здравствуйте. Что вас беспокоит?", "patient");
const l2 = await say(v.id, "Горло болит, и температура.");
const l3 = await say(v.id, "Где именно?");
const l4 = await say(v.id, "Сухой.");
check("while recording, roles come from words and turn-taking, not the switch", l1.speaker === "Врач" && l2.speaker === "Пациент" && l3.speaker === "Врач" && l4.speaker === "Пациент");
await post(`/api/visits/${v.id}/lines`, { ops: [{ op: "speaker", id: l4.id, speaker: "Врач" }] }); // врач поправил строку сам
modelRoles = new Map([[l1.id, "Врач"], [l2.id, "Пациент"], [l3.id, "Пациент"], [l4.id, "Пациент"]]);
const ex = await post(`/api/visits/${v.id}/extract`, {});
check("before drafting, the model's roles are applied and the draft is made from them", ex.status === 200 && ex.body.lines.find((l: Line) => l.id === l3.id).speaker === "Пациент" && extractSaw.find((l) => l.id === l3.id)?.speaker === "Пациент");
check("a line the doctor fixed by hand is not changed by the model", ex.body.lines.find((l: Line) => l.id === l4.id).speaker === "Врач");
check("the model's change is in the edit history as «auto:model»", ex.body.lineLog.some((c: { op: string; actor: string; lineId: number }) => c.op === "speaker" && c.actor === "auto:model" && c.lineId === l3.id));
check("the model is given all lines", rolesSeen.length === 4);

const v2 = (await post("/api/visits", { patientId: "p2", docType: "osmotr" })).body;
await say(v2.id, "Что беспокоит?");
modelRoles = new Error("model down");
const ex2 = await post(`/api/visits/${v2.id}/extract`, {});
check("if the role check fails, the document is still drafted with the roles as they were", ex2.status === 200 && ex2.body.sections.length === 1 && ex2.body.lines[0].speaker === "Врач");

server.closeAllConnections();
await new Promise<void>((r) => server.close(() => r()));
process.exitCode = bad ? 1 : 0;
