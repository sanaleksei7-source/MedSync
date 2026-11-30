// Тесты наблюдения: проблема сообщается один раз, исправление — тоже, тревога уходит на вебхук без лишних данных.
import { execFile } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const t: [string, boolean][] = [];
const check = (n: string, ok: boolean) => t.push([n, ok]);
const root = mkdtempSync(join(tmpdir(), "medsync-monitor-"));
mkdirSync(join(root, "logs"));
mkdirSync(join(root, "backups"));

let mode: "ok" | "down" | "degraded" = "ok";
const hooks: string[] = [];
const srv = http.createServer((req, res) => {
  if (req.url === "/hook") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { hooks.push(JSON.parse(b).text); res.end("{}"); }); return; }
  if (req.url === "/api/health") {
    const body = mode === "down" ? { status: "down", checks: { db: "failing", audit: "ok", speech: "off" } } : { status: mode, checks: { db: "ok", audit: "ok", speech: mode === "degraded" ? "failing" : "ok" } };
    res.writeHead(mode === "down" ? 503 : 200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    return;
  }
  res.writeHead(404).end();
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const port = (srv.address() as AddressInfo).port;

const run = () => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/monitor.ts", "--root", root, "--url", `http://127.0.0.1:${port}`], {
    env: { ...process.env, BACKUP_DIR: join(root, "backups"), ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`, MONITOR_SEND_WAIT_MS: "800", TLS_CERT_FILE: join(root, "none.crt"), PUBLIC_ORIGIN: "" },
  }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout }));
});

const r1 = await run();
check("first run reports the missing scheduled backup once", r1.code === 0 && /ПРОБЛЕМА: Резервных копий по расписанию ещё нет/.test(r1.out));
const r2 = await run();
check("second run stays quiet about the same problem", !/ПРОБЛЕМА|ИСПРАВЛЕНО/.test(r2.out));
mode = "down";
const r3 = await run();
check("a stopped server is reported, with exit code 1", r3.code === 1 && /ПРОБЛЕМА: Сервер MedSync остановлен \(база: failing/.test(r3.out));
mode = "degraded";
const r4 = await run();
check("server back with failing speech: recovery of the server and a speech problem", /ИСПРАВЛЕНО: сервер MedSync снова отвечает/.test(r4.out) && /ПРОБЛЕМА: Распознавание речи не работает/.test(r4.out) && r4.code === 0);
mode = "ok";
const r5 = await run();
check("speech recovery is reported", /ИСПРАВЛЕНО: распознавание речи снова работает/.test(r5.out));
await new Promise<void>((r) => srv.close(() => r()));
const r6 = await run();
check("an unreachable server is reported", r6.code === 1 && /ПРОБЛЕМА: Сервер MedSync не отвечает/.test(r6.out));
check("alerts reached the webhook as plain text with the site-free MedSync prefix", hooks.length >= 4 && hooks.every((h) => h.startsWith("MedSync: тревога «monitor»")));
// снимок перед обновлением не считается регулярной копией, а свежая копия по расписанию снимает тревогу
const { writeFileSync } = await import("node:fs");
writeFileSync(join(root, "backups", "db-before-x"), "");
const srv2 = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok", checks: { db: "ok", audit: "ok", speech: "ok" } })); });
await new Promise<void>((r) => srv2.listen(port, "127.0.0.1", r));
const r7 = await run();
check("a pre-update snapshot does not count as a scheduled backup", !/ИСПРАВЛЕНО: резервные копии по расписанию снова свежие/.test(r7.out));
writeFileSync(join(root, "backups", "medsync-backup-20261130-120000Z.json"), "{}"); // имя с UTC-меткой Z (и старые имена без Z тоже считаются)
const r8 = await run();
check("a fresh scheduled backup clears the backup problem", /ИСПРАВЛЕНО: резервные копии по расписанию снова свежие/.test(r8.out));
// второе устройство: недоступно → проблема; есть свежая копия → исправлено
const offsite = join(root, "offsite");
const runOff = () => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/monitor.ts", "--root", root, "--url", `http://127.0.0.1:${port}`], {
    env: { ...process.env, BACKUP_DIR: join(root, "backups"), OFFSITE_DIR: offsite, ALERT_WEBHOOK_URL: "", MONITOR_SEND_WAIT_MS: "0", TLS_CERT_FILE: join(root, "none.crt"), PUBLIC_ORIGIN: "" },
  }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout }));
});
const o1 = await runOff();
check("an unreachable second device is reported", /ПРОБЛЕМА: Второе устройство для копий недоступно/.test(o1.out));
mkdirSync(offsite);
writeFileSync(join(offsite, "medsync-backup-20261130-120000Z.json"), "{}");
const o2 = await runOff();
check("a fresh copy on the second device clears it", /ИСПРАВЛЕНО: копии на втором устройстве снова свежие/.test(o2.out));
await new Promise<void>((r) => srv2.close(() => r()));
rmSync(root, { recursive: true, force: true });

let bad = 0;
for (const [n, ok] of t) if (!ok) { bad++; console.error("FAIL", n); }
console.log(bad ? `BAD monitor (${bad}/${t.length})` : `ok monitor (${t.length})`);
process.exitCode = bad ? 1 : 0;
