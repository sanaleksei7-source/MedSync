import { isTypingTarget, liveShortcut, stepIndex, visitShortcut, type KeyLike } from "./shortcuts";

let bad = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "ok " : "BAD", name);
  if (!ok) bad++;
};
const k = (code: string, key: string, mods: Partial<KeyLike> = {}): KeyLike => ({ code, key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

check("N moves to the next item", visitShortcut(k("KeyN", "n"), false) === "next");
check("N works on the Russian layout (the key gives «т»)", visitShortcut(k("KeyN", "т"), false) === "next");
check("Shift+N moves back", visitShortcut(k("KeyN", "N", { shiftKey: true }), false) === "prev");
check("1, 2, 3 keep, remove, edit", visitShortcut(k("Digit1", "1"), false) === "keep" && visitShortcut(k("Digit2", "2"), false) === "remove" && visitShortcut(k("Digit3", "3"), false) === "edit");
check("numeric keypad digits work too", visitShortcut(k("Numpad2", "2"), false) === "remove");
check("Shift+1 (a symbol) does nothing", visitShortcut(k("Digit1", "!", { shiftKey: true }), false) === null);
check("Ctrl+Enter signs", visitShortcut(k("Enter", "Enter", { ctrlKey: true }), false) === "sign");
check("Cmd+Enter signs on a Mac", visitShortcut(k("Enter", "Enter", { metaKey: true }), false) === "sign");
check("Ctrl+Enter does not sign while typing in a field", visitShortcut(k("Enter", "Enter", { ctrlKey: true }), true) === null);
check("plain Enter is left to the browser (buttons)", visitShortcut(k("Enter", "Enter"), false) === null);
check("? opens help on the English layout", visitShortcut(k("Slash", "?", { shiftKey: true }), false) === "help");
check("the same key opens help on the Russian layout (it gives «,»)", visitShortcut(k("Slash", ",", { shiftKey: true }), false) === "help");
check("Escape closes", visitShortcut(k("Escape", "Escape"), false) === "close" && visitShortcut(k("Escape", "Escape"), true) === "close");
check("single keys are ignored while typing", visitShortcut(k("KeyN", "n"), true) === null && visitShortcut(k("Digit1", "1"), true) === null);
check("browser shortcuts are not taken (Ctrl+N, Alt+N, Ctrl+1)", visitShortcut(k("KeyN", "n", { ctrlKey: true }), false) === null && visitShortcut(k("KeyN", "n", { altKey: true }), false) === null && visitShortcut(k("Digit1", "1", { ctrlKey: true }), false) === null);
check("a held-down key does not repeat the action", visitShortcut(k("Digit2", "2", { repeat: true }), false) === null);
check("other keys do nothing", visitShortcut(k("KeyA", "a"), false) === null && visitShortcut(k("Digit4", "4"), false) === null);

check("R starts or stops recording, on either layout («к»)", liveShortcut(k("KeyR", "r"), false) === "record" && liveShortcut(k("KeyR", "к"), false) === "record");
check("S switches the speaker («ы» on the Russian layout)", liveShortcut(k("KeyS", "ы"), false) === "speaker");
check("Ctrl+Enter makes the document", liveShortcut(k("Enter", "Enter", { ctrlKey: true }), false) === "draft");
check("live keys are ignored while editing a line", liveShortcut(k("KeyR", "r"), true) === null && liveShortcut(k("Enter", "Enter", { ctrlKey: true }), true) === null);
check("Ctrl+R (reload) and Ctrl+S (save) are left to the browser", liveShortcut(k("KeyR", "r", { ctrlKey: true }), false) === null && liveShortcut(k("KeyS", "s", { ctrlKey: true }), false) === null);

check("typing targets: input, textarea, select, editable text", isTypingTarget({ tagName: "input" }) && isTypingTarget({ tagName: "TEXTAREA" }) && isTypingTarget({ tagName: "SELECT" }) && isTypingTarget({ tagName: "DIV", isContentEditable: true }));
check("buttons and list items are not typing targets", !isTypingTarget({ tagName: "BUTTON" }) && !isTypingTarget({ tagName: "LI" }) && !isTypingTarget(null));

check("next wraps around", stepIndex(3, 2, 1) === 0 && stepIndex(3, 0, 1) === 1);
check("previous wraps around", stepIndex(3, 0, -1) === 2);
check("from outside the list: next is the first, previous is the last", stepIndex(3, -1, 1) === 0 && stepIndex(3, -1, -1) === 2);
check("empty list gives -1", stepIndex(0, -1, 1) === -1);

check("empty code (remote desktop, automation): ? still opens help", visitShortcut(k("", "/", { shiftKey: true }), false) === "help" && visitShortcut(k("", "?", { shiftKey: true }), false) === "help");
check("empty code: N works from the Latin or the Russian letter", visitShortcut(k("", "n"), false) === "next" && visitShortcut(k("", "т"), false) === "next" && visitShortcut(k("", "N", { shiftKey: true }), false) === "prev");
check("empty code: digits and live keys work", visitShortcut(k("", "2"), false) === "remove" && liveShortcut(k("", "к"), false) === "record" && liveShortcut(k("", "s"), false) === "speaker");
check("empty code: other characters do nothing", visitShortcut(k("", "x"), false) === null && liveShortcut(k("", "ж"), false) === null);

if (bad) process.exit(1);
