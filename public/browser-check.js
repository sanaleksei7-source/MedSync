// Проверка браузера до запуска приложения (шаг 1.4). Написана на старом JavaScript (ES5): она должна выполниться даже в очень
// старом браузере и объяснить, что делать, а не оставить пустую страницу. Проверяются возможности, а не названия браузеров.
(function () {
  var checks = [
    ["модули JavaScript", function () { return "noModule" in document.createElement("script"); }],
    ["Promise.allSettled", function () { return typeof Promise !== "undefined" && typeof Promise.allSettled === "function"; }],
    ["fetch", function () { return typeof fetch === "function"; }],
    ["Array.prototype.at", function () { return typeof Array.prototype.at === "function"; }],
    ["Object.hasOwn", function () { return typeof Object.hasOwn === "function"; }],
    ["structuredClone", function () { return typeof structuredClone === "function"; }],
    ["URLSearchParams", function () { return typeof URLSearchParams === "function"; }],
    ["цвета CSS color-mix", function () { return !!(window.CSS && CSS.supports && CSS.supports("color", "color-mix(in srgb, red, blue)")); }],
    ["цвета CSS oklch", function () { return !!(window.CSS && CSS.supports && CSS.supports("color", "oklch(0.5 0.1 200)")); }]
  ];

  var missing = [];
  for (var i = 0; i < checks.length; i++) {
    var ok = false;
    try { ok = !!checks[i][1](); } catch (e) { ok = false; }
    if (!ok) missing.push(checks[i][0]);
  }
  window.__medsyncUnsupported = missing.length > 0;
  if (!missing.length) return;

  function add(parent, tag, text, css) {
    var el = document.createElement(tag);
    if (text) el.textContent = text;
    if (css) for (var k in css) el.style[k] = css[k]; // через CSSOM: строгая политика безопасности запрещает style="..." в разметке
    parent.appendChild(el);
    return el;
  }

  var root = document.getElementById("root") || document.body;
  while (root.firstChild) root.removeChild(root.firstChild);
  var box = add(root, "div", "", { maxWidth: "36rem", margin: "3rem auto", padding: "0 1rem", fontFamily: "Arial, sans-serif", color: "#0f172a", lineHeight: "1.5" });
  add(box, "h1", "Этот браузер не подходит для MedSync", { fontSize: "1.4rem", margin: "0 0 1rem" });
  add(box, "p", "MedSync работает в современных версиях Google Chrome и Microsoft Edge. Ваш браузер слишком старый или не поддерживает нужные функции, поэтому приложение не запущено.");
  add(box, "p", "Что сделать:", { fontWeight: "bold", margin: "1rem 0 0.25rem" });
  var list = add(box, "ul", "", { margin: "0", paddingLeft: "1.2rem" });
  add(list, "li", "Обновите браузер: в Google Chrome — меню ⋮, «Справка», «О браузере Google Chrome»; в Microsoft Edge — меню ⋯, «Справка и отзывы», «О Microsoft Edge».");
  add(list, "li", "Или откройте MedSync в Chrome либо Edge.");
  add(list, "li", "Если обновить нельзя, обратитесь к администратору клиники.");
  add(box, "p", "Не поддерживается: " + missing.join(", ") + ".", { fontSize: "0.8rem", color: "#475569", marginTop: "1.5rem" });
})();
