// Первый администратор на чистой установке (шаг 4.2): npm run admin:create -- --username admin1 --name "Иванов И. И."
//
// Записывает пользователя прямо в базу (ключ DATA_KEYS и папка базы из .env). Одноразовый пароль и секрет второго
// фактора печатаются ОДИН раз; при первом входе система заставит сменить пароль и подключить второй фактор заново.
// Дальше пользователей создаёт этот администратор в приложении.
import { hashPassword, newTotpSecret } from "../server/auth";
import { USERNAME, otpauthUri, tempPassword, type UserRecord } from "../server/accounts";
import { parseKeyring } from "../server/db/crypto";
import { openFromEnv } from "../server/db/db";
import { migrate } from "../server/db/migrate";
import { loadUsers, saveUser } from "../server/db/user-store";
import { randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const username = (arg("--username") ?? "").toLowerCase();
const name = (arg("--name") ?? "Администратор").trim();
if (!USERNAME.test(username)) { console.error("Укажите имя для входа: --username admin1 (латиница, 3–32 символа)"); process.exit(2); }

const ring = parseKeyring(process.env.DATA_KEYS);
const db = await openFromEnv(process.env);
try {
  await migrate(db);
  const users = await loadUsers(db, ring);
  if (users.some((u) => u.username === username)) throw new Error(`Пользователь ${username} уже есть`);
  if (users.some((u) => u.role === "admin" && !u.disabled) && !args.includes("--another")) throw new Error("Администратор уже есть. Новых пользователей создаёт он в приложении (или запустите с --another).");
  const password = tempPassword();
  const totpSecret = newTotpSecret();
  const u: UserRecord = { id: `u-${randomBytes(8).toString("hex")}`, username, name, role: "admin", passwordHash: await hashPassword(password), totpSecret, assignedPatients: [], setup: "password" };
  await saveUser(db, ring, u);
  console.log(`Создан администратор ${username}. Данные показываются один раз — передайте лично, не пересылайте:`);
  console.log(`  одноразовый пароль: ${password}`);
  console.log(`  секрет второго фактора: ${totpSecret}`);
  console.log(`  ссылка для приложения-аутентификатора: ${otpauthUri(username, totpSecret)}`);
  console.log("При первом входе нужно сменить пароль и заново подключить второй фактор.");
} catch (e) {
  console.error("Ошибка:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await db.close();
}
