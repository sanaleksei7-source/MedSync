// Тесты копий по расписанию: учётные записи в копии, проверка восстановления до записи, атомарная запись, срок хранения.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patients } from "../patients";
import { appendRecord, type AuditRecord } from "../audit";
import type { UserRecord } from "../accounts";
import { createVisit } from "../visits";
import { appendAuditRow } from "./audit-store";
import { exportBackup, parseBackup, restoreBackup, serializeBackup, verifyDatabase } from "./backup";
import { newKey, parseKeyring } from "./crypto";
import { openPglite } from "./db";
import { migrate } from "./migrate";
import { loadUsers, saveUser } from "./user-store";
import { PgVisitStore } from "./visit-store";
import { backupOnce, placementWarnings, policyFromEnv, startBackupSchedule } from "./scheduled-backup";

const t: [string, boolean][] = [];
const check = (name: string, ok: boolean) => t.push([name, ok]);
const throws = (f: () => unknown) => { try { f(); return false; } catch { return true; } };

const ring = parseKeyring(`k1:${newKey()}`);
const db = await openPglite();
await migrate(db);
const user: UserRecord = { id: "u1", username: "doc", name: "Врач (тест)", role: "doctor", passwordHash: "scrypt$x", totpSecret: "JBSWY3DPEHPK3PXP", assignedPatients: ["p1"] };
await saveUser(db, ring, user);
await saveUser(db, ring, { ...user, id: "u2", username: "adm", role: "admin", assignedPatients: [], pendingTotp: "KRSXG5CTMVRXEZLU" });
const store = new PgVisitStore(db, ring);
await store.save(createVisit("u1", "p1", "osmotr", true, "2026-11-30T08:00:00.000Z"));
let chain: AuditRecord[] = [];
for (const a of ["login.ok", "visit.create"]) {
  const rec = appendRecord(chain, { time: "2026-11-30T08:00:00.000Z", actor: "u1", action: a });
  chain = [...chain, rec];
  await appendAuditRow(db, rec);
}

// ---- учётные записи в копии ----
const b = await exportBackup(db);
check("backup contains the user accounts", b.users?.length === 2 && b.users.some((u) => u.username === "adm"));
check("user secrets stay encrypted in the backup", !serializeBackup(b).includes("JBSWY3DPEHPK3PXP") && !serializeBackup(b).includes("KRSXG5CTMVRXEZLU"));
const target = await openPglite();
const r = await restoreBackup(target, parseBackup(serializeBackup(b)));
const back = await loadUsers(target, ring);
check("restore brings the accounts back with their second-factor secrets", r.users === 2 && back.find((u) => u.id === "u1")?.totpSecret === "JBSWY3DPEHPK3PXP" && back.find((u) => u.id === "u2")?.pendingTotp === "KRSXG5CTMVRXEZLU");
const v = await verifyDatabase(target, ring, patients);
check("integrity check counts and decrypts the users", v.users === 2 && v.problems.length === 0);
check("restore into a database that already has users is refused", await restoreBackup(target, parseBackup(serializeBackup(b))).then(() => false, () => true));
const wrongKey = await verifyDatabase(target, parseKeyring(`k1:${newKey()}`), patients);
check("with the wrong key every user row is reported", wrongKey.problems.filter((p) => p.startsWith("пользователь")).length === 2);
await target.close();
const old = { ...b, users: undefined } as typeof b;
delete (old as { users?: unknown }).users;
const { sha256: _s, ...oldBody } = old;
void _s;
const oldFile = JSON.stringify({ ...oldBody, sha256: (await import("node:crypto")).createHash("sha256").update(JSON.stringify(oldBody)).digest("hex") });
const t2 = await openPglite();
check("an older backup without users still restores", (await restoreBackup(t2, parseBackup(oldFile))).users === 0);
await t2.close();

// ---- настройки ----
check("no BACKUP_DIR means no schedule", policyFromEnv({}) === null);
const p = policyFromEnv({ BACKUP_DIR: "C:/medsync-backups" });
check("defaults: every 60 minutes, keep 48", p?.everyMs === 3_600_000 && p.keep === 48);
check("too frequent, too rare or too few copies are refused", throws(() => policyFromEnv({ BACKUP_DIR: "x", BACKUP_EVERY_MINUTES: "1" })) && throws(() => policyFromEnv({ BACKUP_DIR: "x", BACKUP_EVERY_MINUTES: "5000" })) && throws(() => policyFromEnv({ BACKUP_DIR: "x", BACKUP_KEEP: "1" })) && throws(() => policyFromEnv({ BACKUP_DIR: "x", BACKUP_EVERY_MINUTES: "abc" })));
const w = placementWarnings({ dir: "C:\\Users\\User\\OneDrive\\backups", everyMs: 1, keep: 3 }, "C:\\medsync-data\\db");
check("warns about OneDrive and about the same disk as the database", w.some((x) => x.includes("OneDrive")) && w.some((x) => x.includes("том же диске")));
check("warns when backups are inside the database folder", placementWarnings({ dir: "C:\\medsync-data\\db\\copies", everyMs: 1, keep: 3 }, "C:\\medsync-data\\db").some((x) => x.includes("внутри папки базы")));
check("no warning for another disk", placementWarnings({ dir: "D:\\medsync-backups", everyMs: 1, keep: 3 }, "C:\\medsync-data\\db").length === 0);

// ---- одна копия ----
const dir = mkdtempSync(join(tmpdir(), "medsync-backup-test-"));
try {
  const policy = { dir, everyMs: 3_600_000, keep: 3 };
  writeFileSync(join(dir, "notes.txt"), "чужой файл");
  writeFileSync(join(dir, "medsync-backup-20261130-070000.json"), "{}"); // копия старого образца, без Z
  const times = ["2026-11-30T08:00:00Z", "2026-11-30T09:00:00Z", "2026-11-30T10:00:00Z", "2026-11-30T11:00:00Z", "2026-11-30T12:00:00Z"].map((s) => new Date(s));
  const results = [];
  for (const now of times) results.push(await backupOnce(db, ring, patients, policy, now));
  const first = results[0];
  check("a backup is written and passes the restore check", first.ok && !!first.file && first.visits === 1 && first.users === 2 && first.audit === 2);
  const newest = results[4];
  check("the saved file is a valid backup with the accounts", newest.ok && parseBackup(readFileSync(newest.file!, "utf-8")).users?.length === 2);
  const files = readdirSync(dir).sort();
  check("only the newest 3 copies are kept", files.filter((f) => f.startsWith("medsync-backup-")).join(",") === "medsync-backup-20261130-100000Z.json,medsync-backup-20261130-110000Z.json,medsync-backup-20261130-120000Z.json");
  check("other files in the folder are never deleted", files.includes("notes.txt"));
  check("no half-written .part files are left", !files.some((f) => f.endsWith(".part")));
  check("old-style names without Z are recognised and pruned first", results[2].removed.join() === "medsync-backup-20261130-070000.json");
  check("the result lists what was removed", results[4].removed.join() === "medsync-backup-20261130-090000Z.json" && results[3].removed.join() === "medsync-backup-20261130-080000Z.json");
  const again = await backupOnce(db, ring, patients, policy, times[4]);
  check("an existing copy is never overwritten", !again.ok && again.problems[0].includes("уже существует"));

  // Копия, которая не проходит проверку восстановления, не записывается и старые не удаляет.
  const before = readdirSync(dir).sort().join();
  const bad = await backupOnce(db, parseKeyring(`k1:${newKey()}`), patients, policy, new Date("2026-11-30T13:00:00Z"));
  check("a copy that fails the restore check is not saved", !bad.ok && bad.problems.length > 0 && !existsSync(join(dir, "medsync-backup-20261130-130000Z.json")));
  check("...and older copies are kept", readdirSync(dir).sort().join() === before);

  // Расписание: копии не накладываются, остановка ждёт идущую копию.
  let calls = 0;
  let release: () => void = () => undefined;
  const slow = () => { calls++; return new Promise<Awaited<ReturnType<typeof backupOnce>>>((res) => { release = () => res({ ok: true, removed: [], problems: [], ms: 0 }); }); };
  const seen: boolean[] = [];
  const sched = startBackupSchedule(slow, { dir, everyMs: 20, keep: 3 }, (x) => seen.push(x.ok), 5);
  await new Promise((r2) => setTimeout(r2, 120));
  check("runs do not overlap while one is still going", calls === 1);
  const stopping = sched.stop();
  release();
  await stopping;
  check("stop waits for the running copy and reports it", seen.length === 1 && seen[0] === true);
  await new Promise((r2) => setTimeout(r2, 60));
  check("no new runs after stop", calls === 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
  await db.close();
}

let n = 0;
for (const [name, ok] of t) if (!ok) { n++; console.error("FAIL", name); }
console.log(n ? `BAD scheduled-backup (${n})` : `ok scheduled-backup (${t.length})`);
process.exitCode = n ? 1 : 0;
