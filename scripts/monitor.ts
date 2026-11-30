// Наблюдение за сервером MedSync (шаг 4.5). Запускается Планировщиком каждые 5 минут на самом сервере:
//   node --env-file=C:\MedSync\config\medsync.env node_modules\tsx\dist\cli.mjs scripts\monitor.ts --root C:\MedSync
//
// Проверяет: отвечает ли сервер (/api/health), база, журнал аудита, распознавание речи, место на диске, срок сертификата,
// давность резервной копии по расписанию (BACKUP_DIR). О новой проблеме и о её исчезновении сообщает через ALERT_WEBHOOK_URL / ALERT_TELEGRAM_*
// (без данных пациентов). Повторно об одной и той же проблеме не пишет; раз в сутки напоминает, если она не ушла.
import { existsSync, readdirSync, readFileSync, statSync, statfsSync, writeFileSync } from "node:fs";
import https from "node:https";
import http from "node:http";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import { notifierFromEnv } from "../server/notify";

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const root = arg("--root") ?? "C:\\MedSync";
const port = process.env.LISTEN_PORT ?? "443";
const url = arg("--url") ?? `https://127.0.0.1:${port}`;
const certFile = process.env.TLS_CERT_FILE ?? join(root, "certs", "server.crt");
const caFile = join(root, "certs", "rootCA.crt");
const certName = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).hostname : undefined;
const stateFile = arg("--state") ?? join(root, "logs", "monitor-state.json");
const REMIND_MS = 24 * 3_600_000;

export interface Problem { key: string; text: string }

function health(): Promise<{ status: number; body: { status?: string; checks?: Record<string, string> } | null }> {
  const u = new URL("/api/health", url);
  const mod = u.protocol === "https:" ? https : http;
  const ca = existsSync(caFile) ? readFileSync(caFile) : undefined;
  return new Promise((resolve) => {
    const req = mod.get(u, { ca, timeout: 10_000, ...(certName ? { checkServerIdentity: (_h: string, c: tls.PeerCertificate) => tls.checkServerIdentity(certName, c) } : {}) }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => { try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(b) }); } catch { resolve({ status: res.statusCode ?? 0, body: null }); } });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve({ status: 0, body: null }));
  });
}

const problems: Problem[] = [];
const h = await health();
if (h.status === 0) problems.push({ key: "server", text: "Сервер MedSync не отвечает" });
else if (h.body?.status === "down") problems.push({ key: "server", text: `Сервер MedSync остановлен (база: ${h.body.checks?.db}, журнал аудита: ${h.body.checks?.audit})` });
else if (h.status !== 200) problems.push({ key: "server", text: `Сервер MedSync отвечает с ошибкой ${h.status}` });
if (h.body?.checks?.speech === "failing") problems.push({ key: "speech", text: "Распознавание речи не работает (последняя попытка не удалась): врачи оформляют документы вручную" });

try {
  const fsInfo = statfsSync(root);
  const free = fsInfo.bavail * fsInfo.bsize;
  const total = fsInfo.blocks * fsInfo.bsize;
  if (free < 5 * 1024 ** 3 || free / total < 0.1) problems.push({ key: "disk", text: `Мало места на диске: свободно ${(free / 1024 ** 3).toFixed(1)} ГБ` });
} catch { /* папки нет — проверка недоступна */ }

if (existsSync(certFile)) {
  const days = Math.floor((Date.parse(new X509Certificate(readFileSync(certFile)).validTo) - Date.now()) / 86_400_000);
  if (days < 30) problems.push({ key: "cert", text: `Сертификат сервера истекает через ${days} дн. (docs/INSTALL_WINDOWS.md, раздел 6.3)` });
}

// Резервные копии по расписанию делает сам сервер в BACKUP_DIR (файлы medsync-backup-ГГГГММДД-ЧЧММССZ.json, время UTC; старые имена без Z тоже).
// Снимки перед обновлением (db-before-*) сюда не считаются: они не заменяют регулярные копии.
const backupDir = process.env.BACKUP_DIR?.trim();
if (!backupDir) problems.push({ key: "backup", text: "Резервные копии по расписанию выключены: не задан BACKUP_DIR" });
else {
  const every = Number(process.env.BACKUP_EVERY_MINUTES ?? 60);
  const copies = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => /^medsync-backup-\d{8}-\d{6}Z?\.json$/.test(f)) : [];
  const newest = copies.map((f) => statSync(join(backupDir, f)).mtimeMs).sort((a, b) => b - a)[0];
  const hours = newest ? (Date.now() - newest) / 3_600_000 : Infinity;
  // Тревога, если копии нет дольше трёх интервалов (но не раньше чем через 3 часа).
  if (hours * 60 > Math.max(3 * every, 180)) problems.push({ key: "backup", text: newest ? `Свежей резервной копии нет уже ${Math.floor(hours)} ч` : "Резервных копий по расписанию ещё нет" });
}

// Вторая копия на другом устройстве (OFFSITE_DIR, задание «MedSync offsite copy» раз в сутки).
const offsite = process.env.OFFSITE_DIR?.trim();
if (offsite) {
  let copies: string[] | null = null;
  try { copies = readdirSync(offsite).filter((f) => /^medsync-backup-\d{8}-\d{6}Z?\.json$/.test(f)); } catch { /* устройство не подключено или сеть недоступна */ }
  if (copies === null) problems.push({ key: "offsite", text: `Второе устройство для копий недоступно: ${offsite}` });
  else {
    const newest = copies.map((f) => statSync(join(offsite, f)).mtimeMs).sort((a, b) => b - a)[0];
    const hours = newest ? (Date.now() - newest) / 3_600_000 : Infinity;
    if (hours > 36) problems.push({ key: "offsite", text: newest ? `На втором устройстве нет свежей копии уже ${Math.floor(hours)} ч` : "На втором устройстве ещё нет ни одной копии" });
  }
}

// Сравнение с прошлым запуском: сообщаем только о новом, об исчезнувшем и раз в сутки о затянувшемся.
type State = Record<string, { since: number; told: number }>;
let prev: State = {};
try { prev = JSON.parse(readFileSync(stateFile, "utf-8")) as State; } catch { /* первый запуск */ }
const now = Date.now();
const next: State = {};
const messages: string[] = [];
for (const p of problems) {
  const was = prev[p.key];
  if (!was) { messages.push(`ПРОБЛЕМА: ${p.text}`); next[p.key] = { since: now, told: now }; }
  else if (now - was.told > REMIND_MS) { messages.push(`ВСЁ ЕЩЁ: ${p.text} (с ${new Date(was.since).toLocaleString("ru-RU")})`); next[p.key] = { since: was.since, told: now }; }
  else next[p.key] = was;
}
const FIXED: Record<string, string> = {
  server: "сервер MedSync снова отвечает",
  speech: "распознавание речи снова работает",
  disk: "места на диске снова достаточно",
  cert: "сертификат сервера обновлён",
  backup: "резервные копии по расписанию снова свежие",
  offsite: "копии на втором устройстве снова свежие",
};
for (const key of Object.keys(prev)) if (!next[key]) messages.push(`ИСПРАВЛЕНО: ${FIXED[key] ?? key}`);
try { writeFileSync(stateFile, JSON.stringify(next)); } catch (e) { console.error("Не удалось записать состояние:", e instanceof Error ? e.message : e); }

const stamp = new Date().toISOString();
console.log(`${stamp} ${problems.length ? problems.map((p) => p.key).join(",") : "ok"}`);
const notify = notifierFromEnv(process.env);
for (const m of messages) {
  console.log(`${stamp} ${m}`);
  notify?.({ rule: "monitor", key: "MedSync", count: 1, message: m });
}
if (messages.length && !notify) console.log(`${stamp} Тревоги не отправлены: не задан ALERT_WEBHOOK_URL или ALERT_TELEGRAM_*`);
await new Promise((r) => setTimeout(r, messages.length && notify ? Number(process.env.MONITOR_SEND_WAIT_MS ?? 6000) : 0)); // дать отправке завершиться
process.exitCode = problems.some((p) => p.key === "server") ? 1 : 0;
