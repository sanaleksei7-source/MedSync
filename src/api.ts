import { Capacitor } from "@capacitor/core";

export class ApiError extends Error {
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
  }
}

/**
 * Два режима работы с сервером:
 *  - браузер: сессия в HttpOnly-cookie, JavaScript её не видит, запросы идут на тот же адрес;
 *  - приложение (Capacitor, шаг 4.1): страница открыта с https://localhost внутри телефона, сервер — по адресу VITE_API_BASE,
 *    вход по токенам (короткий access + одноразовый refresh). Токены пока только в памяти: после закрытия приложения
 *    нужно войти снова. Хранилище Keystore/Keychain и блокировка приложения — шаг 4.2.
 */
export const NATIVE = Capacitor.isNativePlatform();
const BASE = NATIVE ? (import.meta.env.VITE_API_BASE ?? "").replace(/\/$/, "") : "";
let tokens: { access: string; refresh: string } | null = null;
let refreshing: Promise<boolean> | null = null;

type Init = { method: "GET" | "POST"; headers: Record<string, string>; body?: BodyInit };

async function refreshTokens(): Promise<boolean> {
  if (!tokens) return false;
  refreshing ??= (async () => {
    try {
      const r = await fetch(`${BASE}/api/token/refresh`, { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json", "X-Requested-With": "medsync" }, body: JSON.stringify({ refreshToken: tokens?.refresh }) });
      if (!r.ok) { tokens = null; return false; }
      const d = (await r.json()) as { accessToken: string; refreshToken: string };
      tokens = { access: d.accessToken, refresh: d.refreshToken };
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function send(path: string, init: Init): Promise<Response> {
  if (!NATIVE) return fetch(path, { ...init, credentials: "same-origin" });
  const go = () => fetch(BASE + path, { ...init, credentials: "omit", headers: { ...init.headers, ...(tokens ? { Authorization: `Bearer ${tokens.access}` } : {}) } });
  const r = await go();
  // access-токен живёт 5 минут: при 401 один раз обновляем его и повторяем запрос
  if (r.status === 401 && tokens && path !== "/api/login" && (await refreshTokens())) return go();
  return r;
}

async function parse<T>(r: Response): Promise<T> {
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, (data as { error?: string } | null)?.error ?? `Ошибка ${r.status}`, data);
  return data as T;
}

/**
 * Сервер ответил «нужен вход» (сессия кончилась): страница должна сразу выйти и очистить экран, а не показывать старые данные.
 * Другие ответы 401 (неверный пароль при его смене, неверный код) к этому не относятся: их отличает поле code.
 */
let onSessionLost: (() => void) | null = null;
export const setSessionLostHandler = (fn: (() => void) | null) => { onSessionLost = fn; };

async function parseChecked<T>(r: Response, path: string): Promise<T> {
  try {
    return await parse<T>(r);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && (e.body as { code?: string } | undefined)?.code === "auth_required" && path !== "/api/me" && path !== "/api/logout") onSessionLost?.();
    throw e;
  }
}

/** Запрос к API. Заголовок X-Requested-With обязателен для POST. */
export async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const payload = NATIVE && path === "/api/login" && body && typeof body === "object" ? { ...body, client: "app" } : body;
  const r = await send(path, {
    method,
    headers: {
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(method === "POST" ? { "X-Requested-With": "medsync" } : {}),
    },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  const data = await parseChecked<T>(r, path);
  if (NATIVE) {
    if (path === "/api/login") {
      const d = data as T & { accessToken?: string; refreshToken?: string };
      if (d.accessToken && d.refreshToken) tokens = { access: d.accessToken, refresh: d.refreshToken };
      delete d.accessToken; delete d.refreshToken; // экранам токены не нужны
      delete (d as { expiresIn?: number }).expiresIn;
    }
    if (path === "/api/logout") tokens = null;
  }
  return data;
}

/** Отправка звука (PCM 16 кГц, Int16) на распознавание. */
export async function apiAudio<T = { text: string; words?: { w: string; p: number }[]; dropped?: string }>(path: string, pcm: Int16Array, extraHeaders: Record<string, string> = {}): Promise<T> {
  const bytes = new Uint8Array(pcm.byteLength);
  bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  const r = await send(path, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Requested-With": "medsync", "X-Sample-Rate": "16000", ...extraHeaders },
    body: bytes,
  });
  return parseChecked<T>(r, path);
}

/** Сбросить токены (выход, «войдите заново» после смены пароля). */
export const forgetSession = () => { tokens = null; };

export interface Me {
  id: string;
  name: string;
  role: "doctor" | "admin" | "auditor";
  /** Что нужно сделать до начала работы: сменить одноразовый пароль, затем заново подключить второй фактор. */
  setup?: "password" | "totp" | null;
  /** Куда уходит звук при живой записи: на компьютер клиники, в облако, или никуда (заглушка). null — распознавание не настроено. */
  asr?: "local" | "cloud" | "test" | null;
  /** Кто говорит: manual — переключатель врача; voice — по голосу (поток Deepgram, шаг 2.6), переключатель задаёт роль нового голоса. */
  speakers?: "voice" | "words" | "manual";
  /** Порог жёлтой подсветки для текущего сервиса распознавания. */
  uncertainBelow?: number;
  /** Сервер сохраняет звук фраз для проверки (ASR_CAPTURE_DIR) — страница показывает предупреждение. */
  captureAudio?: boolean;
  /** Реквизиты клиники для печатных документов. */
  clinic?: { name: string; address?: string; phone?: string };
}

/** Состояние сервера для строки «нет связи» (шаг 4.5). Входа не требует. null — сервер не ответил совсем. */
export async function checkHealth(): Promise<{ status: "ok" | "degraded" | "down"; checks: Record<string, string> } | null> {
  try {
    const base = NATIVE ? (import.meta.env.VITE_API_BASE ?? "").replace(/\/$/, "") : "";
    const r = await fetch(`${base}/api/health`, { credentials: "omit", signal: AbortSignal.timeout(8000) });
    return (await r.json()) as { status: "ok" | "degraded" | "down"; checks: Record<string, string> };
  } catch {
    return null;
  }
}
