import http from "node:http";
import https from "node:https";
import { createStatic } from "./static";
import { existsSync, readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { createHandler, type UserRecord } from "./app";
import { LoginThrottle, SessionStore, TokenStore, hashPassword } from "./auth";
import { parseLines, verifyChain } from "./audit";
import { DEFAULT_ORIGINS } from "./guards";
import { extractDraft } from "./llm";
import { DemoSigner } from "./signer";
import { engineFromEnv } from "./asr/engine";
import { parseKeyring } from "./db/crypto";
import { openFromEnv } from "./db/db";
import { migrate } from "./db/migrate";
import { PgVisitStore } from "./db/visit-store";
import { AuditWriter, importAudit, loadAudit } from "./db/audit-store";
import { importUsers, loadUsers, saveUser } from "./db/user-store";
import { notifierFromEnv } from "./notify";
import { createHash } from "node:crypto";

const USERS_FILE = "data/users.json";
const AUDIT_FILE = "data/audit.log";


// Ключ читается из переменной окружения ANTHROPIC_API_KEY (файл .env, не коммитится).
const client = new Anthropic();
const asr = engineFromEnv(process.env); // падает при небезопасном ASR_URL: аудио не должно уходить за пределы клиники
console.log(asr ? `Распознавание речи: ${asr.name}` : "Распознавание речи не настроено (ASR_URL)");

// База: DATABASE_URL (сервер PostgreSQL) или встроенная в папке data/db. Медицинский текст шифруется ключом DATA_KEYS (npm run db:setup).
const db = await openFromEnv(process.env);
const applied = await migrate(db);
if (applied.length) console.log("Применены миграции базы:", applied.join(", "));
console.log(`База данных: ${db.engine}`);

// Журнал аудита лежит в таблице, которая только дописывается. Прежний файл data/audit.log один раз переносится в неё.
let audit = await loadAudit(db);
if (audit.length === 0 && existsSync(AUDIT_FILE)) {
  const n = await importAudit(db, parseLines(readFileSync(AUDIT_FILE, "utf-8")));
  console.log(`Журнал аудита перенесён из ${AUDIT_FILE} в базу: ${n} записей (файл оставлен как есть).`);
  audit = await loadAudit(db);
}
const chainCheck = verifyChain(audit);
if (!chainCheck.ok) {
  console.error(`Журнал аудита в базе нарушен (запись ${chainCheck.brokenAt}): ${chainCheck.reason}. Сервер не запущен.`);
  process.exit(1);
}
const auditWriter = new AuditWriter(db);

// Учётные записи лежат в таблице users (секреты второго фактора зашифрованы). Прежний файл data/users.json один раз переносится в неё.
const ring = parseKeyring(process.env.DATA_KEYS);
let users = await loadUsers(db, ring);
if (users.length === 0) {
  if (!existsSync(USERS_FILE)) {
    console.error("Нет пользователей. Чистая установка: npm run admin:create -- --username admin1 (docs/INSTALL_WINDOWS.md). Разработка: npm run seed (data/users.json перенесётся в базу при запуске).");
    process.exit(1);
  }
  const n = await importUsers(db, ring, JSON.parse(readFileSync(USERS_FILE, "utf-8")) as UserRecord[]);
  console.log(`Пользователи перенесены из ${USERS_FILE} в базу: ${n} (файл оставлен как есть; после проверки его лучше убрать, в нём хэши паролей и секреты).`);
  users = await loadUsers(db, ring);
}

// Работа в интернете (шаг 3.7, docs/DEPLOY.md): PUBLIC_ORIGIN — адрес сайта, например https://medsync.example.kg.
// Сервер слушает только 127.0.0.1, снаружи к нему ходит обратный прокси (deploy/Caddyfile), он же даёт https.
const publicOrigin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN) : null;

// Установка в клинике без прокси (шаг 4.2, docs/INSTALL_WINDOWS.md): сервер сам даёт https (TLS_CERT_FILE, TLS_KEY_FILE)
// и сам отдаёт файлы приложения (STATIC_DIR). Без сертификата сервер в сеть не выходит: только 127.0.0.1.
const listenHost = process.env.LISTEN_HOST ?? "127.0.0.1";
const listenPort = Number(process.env.LISTEN_PORT ?? 8787);
const tls = process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE ? { cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) } : null;
const loopback = ["127.0.0.1", "::1", "localhost"].includes(listenHost);
if (!loopback && !tls) { console.error("Сервер слушает сеть без https. Задайте TLS_CERT_FILE и TLS_KEY_FILE (docs/INSTALL_WINDOWS.md) или LISTEN_HOST=127.0.0.1 за прокси."); process.exit(1); }
if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) { console.error("Неверный LISTEN_PORT"); process.exit(1); }
const serveStatic = process.env.STATIC_DIR ? createStatic(process.env.STATIC_DIR, tls !== null) : null;
if (process.env.STATIC_DIR && !existsSync(process.env.STATIC_DIR + "/index.html")) { console.error(`В STATIC_DIR (${process.env.STATIC_DIR}) нет index.html: сначала npm run build`); process.exit(1); }
if (publicOrigin && publicOrigin.protocol !== "https:") { console.error("PUBLIC_ORIGIN должен начинаться с https://"); process.exit(1); }
const onAlert = notifierFromEnv(process.env); // проверяет адреса и формат при запуске
if (publicOrigin) console.log(`Публичный адрес: ${publicOrigin.origin}. Тревоги ${onAlert ? "отправляются" : "НЕ отправляются (не задан ALERT_WEBHOOK_URL или ALERT_TELEGRAM_*)"}.`);

const handler = createHandler({
  users,
  sessions: new SessionStore(),
  visits: new PgVisitStore(db, ring),
  tokens: new TokenStore(),
  appOrigins: process.env.APP_ORIGINS?.split(",").map((o) => o.trim()).filter(Boolean) ?? [],
  throttle: new LoginThrottle(),
  signer: new DemoSigner(process.env.SIGNING_DEMO_KEY),
  audit,
  asr,
  persistAudit: auditWriter.write,
  persistUser: (u) => saveUser(db, ring, u),
  dbCheck: async () => { await db.query("SELECT 1"); },
  extract: (docTitle, sectionTitles, lines) => {
    if (!process.env.ANTHROPIC_API_KEY)
      throw new Error("Не задан ANTHROPIC_API_KEY. Создайте файл .env (см. README) и перезапустите сервер.");
    return extractDraft(client, docTitle, sectionTitles, lines);
  },
  allowedOrigins: [...(process.env.ALLOWED_ORIGINS?.split(",").map((o) => o.trim()) ?? DEFAULT_ORIGINS), ...(publicOrigin ? [publicOrigin.origin] : [])],
  ...(publicOrigin ? { allowedHosts: [publicOrigin.host, `127.0.0.1:${listenPort}`, `localhost:${listenPort}`] } : {}),
  // За прокси на этом же компьютере адрес клиента берётся из X-Forwarded-For; когда сервер сам принимает https — нет.
  trustProxy: process.env.TRUST_PROXY === "1" || (publicOrigin !== null && tls === null),
  hsts: publicOrigin !== null,
  ipKey: createHash("sha256").update(`ip-tag:${process.env.DATA_KEYS ?? ""}`).digest("hex"),
  ...(onAlert ? { onAlert } : {}),
  // Реквизиты для печатных документов (шаг 4.4). Без них в шапке будет «Клиника (демо)».
  ...(process.env.CLINIC_NAME ? { clinic: { name: process.env.CLINIC_NAME.slice(0, 200), ...(process.env.CLINIC_ADDRESS ? { address: process.env.CLINIC_ADDRESS.slice(0, 300) } : {}), ...(process.env.CLINIC_PHONE ? { phone: process.env.CLINIC_PHONE.slice(0, 50) } : {}) } } : {}),
  secureCookie: process.env.NODE_ENV === "production" || publicOrigin !== null,
  dummyHash: await hashPassword("dummy-password-for-timing"),
});

const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
  if (serveStatic && serveStatic(req, res)) return;
  handler(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Ошибка сервера" }));
  });
};
const server = tls ? https.createServer({ ...tls, minVersion: "TLSv1.2" }, onRequest) : http.createServer(onRequest);
server.requestTimeout = 120_000; // распознавание длинного сегмента
server.headersTimeout = 15_000; // медленная отправка заголовков (slowloris) обрывается быстро
server.keepAliveTimeout = 5_000;
server.maxConnections = 1000;
server.listen(listenPort, listenHost, () => console.log(`MedSync ${serveStatic ? "(приложение и API)" : "API"} на ${tls ? "https" : "http"}://${listenHost}:${listenPort}`));
