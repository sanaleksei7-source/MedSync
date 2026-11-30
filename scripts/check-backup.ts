// Проверка файла резервной копии (шаг 4.6): npm run backup:check -- <файл>
//
// Разворачивает копию во временную пустую базу в памяти и проверяет её ключом DATA_KEYS: каждая строка
// расшифровывается, журнал аудита цел, подписанные документы совпадают со своими хэшами. Рабочую базу не открывает,
// поэтому можно запускать, пока сервер работает (в отличие от db:* команд).
//
// Проверка ключа из сейфа: задайте ключ в переменной CHECK_DATA_KEYS (restore-drill.ps1 спрашивает его, не показывая на экране).
// Тогда проверяется именно сохранённая копия ключа, а не та, что лежит в настройках сервера.
import { readFileSync, statSync } from "node:fs";
import { patients } from "../server/patients";
import { parseBackup, restoreBackup, verifyDatabase } from "../server/db/backup";
import { parseKeyring } from "../server/db/crypto";
import { openPglite } from "../server/db/db";

const file = process.argv[2];
if (!file) { console.error("Использование: npm run backup:check -- <файл копии>"); process.exit(2); }
const keySource = process.env.CHECK_DATA_KEYS ? "ключ, введённый для проверки" : "ключ из настроек (DATA_KEYS)";

const started = Date.now();
const db = await openPglite(); // только в памяти
try {
  const ring = parseKeyring(process.env.CHECK_DATA_KEYS ?? process.env.DATA_KEYS);
  const backup = parseBackup(readFileSync(file, "utf-8")); // проверяет контрольную сумму файла
  const r = await restoreBackup(db, backup);
  const v = await verifyDatabase(db, ring, patients);
  const age = (Date.now() - Date.parse(backup.createdAt)) / 3_600_000;
  console.log(`Копия: ${file} (${(statSync(file).size / 1024).toFixed(1)} КБ), сделана ${new Date(backup.createdAt).toLocaleString("ru-RU")} (${age < 48 ? `${age.toFixed(1)} ч` : `${(age / 24).toFixed(0)} дн.`} назад)`);
  console.log(`Восстановлено во временную базу: приёмов ${r.visits}, подписанных ${v.signed}, пользователей ${r.users}. Ключ: ${keySource}.`);
  v.problems.slice(0, 10).forEach((p) => console.log("  -", p));
  if (v.problems.length > 10) console.log(`  … и ещё ${v.problems.length - 10}`);
  console.log(`${v.problems.length === 0 ? "РЕЗУЛЬТАТ: копия восстанавливается, ключ подходит." : `РЕЗУЛЬТАТ: ПРОБЛЕМЫ (${v.problems.length}). Если не расшифровывается ничего — не тот ключ.`} ${((Date.now() - started) / 1000).toFixed(1)} с.`);
  process.exitCode = v.problems.length === 0 ? 0 : 1;
} catch (e) {
  console.error("РЕЗУЛЬТАТ: копия НЕ проверена:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await db.close();
}
