// Проверка public/browser-check.js в поддельном браузере: современный не трогаем, старый получает понятное сообщение.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync("public/browser-check.js", "utf-8");
let bad = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "ok " : "BAD", name);
  if (!ok) bad++;
};

class El {
  children: El[] = [];
  style: Record<string, string> = {};
  textContent = "";
  constructor(public tag: string) {}
  get firstChild() { return this.children[0] ?? null; }
  appendChild(c: El) { this.children.push(c); return c; }
  removeChild(c: El) { this.children = this.children.filter((x) => x !== c); return c; }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}

interface Env { fetch?: boolean; structuredClone?: boolean; promiseAllSettled?: boolean; modules?: boolean; colorMix?: boolean; oklch?: boolean; noCss?: boolean; throwOnCss?: boolean }
function run(env: Env = {}) {
  const root = new El("div");
  root.children.push(new El("p")); // старое содержимое страницы, которое должно исчезнуть
  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => (id === "root" ? root : null),
      body: new El("body"),
      createElement: (tag: string) => {
        const e = new El(tag);
        return env.modules === false && tag === "script" ? e : tag === "script" ? Object.assign(e, { noModule: false }) : e;
      },
    },
    URLSearchParams: function () {},
  };
  if (env.fetch !== false) sandbox.fetch = () => undefined;
  if (env.structuredClone !== false) sandbox.structuredClone = () => undefined;
  if (env.promiseAllSettled === false) sandbox.Promise = function () {};
  if (!env.noCss) {
    sandbox.CSS = {
      supports: (_p: string, v: string) => {
        if (env.throwOnCss) throw new Error("boom");
        if (v.startsWith("color-mix")) return env.colorMix !== false;
        if (v.startsWith("oklch")) return env.oklch !== false;
        return true;
      },
    };
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const texts = root.all().map((e) => e.textContent).filter(Boolean);
  return { flag: sandbox.__medsyncUnsupported as boolean, texts, root };
}

const ok = run();
check("a modern browser is left alone: flag false, page untouched", ok.flag === false && ok.root.children.length === 1 && ok.texts.length === 0);

const noFetch = run({ fetch: false });
check("no fetch: flag set and the page is replaced by the message", noFetch.flag === true && noFetch.root.children.length === 1 && noFetch.texts.some((t) => /не подходит для MedSync/.test(t)));
check("message names what is missing", noFetch.texts.some((t) => /Не поддерживается: fetch\./.test(t)));
check("message says what to do (update, or use Chrome/Edge, or ask the administrator)", noFetch.texts.some((t) => /Обновите браузер/.test(t)) && noFetch.texts.some((t) => /Chrome либо Edge/.test(t)) && noFetch.texts.some((t) => /администратору/.test(t)));
check("old CSS colours (Chrome before 111): blocked", run({ colorMix: false }).flag === true && run({ oklch: false }).flag === true);
check("no CSS.supports at all: blocked", run({ noCss: true }).flag === true);
check("a check that throws counts as unsupported, not as a crash", run({ throwOnCss: true }).flag === true);
check("no modules: blocked", run({ modules: false }).flag === true);
check("no structuredClone: blocked", run({ structuredClone: false }).flag === true);
check("old Promise without allSettled: blocked", run({ promiseAllSettled: false }).flag === true);
const many = run({ fetch: false, colorMix: false });
check("several missing features are all listed", many.texts.some((t) => /fetch, цвета CSS color-mix\./.test(t)));
check("styles are set through the style object, never as markup (strict CSP)", !/innerHTML|setAttribute\(["']style|cssText/.test(src));
check("the script is plain old JavaScript (no arrow functions, let, const or template strings)", !/=>|\blet\b|\bconst\b|`/.test(src.replace(/\/\/.*$/gm, "")));

if (bad) process.exitCode = 1;
