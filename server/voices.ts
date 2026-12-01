// Шаг 2.6: врач и пациент по голосу, без кнопок. Deepgram сам ролей не знает — он только нумерует голоса (0, 1, …),
// и номера постоянны лишь внутри одного потока. Поэтому на каждый приём открывается один поток, а кто из голосов
// врач, определяется здесь по словам: врач спрашивает, осматривает, назначает и обращается на «вы»; пациент говорит
// о себе («у меня болит», «спасибо, доктор»). Пока данных мало, врачом считается первый голос; когда другой голос
// явно больше похож на врача, роли меняются, и все уже записанные реплики переписываются.
// Врач может поправить роль голоса кнопкой «⇄»; после этого автоматика в этом приёме роли не трогает.
// Всё это живёт только в памяти сервера: звук не сохраняется, после перезапуска поток и карта голосов начинаются заново.
import type { AsrStream, AsrWord } from "./asr/engine";
import type { Line } from "../src/data/script";

export type Role = Line["speaker"];

export interface VoiceSession {
  stream: AsrStream;
  /** Номер голоса → роль. */
  roles: Map<number, Role>;
  /** Номер реплики → номер голоса (чтобы при смене роли поправить все реплики этого голоса). */
  lineVoice: Map<number, number>;
  /** Сумма «похожести на врача» по всем репликам голоса (roleScore). */
  scores: Map<number, number>;
  /** Голоса в порядке, в котором они впервые прозвучали. */
  order: number[];
  /** Текущий голос врача. */
  doctor?: number;
  /** Врач сам задал роль голоса: автоматика больше не меняет роли. */
  manual: boolean;
  lastUsed: number;
}

export const newVoiceSession = (stream: AsrStream, now: number): VoiceSession =>
  ({ stream, roles: new Map(), lineVoice: new Map(), scores: new Map(), order: [], manual: false, lastUsed: now });

export const VOICE_IDLE_MS = 2 * 60_000;
export const MAX_VOICE_SESSIONS = 50;

export class VoiceSessions {
  private sessions = new Map<string, VoiceSession>();
  constructor(private open: () => AsrStream, private idleMs = VOICE_IDLE_MS, private max = MAX_VOICE_SESSIONS) {}

  /** Поток приёма; открывает новый, если его нет или он закрылся (тогда номера голосов начинаются заново). */
  get(visitId: string, now: number): VoiceSession {
    this.sweep(now);
    let s = this.sessions.get(visitId);
    if (s && s.stream.closed) { this.sessions.delete(visitId); s = undefined; }
    if (!s) {
      if (this.sessions.size >= this.max) throw new Error("Слишком много одновременных записей");
      s = newVoiceSession(this.open(), now);
      this.sessions.set(visitId, s);
    }
    s.lastUsed = now;
    return s;
  }

  peek(visitId: string): VoiceSession | undefined {
    const s = this.sessions.get(visitId);
    return s && !s.stream.closed ? s : undefined;
  }

  /** Закрыть поток приёма (ошибка распознавания или приём больше не пишется). */
  drop(visitId: string) {
    this.sessions.get(visitId)?.stream.close();
    this.sessions.delete(visitId);
  }

  /** Закрывает потоки, в которые давно не приходил звук. */
  sweep(now: number) {
    for (const [id, s] of this.sessions) if (now - s.lastUsed > this.idleMs || s.stream.closed) this.drop(id);
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) this.drop(id);
  }

  get size() { return this.sessions.size; }
}

export interface VoiceRun {
  /** undefined — сервис не сказал, чей это голос. */
  voice?: number;
  words: AsrWord[];
}

/**
 * Делит фразу на куски по голосам: «Аллергия есть? Нет.» без паузы между ними становится двумя репликами.
 * Одно слово в начале фразы с другим голосом приклеивается к остальной фразе: страница режет звук по паузам,
 * и такое слово почти всегда — ошибка на стыке (проверка 2026-11-30: «Да.» и «Проходите.» ушли к прежнему голосу).
 */
export function splitByVoice(words: AsrWord[]): VoiceRun[] {
  const runs: VoiceRun[] = [];
  for (const w of words) {
    const last = runs.at(-1);
    if (last && (w.s === undefined || w.s === last.voice)) last.words.push(w);
    else runs.push({ ...(w.s !== undefined ? { voice: w.s } : {}), words: [w] });
  }
  if (runs.length > 1 && runs[0].words.length === 1) {
    const [first, second, ...rest] = runs;
    return [{ ...second, words: [...first.words, ...second.words] }, ...rest];
  }
  return runs;
}

export const runText = (r: VoiceRun) => r.words.map((w) => w.w).join(" ").trim();

// ---- кто из голосов врач: по словам ----
const B = "(?<![\\p{L}])", E = "(?![\\p{L}])";
const rx = (src: string) => new RegExp(src, "u");
/** Признаки речи врача (вес): вопросы и просьбы при осмотре, назначения, обращение на «вы», дозы с режимом приёма. */
const DOCTOR_CUES: [RegExp, number][] = [
  [rx(`${B}(жалуетесь|беспокоит|присаживайтесь|проходите|раздевайтесь|ложитесь|дышите|откройте|покажите)${E}`), 3],
  [rx(`${B}(назнача|добав|увелич|уменьш|оформля|направля|выписыва|измер|смотр|послуша|осмотр)\\p{L}*`), 2],
  [rx(`${B}(вы|вас|вам|ваш\\p{L}*)${E}`), 1.5],
  [rx(`${B}\\p{L}{3,}(ете|ите|йте)${E}`), 1.5],
  [rx(`${B}(мерили|давали|принимали|болели|делали)${E}`), 1.5],
  [rx(`\\d+\\s*(мг|миллиграмм\\p{L}*|мл|миллилитр\\p{L}*).*(раз|утром|вечером|день)`), 2],
  [rx(`${B}(явка|больничн\\p{L}*|анализ\\p{L}*|диагноз|состояние|давление|температур\\p{L}*|аллерги\\p{L}*)${E}`), 1],
  [rx(`${B}(понятно|давайте)${E}`), 1],
];
/** Признаки речи пациента: о себе, обращение к доктору, жалобы от первого лица. */
const PATIENT_CUES: [RegExp, number][] = [
  [rx(`${B}(у меня|мне|меня|я|мой|моя|мое|мои)${E}`), 2],
  [rx(`${B}(доктор|спасибо)${E}`), 2.5],
  [rx(`${B}(болит|болят|кашляю|забываю|чешется|тошнит)${E}`), 2],
  [rx(`${B}(ребенку|у ребенка|сыну|дочке)${E}`), 1.5],
];

/** Насколько реплика похожа на речь врача: больше нуля — на врача, меньше — на пациента. */
export function roleScore(text: string): number {
  const t = text.toLowerCase().replace(/ё/g, "е");
  let s = 0;
  for (const [r, w] of DOCTOR_CUES) if (r.test(t)) s += w;
  for (const [r, w] of PATIENT_CUES) if (r.test(t)) s -= w;
  return s;
}

/** Насколько другой голос должен обогнать нынешнего «врача», чтобы роли поменялись (чтобы роли не прыгали). */
export const SWITCH_MARGIN = 2;

/**
 * Учитывает новую реплику голоса и пересчитывает роли. Возвращает голоса, у которых роль изменилась
 * (их прежние реплики надо переписать). Если врач уже поправлял роли вручную, новый голос — пациент, остальное не трогается.
 */
export function observe(session: VoiceSession, voice: number | undefined, text: string): number[] {
  if (voice === undefined) return [];
  if (!session.order.includes(voice)) session.order.push(voice);
  session.scores.set(voice, (session.scores.get(voice) ?? 0) + roleScore(text));
  if (session.manual) {
    if (!session.roles.has(voice)) session.roles.set(voice, "Пациент");
    return [];
  }
  const score = (v: number) => session.scores.get(v) ?? 0;
  let doctor = session.doctor ?? session.order[0];
  let best = doctor;
  for (const v of session.order) if (score(v) > score(best)) best = v;
  if (best !== doctor && score(best) - score(doctor) >= SWITCH_MARGIN) doctor = best;
  session.doctor = doctor;
  const changed: number[] = [];
  for (const v of session.order) {
    const role: Role = v === doctor ? "Врач" : "Пациент";
    if (session.roles.has(v) && session.roles.get(v) !== role) changed.push(v);
    session.roles.set(v, role);
  }
  return changed;
}

/** Реплики голоса, у которых роль не совпадает с новой (их надо переписать). */
export function linesToRelabel(session: VoiceSession, lines: Line[], voice: number, role: Role): number[] {
  const ids = new Set([...session.lineVoice].filter(([, v]) => v === voice).map(([id]) => id));
  return lines.filter((l) => ids.has(l.id) && l.speaker !== role).map((l) => l.id);
}
