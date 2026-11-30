// Сертификаты для сервера MedSync в сети клиники (шаг 4.2): npm run certs -- --ip 192.168.1.10 [--name medsync.local] [--dir C:\MedSync\certs]
//
// Создаёт (один раз) корневой сертификат клиники и (заново при каждом запуске) сертификат сервера на 397 дней.
// Корневой ограничен частными адресами и указанным именем: даже если его ключ украдут, им нельзя подтвердить
// настоящий сайт в интернете. rootCA.crt устанавливается на ноутбуки врачей (docs/INSTALL_WINDOWS.md, раздел 5).
// Нужен openssl (ставится вместе с Git for Windows).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPrivateIpv4 } from "./lan";

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const ip = arg("--ip");
const name = arg("--name");
const dir = arg("--dir") ?? "C:\\MedSync\\certs";
if (!ip || !isPrivateIpv4(ip)) { console.error("Укажите постоянный адрес сервера в сети клиники: --ip 192.168.x.x (только частный адрес)"); process.exit(2); }
if (name && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name)) { console.error("Неверное имя (--name), пример: medsync.local"); process.exit(2); }

function openssl(a: string[]) {
  const bins = [process.env.OPENSSL, "openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe"].filter(Boolean) as string[];
  for (const b of bins) {
    try { return execFileSync(b, a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  throw new Error("Не найден openssl. Установите Git for Windows (в нём есть openssl) или задайте переменную OPENSSL.");
}

mkdirSync(dir, { recursive: true });
if (!existsSync(join(dir, "ca.key"))) {
  writeFileSync(join(dir, "ca.cnf"), [
    "[req]", "distinguished_name=dn", "x509_extensions=v3_ca", "prompt=no",
    "[dn]", "CN=MedSync clinic CA",
    "[v3_ca]", "basicConstraints=critical,CA:TRUE,pathlen:0", "keyUsage=critical,keyCertSign,cRLSign", "subjectKeyIdentifier=hash", "nameConstraints=critical,@nc",
    "[nc]", "permitted;IP.0=192.168.0.0/255.255.0.0", "permitted;IP.1=10.0.0.0/255.0.0.0", "permitted;IP.2=172.16.0.0/255.240.0.0",
    ...(name ? [`permitted;DNS.0=${name}`] : ["permitted;DNS.0=invalid"]),
  ].join("\n"));
  openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", "ca.key"]);
  openssl(["req", "-x509", "-new", "-key", "ca.key", "-sha256", "-days", "1825", "-config", "ca.cnf", "-out", "rootCA.crt"]);
  console.log(`Создан корневой сертификат клиники: ${join(dir, "rootCA.crt")} (на 5 лет). Его нужно установить на ноутбуки врачей.`);
}
writeFileSync(join(dir, "server.ext"), [
  "basicConstraints=CA:FALSE", "keyUsage=critical,digitalSignature", "extendedKeyUsage=serverAuth", `subjectAltName=IP:${ip}${name ? `,DNS:${name}` : ""}`,
].join("\n"));
openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", "server.key"]);
openssl(["req", "-new", "-key", "server.key", "-subj", "/CN=MedSync", "-out", "server.csr"]);
openssl(["x509", "-req", "-in", "server.csr", "-CA", "rootCA.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "397", "-sha256", "-extfile", "server.ext", "-out", "server.crt"]);
console.log(`Сертификат сервера выпущен на 397 дней для ${ip}${name ? ` и ${name}` : ""}: ${join(dir, "server.crt")}. Перевыпустить заранее: снова npm run certs с теми же параметрами.`);
console.log("Ключ ca.key храните только на сервере: с ним можно выпустить сертификат для любого адреса клиники.");
