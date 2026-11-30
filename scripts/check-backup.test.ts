// Тесты проверки файла копии: правильный ключ — успех; чужой ключ, испорченный файл — отказ; ключ «из сейфа» важнее настроек.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportBackup, serializeBackup } from "../server/db/backup";
import { newKey, parseKeyring } from "../server/db/crypto";
import { openPglite } from "../server/db/db";
import { migrate } from "../server/db/migrate";
import { saveUser } from "../server/db/user-store";
import { PgVisitStore } from "../server/db/visit-store";
import { createVisit } from "../server/visits";

const t: [string, boolean][] = [];
const check = (n: string, ok: boolean) => t.push([n, ok]);
const dir = mkdtempSync(join(tmpdir(), "medsync-check-"));
const key = `k1:${newKey()}`;
const other = `k1:${newKey()}`;
const ring = parseKeyring(key);

const db = await openPglite();
await migrate(db);
await saveUser(db, ring, { id: "u-1", username: "doc1", name: "Врач", role: "doctor", passwordHash: "scrypt$aa$bb", totpSecret: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", assignedPatients: ["p1"] });
await new PgVisitStore(db, ring).save(createVisit("u-1", "p1", "osmotr", true, new Date().toISOString()));
const file = join(dir, "medsync-backup-20261130-120000Z.json");
writeFileSync(file, serializeBackup(await exportBackup(db)));
await db.close();

const run = (env: Record<string, string>, f = file) => new Promise<{ code: number; out: string }>((resolve) => {
  const e = { ...process.env, ...env };
  delete e.CHECK_DATA_KEYS;
  if (env.CHECK_DATA_KEYS) e.CHECK_DATA_KEYS = env.CHECK_DATA_KEYS;
  execFile(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/check-backup.ts", f], { env: e }, (err, stdout, stderr) =>
    resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }));
});

const ok = await run({ DATA_KEYS: key });
check("a good copy with the right key passes and reports what it holds", ok.code === 0 && /приёмов 1/.test(ok.out) && /пользователей 1/.test(ok.out) && /ключ подходит/.test(ok.out));
const wrong = await run({ DATA_KEYS: other });
check("the wrong key is caught", wrong.code === 1 && /ПРОБЛЕМЫ/.test(wrong.out) && /не тот ключ/.test(wrong.out));
const safe = await run({ DATA_KEYS: other, CHECK_DATA_KEYS: key });
check("a key typed in for the check (from the safe) is used instead of the server's", safe.code === 0 && /введённый для проверки/.test(safe.out));
const bad = join(dir, "bad.json");
writeFileSync(bad, readFileSync(file, "utf-8").replace(/"createdAt":"[^"]+"/, '"createdAt":"2020-01-01T00:00:00.000Z"'));
const tampered = await run({ DATA_KEYS: key }, bad);
check("a changed file is refused by its checksum", tampered.code === 1 && /НЕ проверена/.test(tampered.out) && /Контрольная сумма/.test(tampered.out));
const missing = await run({ DATA_KEYS: key }, join(dir, "nope.json"));
check("a missing file is a clear failure", missing.code === 1 && /НЕ проверена/.test(missing.out));
rmSync(dir, { recursive: true, force: true });

let badN = 0;
for (const [n, ok2] of t) if (!ok2) { badN++; console.error("FAIL", n); }
console.log(badN ? `BAD check-backup (${badN}/${t.length})` : `ok check-backup (${t.length})`);
process.exitCode = badN ? 1 : 0;
