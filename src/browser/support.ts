// Какой браузер у врача и проверяли ли мы в нём MedSync. Жёсткая проверка («не запустится вообще») — в public/browser-check.js
// (по возможностям, до загрузки приложения). Здесь — мягкое предупреждение для браузеров, которые запускаются, но не проверялись.

export type BrowserStatus = "tested" | "likely" | "old" | "untested";
export interface BrowserInfo {
  name: string;
  major: number;
  status: BrowserStatus;
}

/** Первая версия Chrome и Edge, с которой работает вёрстка (Tailwind 4: color-mix, oklch). */
export const MIN_CHROMIUM = 111;

const ver = (ua: string, re: RegExp) => {
  const m = re.exec(ua);
  return m ? parseInt(m[1], 10) : 0;
};

export function classifyBrowser(ua: string): BrowserInfo {
  const edge = ver(ua, /Edg\/(\d+)/);
  if (edge) return { name: "Microsoft Edge", major: edge, status: edge >= MIN_CHROMIUM ? "tested" : "old" };

  // Другие браузеры на движке Chromium (Яндекс Браузер, Opera, Samsung Internet) называют себя Chrome, но не проверялись.
  const other = /OPR\/(\d+)|YaBrowser\/(\d+)|SamsungBrowser\/(\d+)|Vivaldi\/(\d+)|Brave\//.exec(ua);
  const chrome = ver(ua, /Chrome\/(\d+)/);
  if (other && chrome) {
    const name = /YaBrowser/.test(ua) ? "Яндекс Браузер" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Vivaldi/.test(ua) ? "Vivaldi" : "Brave";
    return { name, major: chrome, status: chrome >= MIN_CHROMIUM ? "likely" : "old" };
  }
  if (chrome) return { name: "Google Chrome", major: chrome, status: chrome >= MIN_CHROMIUM ? "tested" : "old" };

  const firefox = ver(ua, /Firefox\/(\d+)/);
  if (firefox) return { name: "Mozilla Firefox", major: firefox, status: "untested" };
  if (/Safari\//.test(ua) && /Version\/(\d+)/.test(ua)) return { name: "Safari", major: ver(ua, /Version\/(\d+)/), status: "untested" };
  return { name: "этот браузер", major: 0, status: "untested" };
}

/** Текст предупреждения, или null, если браузер проверен и подходит. */
export function browserNotice(b: BrowserInfo): string | null {
  switch (b.status) {
    case "tested":
      return null;
    case "likely":
      return `MedSync проверен в Chrome и Edge. ${b.name} работает на том же движке и, скорее всего, подойдёт, но мы его не проверяли. Если что-то работает не так, откройте MedSync в Chrome или Edge.`;
    case "old":
      return `Версия браузера устарела (${b.name} ${b.major}). Обновите Chrome или Edge до актуальной версии: иначе часть функций может не работать.`;
    default:
      return `MedSync проверен только в Chrome и Edge. В ${b.name} часть функций (особенно запись с микрофона) может работать иначе или не работать. Используйте Chrome или Edge.`;
  }
}
