// Тесты раздачи файлов приложения: только своя папка, нужные заголовки, кэш, одностраничное приложение.
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStatic } from "./static";

const t: [string, boolean][] = [];
const check = (n: string, ok: boolean) => t.push([n, ok]);
const root = mkdtempSync(join(tmpdir(), "medsync-static-"));
const outside = mkdtempSync(join(tmpdir(), "medsync-outside-"));
// Semgrep node_secret: проверочный файл вне папки приложения, не настоящий секрет.
writeFileSync(join(outside, "secret.txt"), "SECRET"); // nosemgrep
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "index.html"), "<!doctype html><title>MedSync</title>");
writeFileSync(join(root, "assets", "app-abc123.js"), "console.log(1)");
writeFileSync(join(root, "assets", "app-abc123.js.map"), "{}");
writeFileSync(join(root, "sw.js"), "//sw");
writeFileSync(join(root, ".env"), "DATA_KEYS=secret");

const serve = createStatic(root, true);
const srv = http.createServer((req, res) => { if (!serve(req, res)) { res.writeHead(299); res.end("api"); } });
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const port = (srv.address() as AddressInfo).port;
// http.request, чтобы путь ушёл как есть (fetch нормализует ../)
const get = (path: string, method = "GET") => new Promise<{ status: number; h: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, h: res.headers, body: b })); });
  req.on("error", reject); req.end();
});

const home = await get("/");
check("index page is served with the strict page policy and HSTS", home.status === 200 && home.body.includes("MedSync") && /script-src 'self'/.test(String(home.h["content-security-policy"])) && /frame-ancestors 'none'/.test(String(home.h["content-security-policy"])) && /max-age=31536000/.test(String(home.h["strict-transport-security"])) && home.h["x-content-type-options"] === "nosniff" && home.h["cache-control"] === "no-cache");
check("microphone allowed for this site only", /microphone=\(self\)/.test(String(home.h["permissions-policy"])));
const js = await get("/assets/app-abc123.js");
check("hashed assets: right type and long cache", js.status === 200 && String(js.h["content-type"]).startsWith("text/javascript") && /immutable/.test(String(js.h["cache-control"])));
check("service worker is never cached", (await get("/sw.js")).h["cache-control"] === "no-cache");
const spa = await get("/history");
check("app routes without an extension get index.html", spa.status === 200 && spa.body.includes("MedSync"));
check("missing files with an extension are 404", (await get("/missing.js")).status === 404);
for (const p of ["/../" + outside.split(/[\/]/).pop() + "/secret.txt", "/%2e%2e/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets/..%5c..%5csecret.txt"]) {
  const r = await get(p);
  check(`path ${p} cannot leave the app folder`, r.status !== 200 || !r.body.includes("SECRET"));
}
check("hidden files and source maps are not served", (await get("/.env")).status === 404 && (await get("/assets/app-abc123.js.map")).status === 404);
check("only GET and HEAD", (await get("/", "POST")).status === 405 && (await get("/", "HEAD")).status === 200);
check("/api requests go to the API, not to files", (await get("/api/me")).status === 299 && (await get("/api")).status === 299);
check("a bad percent-encoding is a 400, not a crash", (await get("/%E0%A4%A")).status === 400);
check("without https there is no HSTS", await (async () => {
  const s2 = http.createServer((req, res) => { createStatic(root, false)(req, res); });
  await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
  const r = await new Promise<http.IncomingMessage>((resolve) => http.get({ host: "127.0.0.1", port: (s2.address() as AddressInfo).port, path: "/" }, (res) => { res.resume(); res.on("end", () => resolve(res)); }));
  await new Promise((r2) => s2.close(r2));
  return r.statusCode === 200 && !r.headers["strict-transport-security"] && !/upgrade-insecure-requests/.test(String(r.headers["content-security-policy"]));
})());
await new Promise((r) => srv.close(r));
rmSync(root, { recursive: true, force: true });
rmSync(outside, { recursive: true, force: true });

let bad = 0;
for (const [n, ok] of t) if (!ok) { bad++; console.error("FAIL", n); }
console.log(bad ? `BAD static (${bad}/${t.length})` : `ok static (${t.length})`);
process.exitCode = bad ? 1 : 0;
