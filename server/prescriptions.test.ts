// Назначения по формуляру (шаг 2.5): препарат и доза выбираются щелчком из формуляра, аллергия проверяется по выбранному.
import { patients } from "./patients";
import { applyRxOps, blockersFor, createVisit, documentHash, toView, type Visit } from "./visits";
import { canSign } from "../src/domain/rules";
import { proposalsFrom, rxConflicts, rxLine, searchFormulary, strengthsOf, type Prescription } from "../src/domain/prescriptions";
import { openPglite } from "./db/db";
import { migrate } from "./db/migrate";
import { newKey, parseKeyring } from "./db/crypto";
import { PgVisitStore } from "./db/visit-store";

let bad = 0;
const check = (name: string, ok: boolean) => {
  console.log(ok ? "ok " : "BAD", name);
  if (!ok) bad++;
};

const now = "2026-11-30T10:00:00.000Z";
const ivanova = patients.find((p) => p.id === "p1")!; // аллергия: пенициллин
const petrov = patients.find((p) => p.id === "p2")!; // аллергий нет
const fresh = (patient = "p1"): Visit => createVisit("doc1", patient, "osmotr", true, now);
const allDecided = (v: Visit) => {
  // демо-черновик: все факты без источника отмечаем «оставить», конфликт по реплике подтверждаем — остаются только назначения
  v.sections!.forEach((s, si) => s.statements.forEach((st, i) => { if (st.sourceIds.length === 0) v.decisions[`${si}-${i}`] = { action: "kept" }; }));
  v.ackAllergy = blockersFor(v, ivanova).allergy.map((c) => c.lineId);
};

// ---- справочные функции ----
check("strengths come from the formulary as labels", strengthsOf("амоксициллин").join("|") === "250 мг|500 мг|1000 мг" && strengthsOf("Омез").join("|") === "10 мг|20 мг|40 мг");
check("search finds by start, trade name and sound", searchFormulary("амокс").some((e) => e.name === "амоксициллин") && searchFormulary("нурофен")[0]?.name === "ибупрофен" && searchFormulary("Альмепрозол")[0]?.name === "омепразол");
check("search ignores one-letter input", searchFormulary("а").length === 0);

const L = (id: number, text: string, speaker: "Врач" | "Пациент" = "Врач") => ({ id, speaker, text });
const props = proposalsFrom([L(1, "у меня аллергия на пенициллин", "Пациент"), L(2, "Добавим амоксициллин, по 500 миллиграммов три раза в день."), L(3, "Альмепрозол по 28 мг утром"), L(4, "и ещё амоксициллин потом")]);
check("proposals: doctor's lines only, each drug once", props.map((p) => p.drug).join() === "амоксициллин,омепразол");
check("proposal keeps the spoken dose and says whether the formulary has it", props[0].spokenDose === "500 мг" && props[0].doseMatches && props[0].fromLine === 2 && props[1].spokenDose === "28 мг" && !props[1].doseMatches);
check("drugs already prescribed are not proposed again", proposalsFrom([L(2, "амоксициллин 500 мг")], [{ drug: "амоксициллин" } as Prescription]).length === 0);

// ---- добавление: только из формуляра ----
{
  const v = fresh();
  check("unknown drug is refused", applyRxOps(v, ivanova, [{ op: "add", drug: "чудомицин", strength: "500 мг" }], now) === "Такого препарата нет в формуляре");
  check("a strength not in the formulary is refused («28 мг» омепразола)", applyRxOps(v, ivanova, [{ op: "add", drug: "омепразол", strength: "28 мг" }], now) === "Такой дозировки нет в формуляре");
  check("a line that does not exist is refused", applyRxOps(v, ivanova, [{ op: "add", drug: "омепразол", strength: "20 мг", fromLine: 999 }], now) === "Нет такой реплики");
  check("too long instructions are refused", applyRxOps(v, ivanova, [{ op: "add", drug: "омепразол", strength: "20 мг", instructions: "x".repeat(301) }], now) !== null);
  check("bad shapes are refused", [undefined, [], [null], [{ op: "zap" }], [{ op: "add", drug: 5, strength: "1" }]].every((ops) => applyRxOps(v, ivanova, ops, now) !== null));
  check("all or nothing: one bad op leaves the visit unchanged", applyRxOps(v, ivanova, [{ op: "add", drug: "омепразол", strength: "20 мг" }, { op: "add", drug: "x", strength: "1 мг" }], now) !== null && v.prescriptions.length === 0 && v.changeLog.length === 0);

  check("trade name is stored as the formulary name", applyRxOps(v, petrov, [{ op: "add", drug: "Омез", strength: "20 мг", instructions: " 1 раз утром, 14 дней ", fromLine: 14 }], now) === null
    && v.prescriptions[0].drug === "омепразол" && v.prescriptions[0].instructions === "1 раз утром, 14 дней" && v.prescriptions[0].fromLine === 14 && /^[0-9a-f]{8}$/.test(v.prescriptions[0].id));
  check("adding is written to the change log", v.changeLog.at(-1)?.before === "Назначение: омепразол 20 мг — 1 раз утром, 14 дней");
  check("document line reads «drug strength — instructions»", rxLine(v.prescriptions[0]) === "омепразол 20 мг — 1 раз утром, 14 дней");
  const id = v.prescriptions[0].id;
  check("ack without an allergy conflict is refused", applyRxOps(v, petrov, [{ op: "ack", id }], now) === "Такого конфликта с аллергией нет");
  check("remove works and is logged", applyRxOps(v, petrov, [{ op: "remove", id }], now) === null && v.prescriptions.length === 0 && v.changeLog.at(-1)?.action === "removed");
  check("removing twice: no such prescription", applyRxOps(v, petrov, [{ op: "remove", id }], now) === "Нет такого назначения");
  check("at most 30 prescriptions", applyRxOps(v, petrov, Array.from({ length: 31 }, () => ({ op: "add", drug: "омепразол", strength: "20 мг" })), now) === "Слишком много назначений");
}

// ---- аллергия по выбранным препаратам ----
{
  const v = fresh();
  allDecided(v);
  check("demo visit with all facts decided can be signed", canSign(blockersFor(v, ivanova)));
  applyRxOps(v, ivanova, [{ op: "add", drug: "Флемоксин Солютаб", strength: "500 мг" }, { op: "add", drug: "азитромицин", strength: "500 мг" }], now);
  const b = blockersFor(v, ivanova);
  check("penicillin allergy: Flemoxin (amoxicillin) blocks signing, azithromycin does not", b.allergyRx.length === 1 && b.allergyRx[0].drug === "амоксициллин" && b.allergyRx[0].allergen === "пенициллин" && !canSign(b));
  check("the same drugs for a patient without allergies do not block", blockersFor(v, petrov).allergyRx.length === 0);
  check("aspirin allergy covers Cardiomagnyl picked from the formulary", rxConflicts(["аспирин"], [{ id: "a", drug: "кардиомагнил", strength: "75 мг", instructions: "", addedAt: now }]).length === 1);
  const amox = v.prescriptions.find((p) => p.drug === "амоксициллин")!;
  check("doctor confirms the prescription — signing allowed, confirmation logged", applyRxOps(v, ivanova, [{ op: "ack", id: amox.id }], now) === null && canSign(blockersFor(v, ivanova)) && /подтверждено врачом/.test(v.changeLog.at(-1)!.before));
  const v2 = fresh(); allDecided(v2);
  applyRxOps(v2, ivanova, [{ op: "add", drug: "амоксициллин", strength: "500 мг" }], now);
  check("…or removes it — signing allowed too", applyRxOps(v2, ivanova, [{ op: "remove", id: v2.prescriptions[0].id }], now) === null && canSign(blockersFor(v2, ivanova)));
}

// ---- хэш документа ----
{
  const v = fresh(); allDecided(v);
  const before = documentHash(v, ivanova);
  applyRxOps(v, ivanova, [{ op: "add", drug: "азитромицин", strength: "500 мг", instructions: "1 раз в день, 3 дня" }], now);
  const withRx = documentHash(v, ivanova);
  check("prescriptions are part of the signed text", withRx !== before);
  applyRxOps(v, ivanova, [{ op: "remove", id: v.prescriptions[0].id }], now);
  check("no prescriptions — the hash is the same as before step 2.5", documentHash(v, ivanova) === before);
  check("visit view carries prescriptions", Array.isArray(toView(v, ivanova).prescriptions));
}

// ---- хранение в базе (зашифровано вместе с приёмом) ----
{
  const db = await openPglite();
  await migrate(db);
  const store = new PgVisitStore(db, parseKeyring(`k1:${newKey()}`));
  const v = fresh();
  applyRxOps(v, ivanova, [{ op: "add", drug: "амоксициллин", strength: "500 мг", instructions: "3 раза в день", fromLine: 14 }], now);
  applyRxOps(v, ivanova, [{ op: "ack", id: v.prescriptions[0].id }], now);
  await store.save(v);
  const back = await store.get(v.id);
  check("prescriptions survive a save and load", JSON.stringify(back?.prescriptions) === JSON.stringify(v.prescriptions) && back?.prescriptions[0].allergyAck === true);
  const raw = (await db.query<{ payload: Uint8Array }>("SELECT payload FROM visits WHERE id = $1", [v.id])).rows[0];
  check("drug names are not stored in plain text", !Buffer.from(raw.payload).toString("utf-8").includes("амоксициллин"));
  await db.close();
}

if (bad) process.exit(1);
