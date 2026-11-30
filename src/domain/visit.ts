import type { Prescription } from "./prescriptions";
// Приём (visit): запись, которую держит СЕРВЕР. Браузер и приложение только показывают её и присылают действия врача.
// Подписывается то, что хранит сервер, а не то, что прислал клиент.
import type { DocType, Line, Section } from "../data/script";
import type { Action, Decisions } from "./rules";
import type { PatientView } from "./patient";

export interface ChangeEntry {
  time: string; // ISO
  action: Action;
  before: string;
  after?: string;
}

/** Одно изменение расшифровки: кто, когда, какая реплика и что было до и после (шаг 3.6). */
export type LineOp = "asr" | "add" | "edit" | "delete" | "speaker";
export interface LineChange {
  time: string; // ISO
  actor: string; // id пользователя
  lineId: number;
  op: LineOp; // asr — реплика пришла из распознавания речи; add — набрана вручную
  before?: string;
  after?: string;
}

export interface SignedInfo {
  hash: string;
  signature: string;
  signedAt: string; // ISO
  signer: string;
  scheme: string;
  demo: boolean;
}

/** Что сервер отдаёт клиенту. */
export interface VisitView {
  id: string;
  patientId: string;
  patient: PatientView;
  docType: DocType;
  source: "demo" | "live";
  status: "draft" | "signed";
  lines: Line[];
  sections: Section[] | null; // null — черновик ещё не составлен
  decisions: Decisions;
  ackAllergy: number[];
  changeLog: ChangeEntry[];
  /** История правок расшифровки (видит только врач-владелец; аудитор видит то же без текста в журнале аудита). */
  lineLog: LineChange[];
  /** Назначения, выбранные из формуляра (шаг 2.5). */
  prescriptions: Prescription[];
  signed?: SignedInfo;
}
