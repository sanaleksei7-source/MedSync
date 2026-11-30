// Назначения по формуляру (шаг 2.5). Название и дозировку врач выбирает щелчком из формуляра; распознанная речь
// только подсказывает, что могло прозвучать. Проверку аллергии и правила подписи повторяет сервер.
import { useState } from "react";
import type { Line } from "../data/script";
import { describe, type FormularyEntry } from "../data/formulary";
import { entryByName, proposalsFrom, rxConflicts, rxLine, searchFormulary, strengthsOf, MAX_INSTRUCTIONS, type Prescription, type RxOp } from "../domain/prescriptions";

interface Props {
  prescriptions: Prescription[];
  allergies: string[];
  /** Видимые реплики разговора: из них берутся подсказки. */
  lines: Line[];
  busy: boolean;
  onOps: (ops: RxOp[]) => Promise<boolean>;
}

interface Picking {
  entry: FormularyEntry;
  strength: string;
  fromLine?: number;
  /** Услышанная доза, которой нет в формуляре: показываем рядом, но не выбираем. */
  heard?: string;
}

export default function PrescriptionPanel({ prescriptions, allergies, lines, busy, onOps }: Props) {
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState<Picking | null>(null);
  const [instructions, setInstructions] = useState("");
  const proposals = proposalsFrom(lines, prescriptions);
  const found = picking ? [] : searchFormulary(query);
  const conflicts = rxConflicts(allergies, prescriptions);
  const conflictOf = (id: string) => conflicts.find((c) => c.rxId === id);

  const pick = (entry: FormularyEntry, fromLine?: number, spoken?: string) => {
    const strengths = strengthsOf(entry.name);
    const ok = spoken && strengths.includes(spoken);
    setPicking({ entry, strength: ok ? spoken : "", ...(fromLine ? { fromLine } : {}), ...(spoken && !ok ? { heard: spoken } : {}) });
    setInstructions("");
    setQuery("");
  };

  const add = async () => {
    if (!picking || !picking.strength) return;
    const ok = await onOps([{ op: "add", drug: picking.entry.name, strength: picking.strength, instructions: instructions.trim(), ...(picking.fromLine ? { fromLine: picking.fromLine } : {}) }]);
    if (ok) setPicking(null);
  };

  return (
    <div className="mb-3 rounded border border-teal-200 bg-teal-50/40 p-3 text-sm" aria-label="Назначения по формуляру">
      <h3 className="font-semibold text-slate-700">Назначения <span className="text-xs font-normal text-slate-500">— препарат и дозировка выбираются из формуляра</span></h3>

      {prescriptions.length > 0 && (
        <ul className="mt-2 space-y-1">
          {prescriptions.map((p) => {
            const c = conflictOf(p.id);
            const open = c && !p.allergyAck;
            return (
              <li
                key={p.id}
                {...(open ? { "data-attn": "rx", "data-rx": p.id, tabIndex: 0 } : {})}
                className={`flex flex-wrap items-center gap-x-2 gap-y-1 rounded px-1.5 py-1 focus-visible:outline-2 focus-visible:outline-red-600 ${open ? "border border-red-300 bg-red-50 text-red-900" : "bg-white"}`}
              >
                <span className="flex-1">
                  {rxLine(p)}
                  {p.fromLine && <span className="ml-1 rounded bg-slate-200 px-1 text-xs text-slate-600">#{p.fromLine}</span>}
                  {c && (open
                    ? <b className="ml-1">⚠ Аллергия на {c.allergen} (та же группа препаратов)</b>
                    : <span className="ml-1 text-xs text-red-700">при аллергии на {c.allergen} — подтверждено врачом</span>)}
                </span>
                {open && (
                  <button disabled={busy} className="rounded border border-red-300 bg-white px-2.5 py-1" onClick={() => onOps([{ op: "ack", id: p.id }])}>
                    Назначение проверено, оставить
                  </button>
                )}
                <button disabled={busy} className={`rounded border bg-white px-2.5 py-1 ${open ? "border-red-300" : ""}`} onClick={() => onOps([{ op: "remove", id: p.id }])}>
                  Убрать
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {!picking && proposals.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-slate-500">Прозвучало в разговоре — проверьте и выберите дозировку:</p>
          <div className="mt-1 flex flex-wrap gap-1">
            {proposals.map((p) => (
              <button key={p.drug} className="rounded border border-teal-300 bg-white px-2 py-1" onClick={() => pick(entryByName(p.drug)!, p.fromLine, p.spokenDose)}>
                + {p.drug}{p.spokenDose ? ` ${p.spokenDose}` : ""} <span className="text-xs text-slate-400">#{p.fromLine}</span>
                {p.spokenDose && !p.doseMatches && <span className="ml-1 text-xs text-amber-700">(такой дозировки нет)</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {!picking && (
        <div className="relative mt-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Найти препарат в формуляре…"
            aria-label="Найти препарат в формуляре"
            className="w-full rounded border bg-white px-2 py-1"
          />
          {found.length > 0 && (
            <ul className="mt-1 rounded border bg-white">
              {found.map((e) => (
                <li key={e.name}>
                  <button className="w-full px-2 py-1 text-left hover:bg-teal-50 focus-visible:bg-teal-50" onClick={() => pick(e)}>
                    <b>{e.name}</b>
                    {e.tradeNames.length > 0 && <span className="text-slate-500"> ({e.tradeNames.join(", ")})</span>}
                    <span className="ml-1 text-xs text-slate-400">{describe(e)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {query.trim().length >= 2 && found.length === 0 && <p className="mt-1 text-xs text-slate-500">В формуляре не найдено.</p>}
        </div>
      )}

      {picking && (
        <div className="mt-2 rounded border bg-white p-2">
          <p>
            <b>{picking.entry.name}</b> <span className="text-xs text-slate-500">{picking.entry.forms.join(", ")}</span>
            {picking.fromLine && <span className="ml-1 rounded bg-slate-200 px-1 text-xs text-slate-600">#{picking.fromLine}</span>}
          </p>
          {picking.heard && <p className="mt-1 text-xs text-amber-800">В разговоре прозвучало «{picking.heard}» — такой дозировки в формуляре нет. Выберите из списка.</p>}
          <div className="mt-1 flex flex-wrap gap-1" role="radiogroup" aria-label="Дозировка">
            {strengthsOf(picking.entry.name).map((s) => (
              <button
                key={s}
                role="radio"
                aria-checked={picking.strength === s}
                className={`rounded border px-2 py-1 ${picking.strength === s ? "border-teal-600 bg-teal-600 text-white" : "bg-white"}`}
                onClick={() => setPicking({ ...picking, strength: s })}
              >
                {s}
              </button>
            ))}
          </div>
          <input
            value={instructions}
            maxLength={MAX_INSTRUCTIONS}
            onChange={(e) => setInstructions(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) { e.preventDefault(); void add(); } }}
            placeholder="Как принимать: например, 3 раза в день, 7 дней"
            aria-label="Как принимать"
            className="mt-2 w-full rounded border px-2 py-1"
          />
          <div className="mt-2 flex gap-2">
            <button disabled={!picking.strength || busy} className="rounded bg-teal-600 px-3 py-1 text-white disabled:opacity-40" onClick={add}>Добавить</button>
            <button className="rounded border px-3 py-1" onClick={() => setPicking(null)}>Отмена</button>
          </div>
        </div>
      )}
    </div>
  );
}
