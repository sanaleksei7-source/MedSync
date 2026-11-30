import { useEffect, useRef } from "react";

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="rounded border border-slate-300 bg-white px-1 font-mono text-[0.7rem] text-slate-700">{children}</kbd>;
}

/** Окно со списком клавиш. Открывается клавишей «?», закрывается Esc или кнопкой. */
export function ShortcutHelp({ items, onClose }: { items: [React.ReactNode, string][]; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => prev?.focus?.();
  }, []);
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="keys-title" className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded bg-white p-5 shadow-lg" onClick={(e) => e.stopPropagation()}>
        <h2 id="keys-title" className="mb-3 font-semibold">Клавиши</h2>
        <table className="w-full text-sm">
          <tbody>
            {items.map(([keys, what], i) => (
              <tr key={i} className="border-t first:border-t-0">
                <td className="whitespace-nowrap py-1.5 pr-4">{keys}</td>
                <td className="py-1.5 text-slate-700">{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-slate-500">Раскладка не важна: клавиши работают и на русской. Пока вы печатаете в поле, буквы и цифры не перехватываются.</p>
        <button ref={closeRef} onClick={onClose} className="mt-3 rounded border px-3 py-1.5 text-sm">Закрыть (Esc)</button>
      </div>
    </div>
  );
}
