// Резервные копии по расписанию, которые делает сам работающий сервер.
// Встроенную базу (PGlite) нельзя открыть вторым процессом, пока сервер работает: отдельная команда копирования рискует её
// испортить. Поэтому копию делает сервер через своё же подключение к базе.
// Каждая копия сразу проверяется: разворачивается во временную пустую базу в памяти и проходит проверку целостности
// (расшифровка всех строк, хэши подписанных документов, цепочка журнала аудита, учётные записи). Непроверенная копия не
// сохраняется. Старые копии удаляются только после успешной новой и только свои (по шаблону имени).
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import type { Patient } from "../../src/domain/patient";
import { exportBackup, parseBackup, restoreBackup, serializeBackup, verifyDatabase } from "./backup";
import type { Keyring } from "./crypto";
import { openPglite, type Db } from "./db";

export interface BackupPolicy {
  dir: string;
  everyMs: number;
  keep: number;
}

export interface BackupResult {
  ok: boolean;
  file?: string;
  bytes?: number;
  visits?: number;
  users?: number;
  audit?: number;
  removed: string[];
  problems: string[];
  ms: number;
}

// Время в имени — UTC, с буквой Z в конце, чтобы это было видно. Прежние имена без Z тоже считаются своими.
const NAME = /^medsync-backup-\d{8}-\d{6}Z?\.json$/;

// Пути вида C:\... разбираются по правилам Windows на любой системе. Иначе на Linux (CI, сервер у хостинга) path.resolve
// считает их относительными и приписывает текущую папку, и проверки «тот же диск» и «внутри папки базы» не срабатывают.
const isWinPath = (p: string) => /^[a-z]:[\\/]/i.test(p);
const resolvePath = (p: string) => (isWinPath(p) ? win32.resolve(p) : resolve(p));

/** BACKUP_DIR — куда класть копии (без него копий по расписанию нет); BACKUP_EVERY_MINUTES (60); BACKUP_KEEP (48). */
export function policyFromEnv(env: NodeJS.ProcessEnv): BackupPolicy | null {
  const dir = env.BACKUP_DIR?.trim();
  if (!dir) return null;
  const every = env.BACKUP_EVERY_MINUTES ? Number(env.BACKUP_EVERY_MINUTES) : 60;
  const keep = env.BACKUP_KEEP ? Number(env.BACKUP_KEEP) : 48;
  if (!Number.isInteger(every) || every < 5 || every > 24 * 60) throw new Error("BACKUP_EVERY_MINUTES: целое число от 5 до 1440");
  if (!Number.isInteger(keep) || keep < 3 || keep > 10_000) throw new Error("BACKUP_KEEP: целое число от 3 до 10000");
  return { dir: resolvePath(dir), everyMs: every * 60_000, keep };
}

/** Предупреждения о месте хранения: копии в той же папке, что и база, или в OneDrive не защищают от главных рисков. */
export function placementWarnings(policy: BackupPolicy, dbDir: string | undefined): string[] {
  const w: string[] = [];
  const d = resolvePath(policy.dir).toLowerCase();
  const db = dbDir ? resolvePath(dbDir).toLowerCase() : undefined;
  if (db && d.startsWith(db)) w.push("копии лежат внутри папки базы: при её потере пропадут и они");
  if (d.includes("onedrive")) w.push("копии лежат в папке OneDrive: синхронизация может блокировать файлы, а данные уходят в облако Microsoft");
  if (db && isWinPath(d) && isWinPath(db) && d[0] === db[0])
    w.push("копии на том же диске, что и база: при отказе диска пропадёт всё. Нужна ещё копия на другом устройстве");
  return w;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** Одна копия: выгрузить, проверить восстановлением, записать атомарно, удалить лишние старые. */
export async function backupOnce(db: Db, ring: Keyring, patients: Patient[], policy: BackupPolicy, now = new Date()): Promise<BackupResult> {
  const started = Date.now();
  const removed: string[] = [];
  try {
    const backup = await exportBackup(db, now);
    const text = serializeBackup(backup);

    // Проверка восстановления до записи: копия, которую нельзя восстановить, копией не считается.
    const scratch = await openPglite();
    let problems: string[] = [];
    try {
      const r = await restoreBackup(scratch, parseBackup(text));
      const v = await verifyDatabase(scratch, ring, patients);
      problems = [...v.problems];
      if (r.visits !== backup.visits.length) problems.push(`восстановлено приёмов ${r.visits} из ${backup.visits.length}`);
      if (v.users !== (backup.users?.length ?? 0)) problems.push(`восстановлено пользователей ${v.users} из ${backup.users?.length ?? 0}`);
    } finally {
      await scratch.close();
    }
    if (problems.length) return { ok: false, removed, problems, ms: Date.now() - started };

    mkdirSync(policy.dir, { recursive: true });
    const file = join(policy.dir, `medsync-backup-${stamp(now)}Z.json`);
    if (existsSync(file)) throw new Error(`файл ${file} уже существует`);
    const part = `${file}.part`;
    writeFileSync(part, text, { flag: "wx" });
    renameSync(part, file); // копия появляется целиком или не появляется вовсе

    const ours = readdirSync(policy.dir).filter((f) => NAME.test(f)).sort();
    for (const old of ours.slice(0, Math.max(0, ours.length - policy.keep))) {
      unlinkSync(join(policy.dir, old));
      removed.push(old);
    }
    return { ok: true, file, bytes: statSync(file).size, visits: backup.visits.length, users: backup.users?.length ?? 0, audit: backup.audit?.length ?? 0, removed, problems: [], ms: Date.now() - started };
  } catch (e) {
    return { ok: false, removed, problems: [e instanceof Error ? e.message : String(e)], ms: Date.now() - started };
  }
}

/** Расписание: первая копия вскоре после запуска, дальше каждые everyMs. Копии не накладываются друг на друга. */
export function startBackupSchedule(run: () => Promise<BackupResult>, policy: BackupPolicy, onResult: (r: BackupResult) => void, firstDelayMs = 30_000) {
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return running;
    running = run().then(onResult, (e) => onResult({ ok: false, removed: [], problems: [String(e)], ms: 0 })).finally(() => { running = null; });
    return running;
  };
  const first = setTimeout(() => void tick(), firstDelayMs);
  const every = setInterval(() => void tick(), policy.everyMs);
  first.unref();
  every.unref();
  return {
    /** Дождаться копии, которая сейчас идёт (при остановке сервера), и больше не начинать новых. */
    async stop() {
      clearTimeout(first);
      clearInterval(every);
      if (running) await running;
    },
  };
}
