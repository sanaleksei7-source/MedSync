// Раздача файлов приложения (dist) самим сервером MedSync — для установки в клинике без отдельного прокси (шаг 4.2).
// Заголовки те же, что в deploy/Caddyfile: строгая CSP, запрет встраивания, HSTS по https, отключённый кэш для index.html и sw.js.
import { createReadStream, statSync } from "node:fs";
import type http from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function pageHeaders(https: boolean): Record<string, string> {
  return {
    "Content-Security-Policy": https ? `${PAGE_CSP}; upgrade-insecure-requests` : PAGE_CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "microphone=(self), camera=(), geolocation=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    ...(https ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  };
}

/** Файлы, которые браузер должен перепроверять при каждом открытии (иначе обновление не дойдёт). */
const FRESH = new Set(["/", "/index.html", "/sw.js", "/manifest.webmanifest", "/offline.html", "/offline.css", "/browser-check.js"]);

/**
 * Обработчик статических файлов. Возвращает false, если запрос не к нему (тогда его обрабатывает API).
 * Отдаёт только файлы внутри root; скрытые файлы и .map не отдаются; неизвестный путь без расширения — index.html (приложение одностраничное).
 */
export function createStatic(root: string, https: boolean) {
  const base = resolve(root);
  const headers = pageHeaders(https);
  return (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const raw = (req.url ?? "/").split("?")[0];
    if (raw.startsWith("/api/") || raw === "/api") return false;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return true; }
    let path: string;
    try { path = decodeURIComponent(raw); } catch { res.writeHead(400); res.end(); return true; }
    if (path.includes("\0") || /(^|\/)\.[^/]/.test(path) || path.endsWith(".map")) { res.writeHead(404); res.end(); return true; }
    let file = resolve(base, "." + normalize(path));
    if (file !== base && !file.startsWith(base + sep)) { res.writeHead(404); res.end(); return true; }
    let st = safeStat(file);
    if (st?.isDirectory()) { file = join(file, "index.html"); st = safeStat(file); }
    if (!st && extname(path) === "") { file = join(base, "index.html"); st = safeStat(file); path = "/index.html"; }
    if (!st || !st.isFile()) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Не найдено"); return true; }
    const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : FRESH.has(path) || type.startsWith("text/html") ? "no-cache" : "public, max-age=3600";
    res.writeHead(200, { "Content-Type": type, "Content-Length": String(st.size), "Cache-Control": cache });
    if (req.method === "HEAD") { res.end(); return true; }
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
    return true;
  };
}

function safeStat(p: string) {
  try { return statSync(p); } catch { return undefined; }
}
