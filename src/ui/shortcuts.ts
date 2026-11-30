// Клавиши для работы без мыши (шаг 1.5). Клавиши определяются по физическому положению (event.code), а не по букве:
// на русской раскладке N — это «т», но code всё равно KeyN. Пока врач печатает в поле, одиночные клавиши не перехватываются,
// и сочетания браузера (Ctrl+N, Alt+…) не трогаем.

export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
}

export type VisitAction = "next" | "prev" | "keep" | "remove" | "edit" | "sign" | "help" | "close";
export type LiveAction = "record" | "speaker" | "draft" | "help" | "close";

/** Печатает ли человек сейчас (поле ввода, список, редактируемый текст). */
export function isTypingTarget(t: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean {
  if (!t) return false;
  const tag = (t.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!t.isContentEditable;
}

// Некоторые программы удалённого доступа и автоматизации присылают пустой code. Тогда смотрим на сам символ:
// латинские буквы и цифры, а для нужных нам клавиш — и русские буквы на тех же местах (N = т, R = к, S = ы).
const RU: Record<string, string> = { "т": "KeyN", "к": "KeyR", "ы": "KeyS" };
function codeOf(e: KeyLike): string {
  if (e.code) return e.code;
  const ch = e.key.length === 1 ? e.key.toLowerCase() : "";
  if (/^[a-z]$/.test(ch)) return `Key${ch.toUpperCase()}`;
  if (/^[0-9]$/.test(ch)) return `Digit${ch}`;
  if (ch === "/" || ch === "?") return "Slash";
  return RU[ch] ?? "";
}

const isEnter = (e: KeyLike) => e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter";
const ctrlEnter = (e: KeyLike) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && isEnter(e);
const plain = (e: KeyLike) => !e.ctrlKey && !e.metaKey && !e.altKey;
const isHelp = (e: KeyLike) => plain(e) && e.shiftKey && codeOf(e) === "Slash"; // «?» на английской раскладке, «,» на русской — та же клавиша
const isEscape = (e: KeyLike) => e.key === "Escape" || e.code === "Escape";
const digit = (e: KeyLike) => (/^(Digit|Numpad)([1-9])$/.exec(codeOf(e))?.[2] ?? "");

export function visitShortcut(e: KeyLike, typing: boolean): VisitAction | null {
  if (e.repeat) return null;
  if (isEscape(e)) return "close";
  if (ctrlEnter(e)) return typing ? null : "sign";
  if (typing || !plain(e)) return null;
  if (isHelp(e)) return "help";
  if (codeOf(e) === "KeyN") return e.shiftKey ? "prev" : "next";
  if (e.shiftKey) return null;
  const d = digit(e);
  if (d === "1") return "keep";
  if (d === "2") return "remove";
  if (d === "3") return "edit";
  return null;
}

export function liveShortcut(e: KeyLike, typing: boolean): LiveAction | null {
  if (e.repeat) return null;
  if (isEscape(e)) return "close";
  if (ctrlEnter(e)) return typing ? null : "draft";
  if (typing || !plain(e)) return null;
  if (isHelp(e)) return "help";
  if (e.shiftKey) return null;
  if (codeOf(e) === "KeyR") return "record";
  if (codeOf(e) === "KeyS") return "speaker";
  return null;
}

/** Следующий (dir = 1) или предыдущий (dir = -1) элемент по кругу; если текущего нет в списке — первый (или последний). */
export function stepIndex(count: number, current: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}
