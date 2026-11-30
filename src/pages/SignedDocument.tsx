import { docs } from "../data/script";
import { formatPin } from "../data/pin";
import type { VisitView } from "../domain/visit";

export interface Clinic { name: string; address?: string; phone?: string }

/** Номер документа: начало идентификатора приёма, по нему документ находится в системе. */
export const docNumber = (visitId: string) => visitId.slice(0, 8).toUpperCase();
/** Код проверки: начало контрольной суммы; по нему можно сверить бумагу с документом в системе. */
export const checkCode = (hash: string) => hash.slice(0, 16).toUpperCase().replace(/(.{4})(?=.)/g, "$1-");
const date = (iso: string) => new Date(iso).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
const dateTime = (iso: string) => new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Имя файла PDF: вид документа, пациент, дата. Браузер предлагает его при «Сохранить как PDF». */
export function pdfTitle(visit: VisitView): string {
  const when = visit.signed ? visit.signed.signedAt.slice(0, 10) : "";
  return `${docs[visit.docType].label} — ${visit.patient.name} — ${when}`.replace(/[\\/:*?"<>|]/g, " ");
}

/**
 * Подписанный документ: одинаково на экране и на бумаге (A4, стили печати в index.css).
 * Пока подпись демонстрационная, на документе крупно написано, что это образец без юридической силы.
 */
export default function SignedDocument({ visit, lines, clinic }: { visit: VisitView; lines: { title: string; lines: string[] }[]; clinic: Clinic }) {
  const sig = visit.signed;
  const p = visit.patient;
  return (
    <article className="signed-doc max-w-3xl rounded bg-white p-4 shadow-sm md:p-8 print:max-w-none print:rounded-none print:p-0 print:shadow-none">
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1 border-b border-slate-400 pb-2 text-sm print:border-black">
        <div>
          <div className="font-semibold">{clinic.name}</div>
          {clinic.address && <div>{clinic.address}</div>}
          {clinic.phone && <div>Тел.: {clinic.phone}</div>}
        </div>
        <div className="text-right">
          <div>Документ № {docNumber(visit.id)}</div>
          {sig && <div>от {date(sig.signedAt)}</div>}
        </div>
      </header>

      {sig?.demo && (
        <p className="doc-sample mt-3 border-2 border-red-700 p-2 text-center text-sm font-semibold uppercase tracking-wide text-red-800">
          Образец · вымышленные данные · подпись демонстрационная, юридической силы не имеет
        </p>
      )}

      <h1 className="mt-5 text-center text-lg font-bold uppercase tracking-wide">{docs[visit.docType].title}</h1>

      <table className="mt-4 text-sm">
        <tbody>
          <tr><td className="pr-4 align-top text-slate-600 print:text-black">Пациент</td><td className="font-semibold">{p.name}</td></tr>
          <tr><td className="pr-4 align-top text-slate-600 print:text-black">Дата рождения</td><td>{date(p.birthDate)}</td></tr>
          <tr><td className="pr-4 align-top text-slate-600 print:text-black">ПИН</td><td className="font-mono">{formatPin(p.pin)}</td></tr>
        </tbody>
      </table>

      <div className="mt-4 space-y-3">
        {lines.map((s) => (
          <section key={s.title} className="doc-section">
            <h2 className="text-sm font-bold">{s.title}</h2>
            <ul className="list-disc pl-5 text-sm leading-relaxed">{s.lines.map((t, i) => <li key={i}>{t}</li>)}</ul>
          </section>
        ))}
      </div>

      {sig && (
        <footer className="doc-signature mt-8 border-t border-slate-400 pt-3 text-sm print:border-black">
          <div className="flex flex-wrap justify-between gap-x-6 gap-y-1">
            <div>Врач: <span className="font-semibold">{sig.signer}</span></div>
            <div>Подписано: {dateTime(sig.signedAt)}</div>
          </div>
          <div className="mt-2 text-xs">
            <div>Подпись: {sig.demo ? "демонстрационная (не ЭЦП)" : sig.scheme}</div>
            <div>Код проверки: <span className="font-mono font-semibold">{checkCode(sig.hash)}</span></div>
            <div className="break-all font-mono text-[10px] text-slate-600 print:text-black">SHA-256: {sig.hash}</div>
          </div>
        </footer>
      )}
    </article>
  );
}
