// Проверка, что сервер MedSync отвечает: npm run health -- https://192.168.1.10 [--ca C:\MedSync\certs\rootCA.crt] [--name 192.168.1.10]
// Страница приложения — 200, API без входа — 401. Код выхода 0 — всё в порядке.
import { readFileSync } from "node:fs";
import https from "node:https";
import tls from "node:tls";
import http from "node:http";

const [url, ...rest] = process.argv.slice(2);
const caIdx = rest.indexOf("--ca");
const ca = caIdx >= 0 ? readFileSync(rest[caIdx + 1]) : undefined;
// --name: подключаться к адресу из url (например 127.0.0.1), а сертификат сверять с адресом клиники
const nameIdx = rest.indexOf("--name");
const certName = nameIdx >= 0 ? rest[nameIdx + 1] : undefined;
const timeoutMs = Number(process.env.HEALTH_TIMEOUT_MS ?? 5000);
if (!url) { console.error("Использование: npm run health -- https://адрес[:порт] [--ca rootCA.crt]"); process.exit(2); }

function get(path: string): Promise<number> {
  const u = new URL(path, url);
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.get(u, { ca, timeout: timeoutMs, ...(certName ? { checkServerIdentity: (_h: string, c: tls.PeerCertificate) => tls.checkServerIdentity(certName, c) } : {}) }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("timeout", () => req.destroy(new Error("нет ответа")));
    req.on("error", reject);
  });
}

try {
  const page = await get("/");
  const api = await get("/api/me");
  const ok = page === 200 && api === 401;
  console.log(`${ok ? "OK" : "ПРОБЛЕМА"}: страница ${page}, API ${api}`);
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.log(`ПРОБЛЕМА: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
}
