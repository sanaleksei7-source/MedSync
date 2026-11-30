import { browserNotice, classifyBrowser } from "./support";

let bad = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "ok " : "BAD", name);
  if (!ok) bad++;
};
const UA = {
  chrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  chromeOld: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Safari/537.36",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.2210.91",
  edgeOld: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/105.0.0.0 Safari/537.36 Edg/105.0.1343.53",
  yandex: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 YaBrowser/23.11.0.0 Safari/537.36",
  opera: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36 OPR/104.0.0.0",
  firefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0",
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  ie: "Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko",
};

const c = classifyBrowser(UA.chrome);
check("Chrome 120 is tested", c.name === "Google Chrome" && c.major === 120 && c.status === "tested" && browserNotice(c) === null);
const e = classifyBrowser(UA.edge);
check("Edge 120 is tested (not mistaken for Chrome)", e.name === "Microsoft Edge" && e.major === 120 && e.status === "tested");
check("Chrome 100 is too old", classifyBrowser(UA.chromeOld).status === "old");
check("Edge 105 is too old", classifyBrowser(UA.edgeOld).status === "old");
const y = classifyBrowser(UA.yandex);
check("Yandex Browser is recognised as another Chromium browser", y.name === "Яндекс Браузер" && y.status === "likely");
check("Opera is recognised as another Chromium browser", classifyBrowser(UA.opera).name === "Opera" && classifyBrowser(UA.opera).status === "likely");
check("Firefox is untested", classifyBrowser(UA.firefox).name === "Mozilla Firefox" && classifyBrowser(UA.firefox).status === "untested");
check("Safari is untested", classifyBrowser(UA.safari).name === "Safari" && classifyBrowser(UA.safari).status === "untested");
check("an unknown browser is untested", classifyBrowser(UA.ie).status === "untested" && classifyBrowser("").status === "untested");
check("untested notice recommends Chrome or Edge and mentions the microphone", /Chrome или Edge/.test(browserNotice(classifyBrowser(UA.firefox)) ?? "") && /микрофона/.test(browserNotice(classifyBrowser(UA.firefox)) ?? ""));
check("old notice names the browser and version", /Chrome 100/.test(browserNotice(classifyBrowser(UA.chromeOld)) ?? ""));
check("likely notice says it was not tested", /не проверяли/.test(browserNotice(y) ?? ""));

if (bad) process.exit(1);
