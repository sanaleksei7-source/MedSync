import http from "node:http";
import { randomBytes } from "node:crypto";
import { RateLimiter, hostAllowed, isJson, originAllowed } from "./guards";
import { LoginThrottle, SessionStore, TokenStore, hashPassword, newTotpSecret, verifyPassword, verifyTotp } from "./auth";
import { apiSecurityHeaders, clientIp, ipTag } from "./net";
import { appendRecord, verifyChain, type AuditEvent, type AuditRecord } from "./audit";
import { AlertMonitor, isAlert, type Alert } from "./alerts";
import { canAccessPatient, can, type Actor } from "./rbac";
import { BreakGlass, GRANT_MS, REASONS, isReason } from "./breakglass";
import { ROLES, USERNAME, otpauthUri, passwordProblem, publicUser, tempPassword, type UserRecord } from "./accounts";
import type { Signer } from "./signer";
import { MAX_SECONDS, MIN_SECONDS, SAMPLE_RATE, SILENCE_RMS, isHallucination, isNonSpeechAnnotation, rms, type AsrEngine, type AsrResult, type AsrWord } from "./asr/engine";
import type { CaptureMeta, CaptureSink } from "./asr/capture";
import { roleChanges, wordRole } from "./roles";
import { VoiceSessions, linesToRelabel, observe, runText, splitByVoice, type VoiceSession } from "./voices";
import { patients } from "./patients";
import { docs, type Line, type Section } from "../src/data/script";
import { MAX_OPEN_PER_USER, MemoryVisitStore, applyChanges, VersionConflictError, blockersFor, clampSections, createVisit, documentHash, isDocType, parseLines, toView, toSummary, appendAsrLine, applyLineOps, applyRxOps, replaceLines, type VisitStore } from "./visits";
import type { LineChange } from "../src/domain/visit";

export type { UserRecord };

export interface Deps {
  users: UserRecord[];
  sessions: SessionStore;
  visits?: VisitStore; // приёмы; по умолчанию в памяти (на шаге 3.2 — база данных)
  tokens?: TokenStore; // вход для мобильных приложений; без него вход по токену отключён
  appOrigins?: string[]; // origin обёрнутых приложений (capacitor://localhost, https://localhost): им разрешены CORS и токены, но не cookie
  throttle: LoginThrottle;
  signer: Signer;
  audit: AuditRecord[];
  /** Запись в постоянное хранилище. Если вернул Promise, записи идут по очереди, а при сбое сервер отказывает в запросах. */
  persistAudit: (r: AuditRecord) => void | Promise<void>;
  /** Куда ещё сообщить о тревоге (почта, мессенджер); сама тревога в любом случае попадает в журнал. */
  onAlert?: (a: Alert) => void;
  alerts?: AlertMonitor;
  /** Сохраняет изменённую учётную запись (в базу). Без него изменения живут только в памяти. */
  persistUser?: (u: UserRecord) => void | Promise<void>;
  breakGlass?: BreakGlass;
  /** Проверка базы для /api/health (простой запрос). Без неё база считается «не проверялась». */
  dbCheck?: () => Promise<void>;
  /** Реквизиты клиники для шапки печатных документов (CLINIC_NAME, CLINIC_ADDRESS, CLINIC_PHONE). */
  clinic?: { name: string; address?: string; phone?: string };
  /** Сервер за обратным прокси на этом же компьютере: адрес клиента берётся из X-Forwarded-For (см. net.clientIp). */
  trustProxy?: boolean;
  /** Сайт открыт по https: добавлять Strict-Transport-Security. */
  hsts?: boolean;
  /** Ключ для меток адресов в журнале (адрес клиента в журнал не пишется). */
  ipKey?: string;
  ipLimitPerMinute?: number;
  loginLimitPerMinute?: number; // по умолчанию 20 с одного адреса

  asr?: AsrEngine | null; // распознавание речи; null — не настроено
  /** Только для проверок на вымышленных данных: сохранять звук фраз (ASR_CAPTURE_DIR, server/asr/capture.ts). */
  capture?: CaptureSink | null;
  /** Шаг 2.6, раздел 15: роли во время записи — по словам и очерёдности реплик (ASR_ROLES=words). */
  rolesFromWords?: boolean;
  /** Перед составлением документа модель проверяет, чья каждая реплика (номер → роль). */
  assignRoles?: (lines: Line[]) => Promise<Map<number, Line["speaker"]>>;
  extract: (docTitle: string, sectionTitles: string[], lines: Line[]) => Promise<Section[]>;
  allowedOrigins: string[];
  allowedHosts?: string[]; // по умолчанию — локальные адреса (guards.hostAllowed)
  secureCookie: boolean;
  dummyHash: string; // для выравнивания времени ответа, когда пользователя не существует
  now?: () => number;
}

// В рабочей среде (только https) имя с префиксом __Host-: такой cookie браузер примет лишь с Secure, Path=/ и без Domain.
export const cookieName = (secure: boolean) => (secure ? "__Host-medsync_session" : "medsync_session");

// Сессия кончилась или не предъявлена. Поле code нужно странице, чтобы отличить это от других ответов 401 (например, «неверный текущий пароль»).
const AUTH_REQUIRED = { error: "Требуется вход", code: "auth_required" };

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  // Все точки API ждут объект. null, массив, число или строка — это ошибка запроса (400), а не падение сервера (найдено шагом 6.2).
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
  return v;
}

async function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const m = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(req.headers.authorization ?? "");
  return m?.[1];
}

function cookieToken(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

export function createHandler(deps: Deps) {
  const now = deps.now ?? Date.now;
  const COOKIE_NAME = cookieName(deps.secureCookie);
  const secHeaders = apiSecurityHeaders(deps.hsts === true);
  const ipKey = deps.ipKey ?? "medsync-dev-ip-key";
  const visits = deps.visits ?? new MemoryVisitStore();
  const ipLimiter = new RateLimiter(deps.ipLimitPerMinute ?? 600, 60_000); // клиника может быть за одним внешним адресом
  const loginLimiter = new RateLimiter(deps.loginLimitPerMinute ?? 20, 60_000);
  const refreshLimiter = new RateLimiter(60, 60_000); // обновление токена идёт каждые несколько минут, 60 в минуту с адреса клиники хватает
  const extractLimiter = new RateLimiter(10, 60_000);
  const asrLimiter = new RateLimiter(60, 60_000); // сегмент речи ≈ 5–25 с, 60 в минуту хватает с запасом
  // Шаг 2.6: если движок умеет поток с номерами голосов — один поток на приём, роли голосов в памяти сервера.
  const voiceSessions = deps.asr?.openStream ? new VoiceSessions(() => deps.asr!.openStream!()) : null;
  if (voiceSessions) setInterval(() => voiceSessions.sweep((deps.now ?? Date.now)()), 30_000).unref();

  // Журнал пишется по очереди; если запись не удалась, действия без следа в журнале не допускаются (503).
  let auditQueue: Promise<void> = Promise.resolve();
  let auditFailed = false;
  const monitor = deps.alerts ?? new AlertMonitor();
  monitor.warm(deps.audit.slice(-5000)); // после перезапуска правилам нужна недавняя история (например, известные адреса входа)
  const bg = deps.breakGlass ?? new BreakGlass();
  const breakGlassLimiter = new RateLimiter(5, 60_000); // подбор ПИН через экстренный доступ
  const accountLimiter = new RateLimiter(30, 60_000);
  const append = (e: AuditEvent) => {
    const rec = appendRecord(deps.audit, e);
    auditQueue = auditQueue.then(() => (auditFailed ? undefined : deps.persistAudit(rec))).catch((err) => {
      auditFailed = true;
      console.error("Журнал аудита не записан, сервер остановил обслуживание:", err instanceof Error ? err.message : err);
    });
    return rec;
  };
  const log = (e: Omit<AuditEvent, "time">) => {
    const ev = { time: new Date(now()).toISOString(), ...e };
    append(ev);
    for (const a of monitor.observe(ev)) {
      append({ time: ev.time, actor: "system", action: `alert.${a.rule}`, target: a.key, detail: { count: a.count } });
      console.warn(`ТРЕВОГА [${a.rule}] ${a.key}: ${a.message}`);
      deps.onAlert?.(a);
    }
  };

  // Последний результат распознавания речи — для /api/health (без текста и без подробностей ошибки).
  let speech: { ok: boolean; at: number } | null = null;

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    for (const [k, v] of Object.entries(secHeaders)) res.setHeader(k, v);
    const ip = clientIp(req, deps.trustProxy === true);
    const ipT = ipTag(ip, ipKey);
    await auditQueue;
    // Semgrep regex_dos: все проверки адреса ниже — якорные линейные шаблоны без вложенных повторов.
    const url = (req.url ?? "").split("?")[0]; // nosemgrep
    const host = req.headers.host;
    if (!(deps.allowedHosts ? deps.allowedHosts.includes(host ?? "") : hostAllowed(host))) return send(res, 403, { error: "Forbidden" });

    // ---- состояние сервера (шаг 4.5): для наблюдения и для «нет связи» в приложении; входа не требует, данных не раскрывает ----
    if (req.method === "GET" && url === "/api/health") {
      if (!ipLimiter.allow(ip)) return send(res, 429, { error: "Слишком много запросов" });
      let db: "ok" | "failing" | "unchecked" = "unchecked";
      if (deps.dbCheck) { try { await deps.dbCheck(); db = "ok"; } catch { db = "failing"; } }
      // Распознавание: «failing», если последняя попытка за 10 минут не удалась; облако заново не опрашиваем.
      const sp = !deps.asr ? "off" : !speech || now() - speech.at > 10 * 60_000 ? "unknown" : speech.ok ? "ok" : "failing";
      const ok = !auditFailed && db !== "failing";
      return send(res, ok ? 200 : 503, { status: ok ? (sp === "failing" ? "degraded" : "ok") : "down", checks: { db, audit: auditFailed ? "failing" : "ok", speech: sp } });
    }
    if (auditFailed) return send(res, 503, { error: "Журнал аудита недоступен, работа остановлена" });
    const appOrigins = deps.appOrigins ?? [];
    const origin = req.headers.origin;
    const fromApp = origin !== undefined && appOrigins.includes(origin);
    if (!originAllowed(origin, [...deps.allowedOrigins, ...appOrigins])) return send(res, 403, { error: "Forbidden" });
    if (fromApp) {
      // CORS только для перечисленных приложений и без credentials: cookie с них не принимаются.
      // Semgrep cors-misconfiguration: origin попадает сюда, только если он в фиксированном списке appOrigins (fromApp).
      res.setHeader("Access-Control-Allow-Origin", origin); // nosemgrep
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-Sample-Rate, X-Speaker");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
      if (req.method === "OPTIONS") { res.writeHead(204); return void res.end(); }
    }
    if (!ipLimiter.allow(ip)) return send(res, 429, { error: "Слишком много запросов" });

    const isPost = req.method === "POST";
    if (isPost) {
      const wantsAudio = url === "/api/asr" || /^\/api\/visits\/[0-9a-f]{32}\/asr$/.test(url);
      if (wantsAudio ? !(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream") : !isJson(req.headers["content-type"]))
        return send(res, 415, { error: wantsAudio ? "Нужен Content-Type: application/octet-stream" : "Нужен Content-Type: application/json" });
      // Нестандартный заголовок нельзя отправить с чужого сайта без CORS-preflight (который мы не разрешаем).
      if (req.headers["x-requested-with"] !== "medsync") return send(res, 403, { error: "Forbidden" });
    }

    // ---- вход ----
    if (isPost && url === "/api/login") {
      if (!loginLimiter.allow(ip)) return send(res, 429, { error: "Слишком много попыток входа" });
      let body: { username?: unknown; password?: unknown; code?: unknown; client?: unknown };
      try { body = (await readJson(req)) as typeof body; } catch { return send(res, 400, { error: "Неверный запрос" }); }
      const { username, password, code } = body;
      const wantsToken = body.client === "app";
      // Браузерная версия остаётся на cookie: токен в JavaScript браузера не выдаём.
      if (wantsToken && (!deps.tokens || (origin !== undefined && !fromApp))) return send(res, 400, { error: "Вход по токену недоступен" });
      if (typeof username !== "string" || typeof password !== "string" || typeof code !== "string" || username.length > 64 || password.length > 256)
        return send(res, 400, { error: "Неверный запрос" });
      const key = username.toLowerCase();
      if (deps.throttle.locked(key, now())) {
        log({ actor: "anonymous", action: "login.locked", detail: { user: key, ip: ipT } });
        return send(res, 429, { error: "Слишком много неудачных попыток. Подождите 15 минут." });
      }
      const user = deps.users.find((u) => u.username.toLowerCase() === key);
      const passOk = await verifyPassword(password, user ? user.passwordHash : deps.dummyHash);
      const codeOk = user ? verifyTotp(user.totpSecret, code, now()) : false;
      if (user?.disabled && passOk && codeOk) log({ actor: user.id, action: "login.disabled" }); // учётная запись заблокирована: ответ тот же, что при неверных данных
      if (!user || user.disabled || !passOk || !codeOk) {
        deps.throttle.fail(key, now());
        log({ actor: "anonymous", action: "login.fail", detail: { user: key, ip: ipT } });
        return send(res, 401, { error: "Неверное имя, пароль или код" });
      }
      deps.throttle.reset(key);
      if (wantsToken) {
        const pair = deps.tokens!.issue(user.id, now());
        log({ actor: user.id, action: "login.ok", detail: { client: "app", user: key, ip: ipT } });
        return send(res, 200, { id: user.id, name: user.name, role: user.role, setup: user.setup ?? null, ...pair });
      }
      const token = deps.sessions.create(user.id, now());
      log({ actor: user.id, action: "login.ok", detail: { user: key, ip: ipT } });
      const cookie = `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/${deps.secureCookie ? "; Secure" : ""}`;
      return send(res, 200, { id: user.id, name: user.name, role: user.role, setup: user.setup ?? null }, { "Set-Cookie": cookie });
    }

    // ---- обновление токена приложения ----
    if (isPost && url === "/api/token/refresh") {
      if (!deps.tokens) return send(res, 400, { error: "Вход по токену недоступен" });
      if (!refreshLimiter.allow(ip)) return send(res, 429, { error: "Слишком много попыток" });
      let body: { refreshToken?: unknown };
      try { body = (await readJson(req)) as typeof body; } catch { return send(res, 400, { error: "Неверный запрос" }); }
      const r = typeof body.refreshToken === "string" && body.refreshToken.length <= 128 ? deps.tokens.refresh(body.refreshToken, now()) : null;
      if (!r) return send(res, 401, AUTH_REQUIRED);
      if ("reuse" in r) {
        log({ actor: r.userId, action: "token.reuse", detail: { client: "app" } });
        return send(res, 401, AUTH_REQUIRED); // старый токен предъявлен повторно: все токены этого входа отозваны
      }
      const u = deps.users.find((x) => x.id === r.userId);
      if (!u || u.disabled) return send(res, 401, AUTH_REQUIRED);
      log({ actor: u.id, action: "token.refresh", detail: { client: "app" } });
      return send(res, 200, { id: u.id, name: u.name, role: u.role, setup: u.setup ?? null, ...r.pair });
    }

    // ---- всё остальное требует сессии ----
    // Два разных вида сессии. Если пришли оба признака сразу — отказ, чтобы их нельзя было перепутать.
    const bearer = bearerToken(req);
    const cookie = cookieToken(req, COOKIE_NAME);
    if (bearer && cookie) return send(res, 400, { error: "Неверный запрос" });
    if (req.headers.authorization && !bearer) return send(res, 401, AUTH_REQUIRED);
    // Запросы приложений идут только по токену; браузерные — только по cookie.
    if (fromApp && cookie) return send(res, 401, AUTH_REQUIRED);
    const token = cookie;
    let userId: string | undefined;
    let tokenFamily: string | undefined;
    if (bearer) {
      const a = deps.tokens?.authenticate(bearer, now());
      userId = a?.userId;
      tokenFamily = a?.family;
    } else {
      userId = deps.sessions.get(token, now())?.userId;
    }
    const user = userId ? deps.users.find((u) => u.id === userId) : undefined;
    if (!user || user.disabled) return send(res, 401, AUTH_REQUIRED);
    const actor: Actor = { id: user.id, role: user.role, assignedPatients: user.assignedPatients, emergencyPatients: bg.active(user.id, now()) };

    // Пока пользователь не завершил настройку (одноразовый пароль, новый секрет второго фактора), доступны только учётная запись, выход и сведения о себе.
    if (user.setup && !(url === "/api/me" || url === "/api/logout" || url.startsWith("/api/account/")))
      return send(res, 403, { error: "Сначала завершите настройку учётной записи", setup: user.setup });

    if (isPost && url === "/api/logout") {
      if (tokenFamily) deps.tokens!.revoke(tokenFamily);
      else deps.sessions.destroy(token);
      log({ actor: user.id, action: "logout" });
      return send(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${deps.secureCookie ? "; Secure" : ""}` });
    }

    if (req.method === "GET" && url === "/api/me") return send(res, 200, { id: user.id, name: user.name, role: user.role, setup: user.setup ?? null, asr: deps.asr ? (deps.asr.kind ?? "local") : null, uncertainBelow: deps.asr?.uncertainBelow ?? 0.7, speakers: voiceSessions ? "voice" : deps.rolesFromWords ? "words" : "manual", captureAudio: !!deps.capture, clinic: deps.clinic ?? { name: "Клиника (демо)" } });

    // ---- учётная запись: смена пароля, второй фактор, экстренный доступ, управление пользователями ----
    const readBody = async (): Promise<Record<string, unknown> | null> => {
      try { const b = await readJson(req); return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null; } catch { return null; }
    };
    const commitUser = async (next: UserRecord) => {
      await deps.persistUser?.(next); // сначала в базу: если запись не удалась, в памяти ничего не меняется
      const i = deps.users.findIndex((x) => x.id === next.id);
      if (i < 0) deps.users.push(next); else deps.users[i] = next;
    };
    const endAllLogins = (id: string, exceptCookie?: string) => {
      deps.sessions.destroyUser(id, exceptCookie);
      deps.tokens?.revokeUser(id);
    };
    /** Проверка действующего пароля с общим счётчиком неудач: смена пароля не должна быть лазейкой для подбора. */
    const confirmPassword = async (password: unknown, code?: unknown): Promise<boolean> => {
      const key = `acct:${user.id}`;
      if (deps.throttle.locked(key, now())) return false;
      const ok = typeof password === "string" && password.length <= 256 && (await verifyPassword(password, user.passwordHash)) && (code === undefined || (typeof code === "string" && verifyTotp(user.totpSecret, code, now())));
      if (!ok) { deps.throttle.fail(key, now()); log({ actor: user.id, action: "account.verify.fail" }); }
      else deps.throttle.reset(key);
      return ok;
    };

    if (isPost && url.startsWith("/api/account/")) {
      if (!accountLimiter.allow(user.id)) return send(res, 429, { error: "Слишком много запросов" });
      if (deps.throttle.locked(`acct:${user.id}`, now())) return send(res, 429, { error: "Слишком много неудачных попыток. Подождите 15 минут." });
      const body = await readBody();
      if (!body) return send(res, 400, { error: "Неверный запрос" });

      if (url === "/api/account/password") {
        if (user.setup === "totp") return send(res, 409, { error: "Пароль уже сменён: подключите второй фактор" });
        if (typeof body.next !== "string" || typeof body.current !== "string") return send(res, 400, { error: "Неверный запрос" });
        if (!(await confirmPassword(body.current, body.code))) return send(res, 401, { error: "Неверный текущий пароль или код" });
        const problem = passwordProblem(body.next, body.current, user.username);
        if (problem) return send(res, 400, { error: problem });
        await commitUser({ ...user, passwordHash: await hashPassword(body.next), passwordChangedAt: new Date(now()).toISOString(), ...(user.setup === "password" ? { setup: "totp" as const } : {}) });
        endAllLogins(user.id, bearer ? undefined : token); // остальные входы завершаются; текущий браузерный остаётся
        log({ actor: user.id, action: "account.password.change" });
        return send(res, 200, { ok: true, relogin: !!bearer, setup: user.setup === "password" ? "totp" : (user.setup ?? null) });
      }

      if (url === "/api/account/totp/start") {
        if (user.setup === "password") return send(res, 409, { error: "Сначала смените пароль" });
        if (!(await confirmPassword(body.password))) return send(res, 401, { error: "Неверный пароль" });
        const secret = newTotpSecret();
        await commitUser({ ...user, pendingTotp: secret });
        log({ actor: user.id, action: "account.totp.start" });
        return send(res, 200, { secret, uri: otpauthUri(user.username, secret) });
      }

      if (url === "/api/account/totp/confirm") {
        if (user.setup === "password") return send(res, 409, { error: "Сначала смените пароль" });
        if (!user.pendingTotp) return send(res, 409, { error: "Новый секрет не запрашивали" });
        if (typeof body.code !== "string" || !verifyTotp(user.pendingTotp, body.code, now())) {
          deps.throttle.fail(`acct:${user.id}`, now());
          log({ actor: user.id, action: "account.verify.fail" });
          return send(res, 401, { error: "Неверный код" });
        }
        const { pendingTotp: _p, setup: _s, ...rest } = user;
        await commitUser({ ...rest, totpSecret: user.pendingTotp });
        endAllLogins(user.id, bearer ? undefined : token);
        log({ actor: user.id, action: "account.totp.enroll" });
        return send(res, 200, { ok: true, relogin: !!bearer, setup: null });
      }
      return send(res, 404, { error: "Not found" });
    }

    // ---- экстренный доступ ----
    if (url === "/api/breakglass" || url === "/api/breakglass/end") {
      if (!can(actor, "visit.edit")) return send(res, 403, { error: "Недостаточно прав" });
      if (req.method === "GET" && url === "/api/breakglass")
        return send(res, 200, { active: bg.active(user.id, now()).map((id) => ({ patientId: id, name: patients.find((p) => p.id === id)?.name ?? id, expiresAt: new Date(bg.expiresAt(user.id, id) ?? 0).toISOString() })), reasons: REASONS });
      if (!isPost) return send(res, 404, { error: "Not found" });
      const body = await readBody();
      if (!body) return send(res, 400, { error: "Неверный запрос" });
      if (url === "/api/breakglass/end") {
        if (typeof body.patientId !== "string") return send(res, 400, { error: "Неверный запрос" });
        const ended = bg.end(user.id, body.patientId);
        if (ended) log({ actor: user.id, action: "breakglass.end", target: body.patientId });
        return send(res, 200, { ok: true });
      }
      if (typeof body.pin !== "string" || !/^\d{14}$/.test(body.pin) || !isReason(body.reason)) return send(res, 400, { error: "Укажите ПИН (14 цифр) и причину из списка" });
      if (!breakGlassLimiter.allow(user.id)) return send(res, 429, { error: "Слишком много запросов" }); // считаются только попытки с ПИН нужной формы
      const patient = patients.find((p) => p.pin === body.pin);
      if (!patient) {
        log({ actor: user.id, action: "breakglass.denied", detail: { reason: body.reason } }); // введённый ПИН в журнал не пишется
        return send(res, 404, { error: "Пациент не найден" });
      }
      if (actor.assignedPatients.includes(patient.id)) return send(res, 409, { error: "Этот пациент уже закреплён за вами" });
      if (bg.grant(user.id, patient.id, now()) === "limit") return send(res, 429, { error: "Одновременно можно открыть не больше трёх карт" });
      log({ actor: user.id, action: "breakglass.start", target: patient.id, detail: { reason: body.reason, minutes: GRANT_MS / 60_000 } });
      return send(res, 200, { patientId: patient.id, name: patient.name, expiresAt: new Date(bg.expiresAt(user.id, patient.id) ?? 0).toISOString() });
    }

    // ---- администратор: пользователи (медицинских данных не видит) ----
    const adminUrl = /^\/api\/admin\/users(?:\/([A-Za-z0-9_-]{1,64})\/(disable|enable|reset|assign))?$/.exec(url);
    if (adminUrl) {
      if (!can(actor, "user.manage")) return send(res, 403, { error: "Недостаточно прав" });
      const [, targetId, op] = adminUrl;
      if (req.method === "GET" && !targetId) return send(res, 200, { users: deps.users.map(publicUser), patientIds: patients.map((p) => p.id) });
      if (!isPost) return send(res, 404, { error: "Not found" });
      const body = await readBody();
      if (!body) return send(res, 400, { error: "Неверный запрос" });
      const knownPatients = (x: unknown): string[] | null =>
        Array.isArray(x) && x.length <= 500 && x.every((i) => typeof i === "string" && patients.some((p) => p.id === i)) ? [...new Set(x as string[])] : null;

      if (!targetId) { // создание
        const username = typeof body.username === "string" ? body.username.toLowerCase() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const assigned = body.assignedPatients === undefined ? [] : knownPatients(body.assignedPatients);
        if (!USERNAME.test(username) || name.length < 1 || name.length > 100 || !ROLES.includes(body.role as never) || !assigned) return send(res, 400, { error: "Неверные данные пользователя" });
        if (body.role !== "doctor" && assigned.length) return send(res, 400, { error: "Пациентов закрепляют только за врачами" });
        if (deps.users.some((u) => u.username.toLowerCase() === username)) return send(res, 409, { error: "Такое имя уже занято" });
        const password = tempPassword();
        const totpSecret = newTotpSecret();
        const created: UserRecord = { id: `u-${randomBytes(8).toString("hex")}`, username, name, role: body.role as UserRecord["role"], passwordHash: await hashPassword(password), totpSecret, assignedPatients: assigned, setup: "password" };
        await commitUser(created);
        log({ actor: user.id, action: "user.create", target: created.id, detail: { role: created.role } });
        // Одноразовый пароль и секрет показываются один раз; при первом входе пользователь обязан сменить пароль и заново подключить второй фактор.
        return send(res, 200, { user: publicUser(created), tempPassword: password, totpSecret, uri: otpauthUri(username, totpSecret) });
      }

      const target = deps.users.find((u) => u.id === targetId);
      if (!target) return send(res, 404, { error: "Пользователь не найден" });
      if (op === "disable" || op === "reset") {
        if (target.id === user.id) return send(res, 409, { error: "Нельзя применить к своей записи" });
      }
      if (op === "disable") {
        await commitUser({ ...target, disabled: true });
        endAllLogins(target.id); bg.endAll(target.id);
        log({ actor: user.id, action: "user.disable", target: target.id });
        return send(res, 200, { user: publicUser({ ...target, disabled: true }) });
      }
      if (op === "enable") {
        await commitUser({ ...target, disabled: false });
        log({ actor: user.id, action: "user.enable", target: target.id });
        return send(res, 200, { user: publicUser({ ...target, disabled: false }) });
      }
      if (op === "reset") { // забытый пароль или потерянный телефон
        const password = tempPassword();
        const newSecret = body.resetTotp === true ? newTotpSecret() : null;
        const next: UserRecord = { ...target, passwordHash: await hashPassword(password), setup: "password", pendingTotp: undefined, ...(newSecret ? { totpSecret: newSecret } : {}) };
        delete next.pendingTotp;
        await commitUser(next);
        endAllLogins(target.id); bg.endAll(target.id);
        log({ actor: user.id, action: "user.reset", target: target.id, detail: { totp: newSecret !== null } });
        return send(res, 200, { user: publicUser(next), tempPassword: password, ...(newSecret ? { totpSecret: newSecret, uri: otpauthUri(target.username, newSecret) } : {}) });
      }
      if (op === "assign") {
        const assigned = knownPatients(body.patients);
        if (!assigned || target.role !== "doctor") return send(res, 400, { error: "Неверные данные" });
        await commitUser({ ...target, assignedPatients: assigned });
        log({ actor: user.id, action: "user.assign", target: target.id, detail: { count: assigned.length } });
        return send(res, 200, { user: publicUser({ ...target, assignedPatients: assigned }) });
      }
      return send(res, 404, { error: "Not found" });
    }

    if (req.method === "GET" && url === "/api/audit/verify") {
      if (!can(actor, "audit.verify")) return send(res, 403, { error: "Недостаточно прав" });
      log({ actor: user.id, action: "audit.verify" });
      return send(res, 200, verifyChain(deps.audit));
    }
    if (req.method === "GET" && url === "/api/audit/alerts") {
      if (!can(actor, "audit.verify")) return send(res, 403, { error: "Недостаточно прав" });
      log({ actor: user.id, action: "audit.alerts" });
      const list = deps.audit.filter(isAlert).slice(-100).reverse().map((r) => ({ time: r.time, rule: r.action.slice(6), key: r.target ?? "", count: Number(r.detail?.count ?? 0) }));
      return send(res, 200, { alerts: list });
    }

    /** Распознаёт сегмент речи из тела запроса. Звук существует только в памяти этого запроса: не пишется на диск и не попадает в журнал. */
    const recognize = async (transcribe?: (pcm: Int16Array) => Promise<AsrResult>, onPcm?: (pcm: Int16Array) => void): Promise<{ status: number; body: { error: string } | { text: string; words?: AsrWord[]; dropped?: string } }> => {
      if (!can(actor, "asr.run")) return { status: 403, body: { error: "Недостаточно прав" } };
      if (!deps.asr) return { status: 503, body: { error: "Сервис распознавания речи не настроен (см. docs/ASR_DESIGN.md)" } };
      if (!asrLimiter.allow(user.id)) return { status: 429, body: { error: "Слишком много запросов" } };
      if (req.headers["x-sample-rate"] !== String(SAMPLE_RATE)) return { status: 400, body: { error: `Нужен PCM ${SAMPLE_RATE} Гц` } };
      let buf: Buffer;
      try { buf = await readRaw(req, MAX_SECONDS * SAMPLE_RATE * 2 + 1024); } catch { return { status: 413, body: { error: "Сегмент слишком длинный" } }; }
      const seconds = buf.length / 2 / SAMPLE_RATE;
      if (buf.length % 2 !== 0 || seconds < MIN_SECONDS || seconds > MAX_SECONDS) return { status: 400, body: { error: "Неверная длина сегмента" } };
      const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
      log({ actor: user.id, action: "asr.segment", detail: { seconds: Math.round(seconds * 10) / 10 } });
      onPcm?.(pcm);
      if (rms(pcm) < SILENCE_RMS) return { status: 200, body: { text: "", dropped: "silence" } };
      try {
        const { text, words } = await (transcribe ?? ((x: Int16Array) => deps.asr!.transcribe(x)))(pcm);
        speech = { ok: true, at: now() };
        if (isHallucination(text)) return { status: 200, body: { text: "", dropped: "hallucination" } };
        if (isNonSpeechAnnotation(text)) return { status: 200, body: { text: "", dropped: "annotation" } };
        return { status: 200, body: words ? { text, words } : { text } };
      } catch {
        speech = { ok: false, at: now() };
        return { status: 502, body: { error: "Сервис распознавания недоступен" } }; // детали и текст не раскрываем и не пишем
      }
    };

    if (isPost && url === "/api/asr") {
      const r = await recognize();
      return send(res, r.status, r.body);
    }

    // ---- аудитор: история правок расшифровки (кто, когда, какая реплика; без текста) ----
    const editsUrl = /^\/api\/audit\/edits(?:\/([0-9a-f]{32}))?$/.exec(url);
    if (req.method === "GET" && editsUrl) {
      if (!can(actor, "audit.verify")) return send(res, 403, { error: "Недостаточно прав" });
      const visitId = editsUrl[1];
      log({ actor: user.id, action: "audit.edits", ...(visitId ? { target: visitId } : {}) });
      const rows = deps.audit
        .filter((r) => r.action.startsWith("visit.line.") && (!visitId || r.target === visitId))
        .slice(visitId ? -2000 : -300)
        .reverse()
        .map((r) => ({ time: r.time, actor: r.actor, visit: r.target ?? "", line: Number(r.detail?.line ?? 0), op: r.action.slice("visit.line.".length) }));
      return send(res, 200, { edits: rows });
    }

    // ---- пациенты: только те, кто закреплён за вошедшим врачом ----
    if (req.method === "GET" && url === "/api/patients") {
      if (!can(actor, "patient.read")) return send(res, 403, { error: "Недостаточно прав" });
      const mine = patients.filter((p) => canAccessPatient(actor, "patient.read", p.id));
      log({ actor: user.id, action: "patient.list", detail: { count: mine.length } });
      return send(res, 200, { patients: mine.map((p) => ({ id: p.id, name: p.name, birthDate: p.birthDate, pin: p.pin, allergies: p.allergies })) });
    }

    // ---- приёмы: расшифровка, черновик и решения врача хранит сервер ----
    const HISTORY_LIMIT = 100;
    const visitUrl = /^\/api\/visits(?:\/([0-9a-f]{32}))?(?:\/(transcript|extract|decisions|sign|lines|asr|prescriptions|voices))?$/.exec(url);
    if (visitUrl) {
      const [, visitId, action] = visitUrl;

      // История: приёмы самого врача и только по тем пациентам, к которым у него есть доступ. Текста в ответе нет.
      if (req.method === "GET" && !visitId && !action) {
        if (!can(actor, "visit.edit")) return send(res, 403, { error: "Недостаточно прав" });
        const list = (await visits.listByOwner(user.id, HISTORY_LIMIT)).flatMap((v) => {
          const p = patients.find((x) => x.id === v.patientId);
          return p && canAccessPatient(actor, "visit.edit", v.patientId) ? [toSummary(v, p)] : [];
        });
        log({ actor: user.id, action: "visit.list", detail: { count: list.length } });
        return send(res, 200, { visits: list });
      }

      if (isPost && !visitId && !action) {
        if (!can(actor, "visit.edit")) return send(res, 403, { error: "Недостаточно прав" });
        let body: { patientId?: unknown; docType?: unknown; demo?: unknown };
        try { body = (await readJson(req)) as typeof body; } catch { return send(res, 400, { error: "Неверные данные запроса" }); }
        if (typeof body.patientId !== "string" || !isDocType(body.docType) || (body.demo !== undefined && typeof body.demo !== "boolean"))
          return send(res, 400, { error: "Неверные данные запроса" });
        const patient = patients.find((p) => p.id === body.patientId);
        if (!patient || !canAccessPatient(actor, "visit.edit", body.patientId)) {
          log({ actor: user.id, action: "visit.denied", target: String(body.patientId).slice(0, 32) });
          return send(res, 403, { error: "Нет доступа к этому пациенту" });
        }
        if ((await visits.countDrafts(user.id)) >= MAX_OPEN_PER_USER) return send(res, 429, { error: "Слишком много незавершённых приёмов" });
        const v = createVisit(user.id, body.patientId, body.docType, body.demo === true, new Date(now()).toISOString());
        await visits.save(v);
        log({ actor: user.id, action: "visit.create", target: v.id, detail: { source: v.source, docType: v.docType } });
        return send(res, 200, toView(v, patient));
      }

      if (visitId) {
        const v = await visits.get(visitId);
        // Чужой приём выглядит так же, как несуществующий: чужие идентификаторы не перебрать.
        if (!v || v.ownerId !== user.id) {
          if (v) log({ actor: user.id, action: "visit.denied", target: visitId });
          return send(res, 404, { error: "Приём не найден" });
        }
        const patient = patients.find((p) => p.id === v.patientId);
        if (!patient || !canAccessPatient(actor, "visit.edit", v.patientId)) return send(res, 403, { error: "Нет доступа к этому пациенту" });
        const iso = new Date(now()).toISOString();

        if (req.method === "GET" && !action) {
          log({ actor: user.id, action: "visit.read", target: v.id });
          return send(res, 200, toView(v, patient));
        }
        // В журнал аудита — номер реплики и вид правки, без текста. Сам текст «до» и «после» хранится в приёме (зашифрован).
        const logLines = (changes: LineChange[]) => {
          for (const c of changes) log({ actor: user.id, action: `visit.line.${c.op}`, target: v.id, detail: { line: c.lineId } });
        };
        if (isPost && action === "asr") {
          if (v.status === "signed") return send(res, 409, { error: "Документ уже подписан и не меняется" });
          if (v.source === "demo") return send(res, 409, { error: "Демо-разговор менять нельзя" });
          const sp = req.headers["x-speaker"];
          if (sp !== "doctor" && sp !== "patient") return send(res, 400, { error: "Нужен заголовок X-Speaker: doctor или patient" });
          const selected = sp === "doctor" ? "Врач" : "Пациент";
          let session: VoiceSession | null = null;
          if (voiceSessions) {
            try { session = voiceSessions.get(v.id, now()); } catch (e) { return send(res, 503, { error: e instanceof Error ? e.message : "Распознавание недоступно" }); }
          }
          let heard: Int16Array | null = null;
          const r = await recognize(session ? (pcm) => session!.stream.transcribe(pcm) : undefined, (pcm) => { heard = pcm; });
          if (r.status === 502 && session) voiceSessions!.drop(v.id); // поток сломан: следующая фраза откроет новый (голоса начнутся заново)
          // Проверочная запись (только ASR_CAPTURE_DIR): звук фразы и что из неё получилось.
          const capture = (meta: Omit<CaptureMeta, "selected">) => { if (deps.capture && heard) deps.capture.save(v.id, heard, { selected, ...meta }, iso); };
          if (r.status !== 200 || !("text" in r.body) || !r.body.text.trim()) {
            capture({ status: r.status, dropped: "dropped" in r.body && r.body.dropped ? r.body.dropped : r.status === 200 ? "empty" : "error" });
            return send(res, r.status, r.body);
          }
          const words = r.body.words;
          // Без потока или без номеров голосов — одна реплика с ролью переключателя, как раньше.
          const runs = session && words?.some((w) => w.s !== undefined) ? splitByVoice(words) : [{ words: words ?? [], text: r.body.text }];
          const out: { line: Line; words?: AsrWord[]; voice?: number }[] = [];
          const logFrom = v.lineLog.length;
          const changedVoices = new Set<number>();
          for (const run of runs) {
            const text = "text" in run ? run.text : runText(run);
            if (!text) continue;
            const voice = "voice" in run ? run.voice : undefined;
            // По голосу: кто врач, решается по словам (voices.observe); без номера голоса — по переключателю.
            if (session) for (const c of observe(session, voice, text)) changedVoices.add(c);
            // По голосу — роль голоса; по словам — по словам реплики и очерёдности; иначе — переключатель врача.
            const role = session && voice !== undefined ? session.roles.get(voice)! : deps.rolesFromWords ? wordRole(text, v.lines.at(-1)?.speaker) : selected;
            const line = appendAsrLine(v, role, text, user.id, iso);
            if (typeof line === "string") return send(res, 409, { error: line });
            if (session && voice !== undefined) session.lineVoice.set(line.id, voice);
            out.push({ line, ...(run.words.length ? { words: run.words.map(({ w, p }) => ({ w, p })) } : {}), ...(voice !== undefined ? { voice } : {}) });
          }
          if (!out.length) return send(res, 200, { text: "", dropped: "empty" });
          // Роли голосов поменялись: прежние реплики этих голосов переписываются (в истории правок — как «auto»).
          const relabeled: { id: number; speaker: Line["speaker"] }[] = [];
          if (session) {
            for (const voice of changedVoices) {
              const role = session.roles.get(voice)!;
              const ids = linesToRelabel(session, v.lines, voice, role);
              for (let i = 0; i < ids.length; i += 50) {
                const changes = applyLineOps(v, ids.slice(i, i + 50).map((id) => ({ op: "speaker", id, speaker: role })), "auto", iso);
                if (typeof changes === "string") return send(res, 409, { error: changes });
              }
              relabeled.push(...ids.map((id) => ({ id, speaker: role })));
            }
          }
          await visits.save(v);
          logLines(v.lineLog.slice(logFrom));
          capture({ status: 200, lines: out.map((o) => ({ speaker: o.line.speaker, text: o.line.text, ...(o.voice !== undefined ? { voice: o.voice } : {}) })) });
          // line и words — первая реплика (как раньше); lines — все, если фраза разделилась по голосам; relabeled — переписанные прежние
          return send(res, 200, { line: out[0].line, ...(out[0].words ? { words: out[0].words } : {}), ...(session ? { lines: out, relabeled, voicesHeard: session.order.length } : {}) });
        }
        if (isPost && action) {
          if (v.status === "signed") return send(res, 409, { error: "Документ уже подписан и не меняется" });
          let body: Record<string, unknown> = {};
          try { body = (await readJson(req)) as Record<string, unknown>; } catch { return send(res, 400, { error: "Неверные данные запроса" }); }
          if (!body || typeof body !== "object") return send(res, 400, { error: "Неверные данные запроса" });

          if (action === "voices") {
            // Врач меняет роль голоса: все реплики этого голоса и следующие его фразы получают новую роль.
            if (v.source === "demo") return send(res, 409, { error: "Демо-разговор менять нельзя" });
            const session = voiceSessions?.peek(v.id);
            if (!session) return send(res, 409, { error: "Для этого приёма голоса не различаются (запись по голосу не идёт)" });
            const voice = body.voice;
            const role = body.role === "doctor" ? "Врач" : body.role === "patient" ? "Пациент" : null;
            if (typeof voice !== "number" || !session.roles.has(voice) || !role) return send(res, 400, { error: "Неверные данные запроса" });
            // Врач один: голос стал врачом — остальные пациенты; врач стал пациентом и голосов два — другой становится врачом.
            const wanted = new Map(session.roles);
            wanted.set(voice, role);
            if (role === "Врач") for (const other of wanted.keys()) { if (other !== voice) wanted.set(other, "Пациент"); }
            else if (session.roles.get(voice) === "Врач" && wanted.size === 2) for (const other of wanted.keys()) { if (other !== voice) wanted.set(other, "Врач"); }
            session.manual = true; // врач решил сам — автоматика в этом приёме роли больше не меняет
            let total = 0;
            for (const [vc, r] of wanted) {
              session.roles.set(vc, r);
              const ids = linesToRelabel(session, v.lines, vc, r);
              for (let i = 0; i < ids.length; i += 50) {
                const changes = applyLineOps(v, ids.slice(i, i + 50).map((id) => ({ op: "speaker", id, speaker: r })), user.id, iso);
                if (typeof changes === "string") return send(res, 409, { error: changes });
                logLines(changes);
              }
              total += ids.length;
            }
            if (total) await visits.save(v);
            log({ actor: user.id, action: "visit.voice", target: v.id, detail: { voice, lines: total } });
            return send(res, 200, { ...toView(v, patient), voices: Object.fromEntries(session.roles) });
          }

          if (action === "transcript") {
            if (v.source === "demo") return send(res, 409, { error: "Демо-разговор менять нельзя" });
            const lines = parseLines(body.lines);
            if (!lines) return send(res, 400, { error: "Неверные данные запроса" });
            // Новая расшифровка делает прежний черновик и решения врача недействительными. Каждое отличие — в историю правок.
            const changes = replaceLines(v, lines, user.id, iso);
            if (typeof changes === "string") return send(res, 409, { error: changes });
            if (changes.length) await visits.save(v);
            log({ actor: user.id, action: "visit.transcript", target: v.id, detail: { lines: lines.length, changes: changes.length } });
            logLines(changes);
            return send(res, 200, toView(v, patient));
          }

          if (action === "lines") {
            if (v.source === "demo") return send(res, 409, { error: "Демо-разговор менять нельзя" });
            const changes = applyLineOps(v, body.ops, user.id, iso);
            if (typeof changes === "string") return send(res, changes === "Нет такой реплики" ? 404 : 400, { error: changes });
            // Врач сам поменял роль одной реплики: автоматика по голосу эту реплику больше не трогает.
            const sess = voiceSessions?.peek(v.id);
            if (sess) for (const c of changes) if (c.op === "speaker" || c.op === "delete") sess.lineVoice.delete(c.lineId);
            if (changes.length) await visits.save(v);
            logLines(changes);
            return send(res, 200, toView(v, patient));
          }

          if (action === "extract") {
            if (!can(actor, "extract.run")) return send(res, 403, { error: "Недостаточно прав" });
            if (v.source === "demo") return send(res, 409, { error: "В демо-приёме черновик уже готов" });
            if (v.lines.length === 0) return send(res, 400, { error: "Нет текста для документа" });
            if (body.docType !== undefined) { // вид документа можно выбрать в конце живого приёма
              if (!isDocType(body.docType)) return send(res, 400, { error: "Неверные данные запроса" });
              v.docType = body.docType;
            }
            if (!extractLimiter.allow(user.id)) return send(res, 429, { error: "Слишком много запросов, подождите минуту" });
            log({ actor: user.id, action: "extract.request", target: v.id, detail: { lines: v.lines.length } });
            // Роли угаданы программой (по голосу или по словам): перед документом модель проверяет, чья каждая реплика.
            // Реплики, роль которых врач поменял сам, не трогаются. Если проверка не удалась, документ составляется с прежними ролями.
            if (deps.assignRoles && (voiceSessions || deps.rolesFromWords)) {
              try {
                const suggested = await deps.assignRoles(v.lines);
                const locked = new Set(v.lineLog.filter((c) => c.op === "speaker" && !c.actor.startsWith("auto")).map((c) => c.lineId));
                const changes = roleChanges(v.lines, suggested, locked);
                for (let i = 0; i < changes.length; i += 50) {
                  const done = applyLineOps(v, changes.slice(i, i + 50).map((c) => ({ op: "speaker", id: c.id, speaker: c.speaker })), "auto:model", iso);
                  if (typeof done === "string") throw new Error(done);
                  logLines(done);
                }
                log({ actor: user.id, action: "visit.roles.model", target: v.id, detail: { lines: v.lines.length, changed: changes.length } });
              } catch (e) {
                log({ actor: user.id, action: "visit.roles.model.failed", target: v.id });
                console.error("Проверка ролей моделью не удалась:", e instanceof Error ? e.message : e);
              }
            }
            try {
              const sections = clampSections(await deps.extract(docs[v.docType].title, docs[v.docType].sections.map((x) => x.title), v.lines), v.lines);
              v.sections = sections; v.decisions = {}; v.ackAllergy = []; v.updatedAt = iso;
              await visits.save(v);
              return send(res, 200, toView(v, patient));
            } catch (e) {
              console.error(e);
              return send(res, 502, { error: e instanceof Error && e.message ? e.message : "Ошибка модели" });
            }
          }

          if (action === "decisions") {
            const err = applyChanges(v, patient, body.changes, body.ack, iso);
            if (err) return send(res, 400, { error: err });
            await visits.save(v);
            // В журнал — только вид действия и номер утверждения, без текста.
            const n = Array.isArray(body.changes) ? body.changes.length : 0;
            const k = Array.isArray(body.ack) ? body.ack.length : 0;
            log({ actor: user.id, action: "visit.decision", target: v.id, detail: { changes: n, allergyAck: k } });
            return send(res, 200, toView(v, patient));
          }

          if (action === "prescriptions") {
            // Препарат и дозировка проверяются по формуляру сервера; в журнал — только число действий, без названий.
            const err = applyRxOps(v, patient, body.ops, iso);
            if (err) return send(res, err.startsWith("Нет такого") ? 404 : 400, { error: err });
            await visits.save(v);
            const ops = body.ops as { op: string }[];
            log({ actor: user.id, action: "visit.prescription", target: v.id, detail: { add: ops.filter((o) => o.op === "add").length, remove: ops.filter((o) => o.op === "remove").length, allergyAck: ops.filter((o) => o.op === "ack").length } });
            return send(res, 200, toView(v, patient));
          }

          if (action === "sign") {
            if (!canAccessPatient(actor, "document.sign", v.patientId)) {
              log({ actor: user.id, action: "document.sign.denied", target: v.patientId });
              return send(res, 403, { error: "Нет доступа к этому пациенту" });
            }
            if (!v.sections) return send(res, 409, { error: "Черновик ещё не составлен" });
            // Правила проверяются по данным сервера, не по данным клиента.
            const blockers = blockersFor(v, patient);
            if (blockers.unchecked.length || blockers.allergy.length || blockers.allergyRx.length) {
              log({ actor: user.id, action: "document.sign.blocked", target: v.patientId, detail: { unchecked: blockers.unchecked.length, allergy: blockers.allergy.length, allergyRx: blockers.allergyRx.length } });
              return send(res, 409, { error: "Документ нельзя подписать: есть непроверенные факты или конфликт с аллергией", blockers });
            }
            // Хэш считается из данных приёма, которые держит сервер.
            const title = docs[v.docType].title;
            const hash = documentHash(v, patient);
            v.signed = { hash, signature: deps.signer.sign(hash), signedAt: iso, signer: user.name, scheme: deps.signer.scheme, demo: deps.signer.demo };
            v.status = "signed"; v.updatedAt = iso;
            await visits.save(v);
            // В журнал — только идентификаторы и хэш, без текста документа.
            log({ actor: user.id, action: "document.sign", target: v.patientId, detail: { visit: v.id, docType: title, hash, scheme: deps.signer.scheme } });
            return send(res, 200, toView(v, patient));
          }
        }
      }
    }

    return send(res, 404, { error: "Not found" });
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      await handle(req, res);
    } catch (e) {
      // Два запроса одновременно изменили один приём: проигравший получает понятный отказ, данные не теряются.
      if (e instanceof VersionConflictError) return send(res, 409, { error: e.message });
      throw e;
    }
  };
}
