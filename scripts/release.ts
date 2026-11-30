// Пакет для установки в клинике (шаг 4.2): npm run release
// Берёт ровно то, что закоммичено (git archive), без .env, data/, node_modules и прочего. Рядом кладёт SHA-256.
// Незакоммиченные изменения в пакет не попадают, поэтому при грязном рабочем дереве сборка отказывается.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf-8" }).trim();
if (git("status", "--porcelain") !== "" && !process.argv.includes("--allow-dirty")) {
  console.error("Есть незакоммиченные изменения. Закоммитьте их: в пакет попадает только закоммиченное.");
  process.exit(1);
}
const version = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string }).version;
const sha = git("rev-parse", "--short=8", "HEAD");
const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
const name = `medsync-${version}-${date}-${sha}`;
mkdirSync("release", { recursive: true });
const zip = join("release", `${name}.zip`);
execFileSync("git", ["archive", "--format=zip", `--prefix=${name}/`, "-o", zip, "HEAD"]);
const sum = createHash("sha256").update(readFileSync(zip)).digest("hex");
writeFileSync(`${zip}.sha256`, `${sum}  ${name}.zip\n`);
console.log(`Пакет: ${zip}\nSHA-256: ${sum}\nПеренесите оба файла на сервер клиники и запустите deploy\windows\install.ps1 или update.ps1 (docs/INSTALL_WINDOWS.md).`);
