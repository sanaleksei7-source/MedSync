// Резервная копия и проверка восстановления (restore drill).
// Копия содержит только то, что лежит в базе: служебные поля открыто и медицинский текст в зашифрованном виде.
// Ключи (DATA_KEYS) в копию НЕ входят и хранятся отдельно: копия без ключа бесполезна, ключ без копии тоже.
import { createHash } from "node:crypto";
import type { Patient } from "../../src/domain/patient";
import { verifyChain, type AuditRecord } from "../audit";
import { documentHash } from "../visits";
import { appendAuditRow, loadAudit } from "./audit-store";
import type { Keyring } from "./crypto";
import type { Db, Queryable } from "./db";
import { loadMigrations, migrate } from "./migrate";
import { rowToVisit, type VisitRow } from "./visit-store";
import { rowToUser, type UserRow } from "./user-store";

export interface BackupRow {
  id: string; owner_id: string; patient_id: string; doc_type: string; source: string; status: string;
  version: number; created_at: string; updated_at: string; signed_hash: string | null; key_id: string; payload: string; // base64
}

/** Учётная запись в копии: хэш пароля открыто (он и в базе открыт), секреты второго фактора — зашифрованными, как в базе. */
export interface BackupUserRow {
  id: string; username: string; name: string; role: string; password_hash: string; assigned_patients: string; disabled: boolean;
  setup: string | null; password_changed_at: string | null; key_id: string; secrets: string; // base64
  created_at: string; updated_at: string;
}

export interface BackupBody {
  format: 1;
  createdAt: string;
  engine: string;
  migrations: { name: string; sha256: string }[];
  visits: BackupRow[];
  /** Журнал аудита (копии, сделанные до шага 3.4, его не содержат). */
  audit?: AuditRecord[];
  /** Учётные записи (копии, сделанные до 2026-11-30, их не содержат). */
  users?: BackupUserRow[];
}
export interface BackupFile extends BackupBody { sha256: string }

const sum = (b: BackupBody) => createHash("sha256").update(JSON.stringify(b)).digest("hex");

export async function exportBackup(db: Db, now = new Date()): Promise<BackupFile> {
  const migrations = (await db.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations ORDER BY name")).rows;
  const rows = (await db.query<VisitRow>("SELECT * FROM visits ORDER BY id")).rows;
  const userRows = (await db.query<UserRow & { created_at: unknown; updated_at: unknown }>("SELECT * FROM users ORDER BY id")).rows;
  const body: BackupBody = {
    format: 1,
    createdAt: now.toISOString(),
    engine: db.engine,
    migrations,
    audit: await loadAudit(db),
    users: userRows.map((u) => ({
      id: u.id, username: u.username, name: u.name, role: u.role, password_hash: u.password_hash, assigned_patients: u.assigned_patients,
      disabled: u.disabled, setup: u.setup, password_changed_at: u.password_changed_at, key_id: u.key_id,
      secrets: Buffer.from(u.secrets).toString("base64"),
      created_at: new Date(u.created_at as string).toISOString(), updated_at: new Date(u.updated_at as string).toISOString(),
    })),
    visits: rows.map((r) => ({
      id: r.id, owner_id: r.owner_id, patient_id: r.patient_id, doc_type: r.doc_type, source: r.source, status: r.status, version: r.version,
      created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString(),
      signed_hash: r.signed_hash, key_id: r.key_id, payload: Buffer.from(r.payload).toString("base64"),
    })),
  };
  return { ...body, sha256: sum(body) };
}

export const serializeBackup = (b: BackupFile) => JSON.stringify(b);

/** Разбирает файл копии и проверяет контрольную сумму: повреждённый или изменённый файл не принимается. */
export function parseBackup(text: string): BackupFile {
  let b: BackupFile;
  try { b = JSON.parse(text) as BackupFile; } catch { throw new Error("Файл копии не читается (не JSON)"); }
  if (!b || b.format !== 1 || !Array.isArray(b.visits) || !Array.isArray(b.migrations) || typeof b.sha256 !== "string") throw new Error("Неизвестный формат копии");
  const { sha256, ...body } = b;
  if (sum(body as BackupBody) !== sha256) throw new Error("Контрольная сумма копии не совпала: файл повреждён или изменён");
  return b;
}

export interface RestoreResult { visits: number; users: number }

/** Восстанавливает копию в ПУСТУЮ базу одной транзакцией: при любой ошибке не остаётся ничего. */
export async function restoreBackup(db: Db, backup: BackupFile): Promise<RestoreResult> {
  const known = new Map(loadMigrations().map((m) => [m.name, m.sha256]));
  for (const m of backup.migrations) {
    if (known.get(m.name) !== m.sha256) throw new Error(`Копия сделана другой версией схемы (${m.name}). Обновите программу до версии, создавшей копию.`);
  }
  if (backup.audit) {
    const v = verifyChain(backup.audit);
    if (!v.ok) throw new Error(`Журнал аудита в копии нарушен (запись ${v.brokenAt}): ${v.reason}`);
  }
  await migrate(db);
  const existing = await db.query<{ n: string | number }>("SELECT count(*) AS n FROM visits");
  if (Number(existing.rows[0].n) !== 0) throw new Error("База не пуста: восстановление возможно только в пустую базу");
  if (backup.users?.length && Number((await db.query<{ n: string | number }>("SELECT count(*) AS n FROM users")).rows[0].n) !== 0)
    throw new Error("Таблица пользователей не пуста: восстановление возможно только в пустую базу");
  if (backup.audit?.length && (await loadAudit(db)).length !== 0) throw new Error("Журнал аудита в базе не пуст: восстановление возможно только в пустую базу");
  await db.transaction(async (tx: Queryable) => {
    for (const r of backup.audit ?? []) await appendAuditRow(tx, r);
    for (const u of backup.users ?? []) {
      await tx.query(
        `INSERT INTO users (id, username, name, role, password_hash, assigned_patients, disabled, setup, password_changed_at, key_id, secrets, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        // Semgrep node_secret: password_hash — имя столбца с хэшем scrypt, секрета в коде нет.
        [u.id, u.username, u.name, u.role, u.password_hash, u.assigned_patients, u.disabled, u.setup, u.password_changed_at, u.key_id, Buffer.from(u.secrets, "base64"), u.created_at, u.updated_at], // nosemgrep
      );
    }
    for (const r of backup.visits) {
      await tx.query(
        `INSERT INTO visits (id, owner_id, patient_id, doc_type, source, status, version, created_at, updated_at, signed_hash, key_id, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [r.id, r.owner_id, r.patient_id, r.doc_type, r.source, r.status, r.version, r.created_at, r.updated_at, r.signed_hash, r.key_id, Buffer.from(r.payload, "base64")],
      );
    }
  });
  return { visits: backup.visits.length, users: backup.users?.length ?? 0 };
}

export interface VerifyResult {
  visits: number;
  users: number;
  signed: number;
  problems: string[];
}

/**
 * Проверка целостности базы (после восстановления или по расписанию): каждая строка расшифровывается и проходит проверку
 * подлинности, а для каждого подписанного приёма хэш документа пересчитывается и сверяется с подписанным.
 */
export async function verifyDatabase(db: Db, ring: Keyring, patients: Patient[]): Promise<VerifyResult> {
  const rows = (await db.query<VisitRow>("SELECT * FROM visits ORDER BY id")).rows;
  const problems: string[] = [];
  let signed = 0;
  for (const r of rows) {
    try {
      const v = rowToVisit(ring, r);
      if (v.status === "signed") {
        signed++;
        const patient = patients.find((p) => p.id === v.patientId);
        if (!patient) problems.push(`${r.id}: пациент ${v.patientId} не найден`);
        else if (documentHash(v, patient) !== v.signed?.hash) problems.push(`${r.id}: текст документа не соответствует подписанному хэшу`);
      }
    } catch (e) {
      problems.push(`${r.id}: ${e instanceof Error ? e.message : "ошибка"}`);
    }
  }
  // Учётные записи: секрет второго фактора каждой должен расшифровываться и проходить проверку подлинности.
  const userRows = (await db.query<UserRow>("SELECT * FROM users ORDER BY id")).rows;
  for (const u of userRows) {
    try { rowToUser(ring, u); } catch (e) { problems.push(`пользователь ${u.username}: ${e instanceof Error ? e.message : "ошибка"}`); }
  }
  const chain = verifyChain(await loadAudit(db));
  if (!chain.ok) problems.push(`журнал аудита, запись ${chain.brokenAt}: ${chain.reason}`);
  return { visits: rows.length, users: userRows.length, signed, problems };
}
