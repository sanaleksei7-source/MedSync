import { useEffect, useRef, useState } from "react";
import { docs, type DocType } from "../data/script";
import type { VisitView } from "../domain/visit";
import { api, apiAudio, ApiError, type Me } from "../api";
import { CAPTURE_RATE, captureSupported, listInputs, startCapture, type Capture } from "../audio/capture";
import { LevelMeter, describeMicError, type MicInput } from "../audio/mic";
import { Segmenter, toInt16 } from "../audio/segmenter";
import { applySuggestion, doseWarnings, findDrugSuggestions } from "../audio/suggest";
import { FORMULARY_LABEL } from "../data/formulary";
import { holdSession } from "../session/idle";
import { copyText } from "../session/clipboard";
import { isTypingTarget, liveShortcut } from "../ui/shortcuts";
import { Kbd, ShortcutHelp } from "../ui/KeyHelp";

/** Слова, в которых модель сомневается (уверенность ниже порога), подсвечиваются. Порог выбран по малой выборке и требует перепроверки. */
// Порог по умолчанию — для локальной модели (whisper): на 11 записях при 0.7 ловилось 76 % ошибок (20 % ложных тревог).
// У Deepgram своя шкала: сервер присылает свой порог в /api/me (uncertainBelow, раздел 13 docs/ASR_DESIGN.md).
const UNCERTAIN_BELOW_DEFAULT = 0.7;

interface Row {
  id: number; // номер реплики на сервере; у ещё не распознанной — временный отрицательный
  saved: string; // текст, который сейчас хранит сервер (для сравнения при правке)
  speaker: "Врач" | "Пациент";
  text: string;
  words?: { w: string; p: number }[]; // уверенность модели по словам; пропадает, если врач правил текст
  pending: boolean;
  /** Номер голоса в потоке (шаг 2.6): роль строки определена по голосу. */
  voice?: number;
}

type AsrLine = { line: { id: number; speaker: Row["speaker"]; text: string }; words?: { w: string; p: number }[]; voice?: number };

export default function LiveTranscript({
  patientId,
  onBack,
  onDraft,
}: {
  patientId: string;
  onBack: () => void;
  onDraft: (visit: VisitView) => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  // Прерывание записи (микрофон отключили) — отдельное сообщение: его не должны затирать другие ошибки, например сети.
  const [notice, setNotice] = useState("");
  const [speaker, setSpeaker] = useState<Row["speaker"]>("Врач");
  const [type, setType] = useState<DocType>("osmotr");
  const [busy, setBusy] = useState(false);
  const [dropped, setDropped] = useState(0);
  const [editing, setEditing] = useState<number | null>(null);
  const speakerRef = useRef(speaker);
  speakerRef.current = speaker;
  const capture = useRef<Capture | null>(null);
  const segmenter = useRef<Segmenter | null>(null);
  const tempId = useRef(-1);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const visitId = useRef<string | null>(null);
  // Микрофон: выбор устройства, проверка до записи, шкала звука, признак «идёт запись»
  const [inputs, setInputs] = useState<MicInput[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [testing, setTesting] = useState(false);
  const [level, setLevel] = useState(0);
  const [silentFor, setSilentFor] = useState(0);
  const [since, setSince] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [micName, setMicName] = useState("");
  const [perm, setPerm] = useState<string>("unknown");
  const meter = useRef<LevelMeter | null>(null);
  // Куда уходит звук: от этого зависит предупреждение. Пока не знаем — показываем строгий вариант.
  const [asrKind, setAsrKind] = useState<Me["asr"] | undefined>(undefined);
  // Как определяется, кто говорит: переключателем (manual), по голосу (voice) или по словам и очерёдности (words).
  const [speakersMode, setSpeakersMode] = useState<"voice" | "words" | "manual">("manual");
  const byVoice = speakersMode === "voice";
  const autoRoles = speakersMode !== "manual";
  const [uncertainBelow, setUncertainBelow] = useState(UNCERTAIN_BELOW_DEFAULT);
  const [captureAudio, setCaptureAudio] = useState(false);
  /** Сколько разных голосов сервис различил в этом приёме (только при определении по голосу). */
  const [voicesHeard, setVoicesHeard] = useState(0);
  useEffect(() => {
    api<Me>("GET", "/api/me").then((m) => { setAsrKind(m.asr ?? null); setSpeakersMode(m.speakers ?? "manual"); if (typeof m.uncertainBelow === "number") setUncertainBelow(m.uncertainBelow); setCaptureAudio(m.captureAudio === true); }, () => undefined);
  }, []);

  // Пока идёт запись, приложение не выходит само при бездействии: врач говорит с пациентом, а не нажимает кнопки.
  useEffect(() => (recording ? holdSession() : undefined), [recording]);

  const failMsg = (e: unknown) => (e instanceof ApiError ? (e.status === 401 ? "Сессия истекла. Войдите заново." : e.message) : "Не удалось связаться с сервером");
  // Все обращения к серверу идут строго по очереди: реплики не меняются местами, правки не обгоняют распознавание.
  const run = (fn: () => Promise<void>) => { queue.current = queue.current.then(fn).catch((e) => setError(failMsg(e))); };

  // Расшифровку хранит сервер с самого начала: распознанный текст и каждая правка врача попадают в историю правок приёма.
  const ensureVisit = async () => {
    if (!visitId.current) visitId.current = (await api<VisitView>("POST", "/api/visits", { patientId, docType: type })).id;
    return visitId.current;
  };

  const enqueue = (seg: Float32Array) => {
    const tmp = tempId.current--;
    const sp = speakerRef.current;
    setRows((r) => [...r, { id: tmp, saved: "", speaker: sp, text: "", pending: true }]);
    const pcm = toInt16(seg);
    run(async () => {
      try {
        const id = await ensureVisit();
        const res = await apiAudio<{ line?: AsrLine["line"]; words?: AsrLine["words"]; lines?: AsrLine[]; relabeled?: { id: number; speaker: Row["speaker"] }[]; voicesHeard?: number; dropped?: string }>(`/api/visits/${id}/asr`, pcm, { "X-Speaker": sp === "Врач" ? "doctor" : "patient" });
        // По голосу фраза может разделиться на несколько реплик (вопрос врача и короткий ответ без паузы).
        const got: AsrLine[] = res.lines ?? (res.line ? [{ line: res.line, words: res.words }] : []);
        const toRow = (x: AsrLine): Row => ({ id: x.line.id, saved: x.line.text, speaker: x.line.speaker, text: x.line.text, words: x.words, pending: false, ...(x.voice !== undefined ? { voice: x.voice } : {}) });
        if (got.length) setRows((r) => r.flatMap((x) => (x.id === tmp ? got.map(toRow) : [x])));
        // Стало ясно, какой голос — врач: прежние реплики переписаны сервером, показываем так же.
        if (typeof res.voicesHeard === "number") setVoicesHeard(res.voicesHeard);
        const relabeled = new Map((res.relabeled ?? []).map((x) => [x.id, x.speaker]));
        if (relabeled.size) setRows((r) => r.map((x) => (relabeled.has(x.id) ? { ...x, speaker: relabeled.get(x.id)! } : x)));
        else {
          setRows((r) => r.filter((x) => x.id !== tmp));
          setDropped((n) => n + 1);
        }
      } catch (e) {
        setRows((r) => r.filter((x) => x.id !== tmp));
        throw e;
      }
    });
  };

  /** Правка врача уходит на сервер, когда он закончил редактировать строку. */
  /** Сменить роль одной строки (не всего голоса): сервер записывает это в историю правок. */
  const setLineSpeaker = (id: number, speaker: Row["speaker"]) => {
    setRows((all) => all.map((x) => (x.id === id ? { ...x, speaker } : x)));
    sendOps([{ op: "speaker", id, speaker }]);
  };
  const sendOps = (ops: object[], onSaved?: () => void) =>
    run(async () => {
      if (!visitId.current) return;
      await api<VisitView>("POST", `/api/visits/${visitId.current}/lines`, { ops });
      onSaved?.();
    });
  const commitEdit = (id: number) => {
    setEditing(null);
    const r = rows.find((x) => x.id === id);
    if (!r || r.pending || r.text.trim() === r.saved) return;
    if (!r.text.trim()) { remove(id); return; }
    const text = r.text.trim();
    sendOps([{ op: "edit", id, text }], () => setRows((all) => all.map((x) => (x.id === id ? { ...x, saved: text } : x))));
  };
  /** Сменить роль голоса: все его реплики (и следующие фразы) получают другую роль. */
  const swapVoice = (voice: number, role: Row["speaker"]) =>
    run(async () => {
      if (!visitId.current) return;
      const v = await api<VisitView>("POST", `/api/visits/${visitId.current}/voices`, { voice, role: role === "Врач" ? "doctor" : "patient" });
      const byId = new Map(v.lines.map((l) => [l.id, l.speaker]));
      setRows((all) => all.map((x) => (x.voice !== undefined && byId.has(x.id) ? { ...x, speaker: byId.get(x.id)! } : x)));
    });
  const remove = (id: number) => {
    setRows((all) => all.filter((x) => x.id !== id));
    sendOps([{ op: "delete", id }]);
  };

  const stop = () => {
    capture.current?.stop();
    capture.current = null;
    segmenter.current?.flush().forEach(enqueue);
    segmenter.current = null;
    setRecording(false);
    setTesting(false);
    setSince(null);
  };

  const refreshInputs = async () => {
    try {
      const list = await listInputs();
      setInputs(list);
      setDeviceId((cur) => (cur && !list.some((d) => d.id === cur) ? "" : cur)); // выбранный микрофон отключили — вернёмся к системному
    } catch {
      setInputs([]);
    }
  };

  // Проверка микрофона до записи: шкала движется, ничего не распознаётся и не отправляется.
  const stopTest = () => {
    capture.current?.stop();
    capture.current = null;
    setTesting(false);
  };
  const startTest = async () => {
    setError("");
    setNotice("");
    meter.current = new LevelMeter(Date.now());
    try {
      const cap = await startCapture((f) => meter.current?.push(f, Date.now()), {
        deviceId: deviceId || undefined,
        onInterrupt: (reason) => {
          capture.current = null;
          setTesting(false);
          setNotice(`Микрофон отключился (${reason}). Проверьте подключение и нажмите «Обновить список».`);
          void refreshInputs();
        },
      });
      capture.current = cap;
      setMicName(cap.label);
      setTesting(true);
      void refreshInputs(); // после разрешения браузер отдаёт названия устройств
    } catch (e) {
      setError(describeMicError(e));
      void refreshInputs();
    }
  };

  const start = async () => {
    setError("");
    setNotice("");
    if (testing) stopTest();
    try {
      const seg = new Segmenter({ sampleRate: CAPTURE_RATE });
      segmenter.current = seg;
      meter.current = new LevelMeter(Date.now());
      capture.current = await startCapture((frame) => { meter.current?.push(frame, Date.now()); seg.push(frame).forEach(enqueue); }, {
        deviceId: deviceId || undefined,
        onInterrupt: (reason) => {
          // Не теряем то, что уже наговорили: дорасшифровываем остаток и просим начать запись снова.
          capture.current = null;
          segmenter.current?.flush().forEach(enqueue);
          segmenter.current = null;
          setRecording(false);
          setSince(null);
          setNotice(`Запись прервалась (${reason}). Текст выше сохранён. Проверьте микрофон, при необходимости нажмите «Обновить список», и нажмите «Начать запись», чтобы продолжить.`);
          void refreshInputs();
        },
      });
      setMicName(capture.current.label);
      setSince(Date.now());
      setRecording(true);
      void refreshInputs();
    } catch (e) {
      segmenter.current = null;
      setError(describeMicError(e));
      void refreshInputs();
    }
  };

  // Список микрофонов и разрешение: обновляются, когда гарнитуру подключили или отключили.
  useEffect(() => {
    void refreshInputs();
    const md = navigator.mediaDevices;
    md?.addEventListener?.("devicechange", refreshInputs);
    let status: PermissionStatus | undefined;
    navigator.permissions?.query({ name: "microphone" as PermissionName }).then(
      (s) => { status = s; setPerm(s.state); s.onchange = () => { setPerm(s.state); void refreshInputs(); }; },
      () => undefined,
    );
    return () => {
      md?.removeEventListener?.("devicechange", refreshInputs);
      if (status) status.onchange = null;
    };
  }, []);

  // Шкала, таймер записи и «тишина» обновляются пока микрофон включён.
  useEffect(() => {
    if (!recording && !testing) {
      setLevel(0);
      setSilentFor(0);
      setElapsed(0);
      return;
    }
    const t = setInterval(() => {
      const now = Date.now();
      setLevel(meter.current?.value ?? 0);
      setSilentFor(meter.current?.silentFor(now) ?? 0);
      setElapsed(since ? now - since : 0);
    }, 150);
    return () => clearInterval(t);
  }, [recording, testing, since]);

  // Пока идёт запись: пометка во вкладке браузера и защита от случайного закрытия страницы.
  useEffect(() => {
    if (!recording) return;
    const prev = document.title;
    document.title = `● Запись — ${prev}`;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => { document.title = prev; window.removeEventListener("beforeunload", warn); };
  }, [recording]);

  useEffect(() => () => { capture.current?.stop(); }, []);

  const pending = rows.some((r) => r.pending);
  const usable = rows.filter((r) => !r.pending && r.text.trim());

  const makeDraft = async () => {
    stop();
    setBusy(true);
    setError("");
    try {
      if (editing !== null) commitEdit(editing);
      await queue.current; // дожидаемся последних сегментов и правок
      if (!visitId.current || !rows.some((r) => !r.pending && r.text.trim())) throw new Error("Нет текста для документа");
      // Текст уже на сервере; просим составить документ по тому, что хранит сервер.
      const visit = await api<VisitView>("POST", `/api/visits/${visitId.current}/extract`, { docType: type });
      if (!visit.sections) throw new Error("Не удалось составить документ");
      if (visit.sections.length === 0) throw new Error("В разговоре не нашлось фактов для этого документа");
      onDraft(visit);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка сети. Запущен ли сервер (npm run server)?");
    } finally {
      setBusy(false);
    }
  };

  // ---- Работа с клавиатуры (шаг 1.5): R — запись, S — кто говорит, Ctrl+Enter — составить документ ----
  const [help, setHelp] = useState(false);
  const onKey = useRef<(e: KeyboardEvent) => void>(() => undefined);
  onKey.current = (e: KeyboardEvent) => {
    const action = liveShortcut(e, isTypingTarget(document.activeElement as HTMLElement | null) || editing !== null);
    if (!action) return;
    if (action === "close") {
      if (help) { e.preventDefault(); setHelp(false); }
      return;
    }
    if (help) return;
    e.preventDefault();
    if (action === "help") return setHelp(true);
    if (action === "record") {
      if (!captureSupported()) return;
      if (recording) stop();
      else void start();
      return;
    }
    if (action === "speaker") return autoRoles ? undefined : setSpeaker((s) => (s === "Врач" ? "Пациент" : "Врач")); // по голосу переключатель не нужен
    if (action === "draft" && usable.length > 0 && !busy && !pending) void makeDraft();
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Живая запись <span className="text-sm font-normal text-amber-700">(эксперимент)</span></h1>
        <button onClick={() => { stop(); onBack(); }} className="rounded border px-3 py-1 text-sm">Назад</button>
      </div>
      {captureAudio && (
        <div role="alert" className="rounded border-2 border-red-500 bg-red-50 p-3 text-sm text-red-900">
          <b>Режим проверки: звук каждой фразы сохраняется</b> на этом компьютере (ASR_CAPTURE_DIR), чтобы разобрать ошибки
          распознавания. Только вымышленные данные. Удалите папку с записями после проверки.
        </div>
      )}
      {asrKind === "cloud" && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          <b>Звук уходит в облако.</b> Распознавание выполняет внешний сервис Deepgram: ваша речь передаётся на его серверы
          (запрос помечен «не использовать для обучения моделей», но он всё равно покидает компьютер клиники). Говорите
          <b> только вымышленные данные</b>. Для настоящих пациентов это запрещено, пока юрист не подтвердит, что так можно.
        </div>
      )}
      <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        {asrKind === "cloud" ? (
          <>Звук обрабатывает облачный сервис Deepgram, а не компьютер клиники; у нас он нигде не сохраняется.</>
        ) : (
          <>Звук обрабатывается только сервисом распознавания на компьютере клиники (адрес <code>ASR_URL</code>) и нигде не
          сохраняется.</>
        )}{" "}
        Только вымышленные данные: проверка на ошибки и юридическое разрешение ещё не пройдены.
        Распознавание ошибается, особенно в названиях препаратов и числах — <b>проверьте и поправьте каждую строку</b>{" "}
        перед составлением документа. Кнопка «Составить документ» отправляет текст языковой модели (Anthropic) — это отдельный
        шаг, он тоже допустим только для вымышленных данных.
      </div>
      {!captureSupported() ? (
        <p className="text-red-600">Этот браузер не поддерживает захват звука. Откройте демо в Chrome, Edge или Safari.</p>
      ) : (
        <>
          {recording && (
            <div role="status" className="sticky top-16 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 rounded bg-red-600 px-3 py-2 text-sm text-white shadow">
              <span className="animate-pulse">●</span>
              <b>Идёт запись</b>
              <span className="tabular-nums">{String(Math.floor(elapsed / 60000)).padStart(2, "0")}:{String(Math.floor(elapsed / 1000) % 60).padStart(2, "0")}</span>
              {autoRoles ? (
                <span>Врач и пациент — автоматически{voicesHeard > 0 ? ` · слышно голосов: ${voicesHeard}` : ""}</span>
              ) : (
                <span>
                  Говорит: <b>{speaker}</b> <span className="hidden opacity-80 md:inline">(клавиша S — сменить)</span>
                </span>
              )}
              {micName && <span className="truncate opacity-90">{micName}</span>}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="mic" className="text-slate-600">Микрофон</label>
            <select id="mic" disabled={recording || testing} value={deviceId} onChange={(e) => setDeviceId(e.target.value)} className="min-w-0 max-w-full rounded border bg-white px-2 py-1 sm:max-w-sm">
              <option value="">Системный по умолчанию</option>
              {inputs.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
            <button onClick={refreshInputs} disabled={recording || testing} className="rounded border px-3 py-1 disabled:opacity-50">Обновить список</button>
            <button onClick={testing ? stopTest : startTest} disabled={recording} className="rounded border px-3 py-1 disabled:opacity-50">
              {testing ? "Остановить проверку" : "Проверить микрофон"}
            </button>
            {(recording || testing) && (
              <span className="flex items-center gap-2">
                <span role="meter" aria-label="Уровень звука" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)} className="block h-2 w-32 overflow-hidden rounded bg-slate-200">
                  <span className="block h-full bg-teal-500" style={{ width: `${Math.round(level * 100)}%` }} />
                </span>
                {testing && micName && <span className="truncate text-slate-500">{micName}</span>}
              </span>
            )}
          </div>
          {notice && <p role="alert" className="rounded bg-amber-50 p-2 text-sm text-amber-900">{notice}</p>}
          {perm === "denied" && <p className="text-sm text-red-600">Браузер запретил микрофон для этого сайта. Нажмите на значок слева от адреса и разрешите микрофон, затем обновите страницу.</p>}
          {recording && silentFor > 8000 && <p role="alert" className="rounded bg-amber-50 p-2 text-sm text-amber-900">Звука нет уже {Math.floor(silentFor / 1000)} с. Проверьте, что микрофон или гарнитура не выключены и выбран нужный микрофон.</p>}
          {testing && silentFor > 4000 && <p className="text-sm text-amber-800">Шкала не движется. Скажите что-нибудь; если она так и стоит, выберите другой микрофон.</p>}
          <div className="flex flex-wrap items-center gap-3">
            <button onClick={recording ? stop : start} className={`w-full rounded px-4 py-3 text-base text-white sm:w-auto sm:py-2 sm:text-sm ${recording ? "bg-red-600" : "bg-teal-600"}`}>
              {recording ? "■ Стоп" : "● Начать запись"}
            </button>
            {!autoRoles && (
              <>
                <span className="text-sm text-slate-600">Говорит:</span>
                {(["Врач", "Пациент"] as const).map((s) => (
                  <button key={s} onClick={() => setSpeaker(s)} className={`rounded border px-3 py-1 text-sm ${speaker === s ? "bg-slate-800 text-white" : ""}`}>
                    {s}
                  </button>
                ))}
              </>
            )}
            {pending && <span className="text-sm text-slate-500">распознаю…</span>}
          </div>
          {byVoice && voicesHeard === 1 && rows.filter((r) => !r.pending).length >= 4 && (
            <p role="alert" className="rounded bg-amber-50 p-2 text-sm text-amber-900">
              Слышен <b>один голос</b>. Если говорят двое, сервис их не различил — проверьте роли и поправьте нажатием на «Врач:» /
              «Пациент:» у строки. Помогает микрофон ближе к говорящим или гарнитура.
            </p>
          )}
          {speakersMode === "words" && (
            <p className="text-xs text-slate-600">
              Нажмите «Начать запись» — больше ничего не нужно. Кто говорит, MedSync угадывает по словам (врач спрашивает,
              осматривает и назначает, пациент говорит о себе) и по очерёдности реплик. Это догадка: если строка подписана
              неверно, нажмите «Врач:» / «Пациент:» у неё. Перед составлением документа роли ещё раз проверяет языковая модель;
              строки, которые вы поправили сами, она не меняет.
            </p>
          )}
          {byVoice && (
            <p className="text-xs text-slate-600">
              Нажмите «Начать запись» — больше ничего не нужно. Сервис различает голоса, а кто из них врач, MedSync понимает по
              словам: врач спрашивает, осматривает и назначает, пациент говорит о себе. Пока данных мало, врачом считается первый
              голос; когда станет ясно, роли сами поправятся во всех строках. Если всё же ошиблось — «⇄» у строки (тогда роли
              больше не меняются сами). Короткие ответы («Да», «Нет») путаются чаще: проверьте их. Строка появляется примерно
              через столько секунд, сколько длилась фраза.
            </p>
          )}
          <p className="hidden text-xs text-slate-500 md:block">
            Клавиши: <Kbd>R</Kbd> начать или остановить запись{autoRoles ? "" : <> · <Kbd>S</Kbd> сменить говорящего</>} · <Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> составить документ · <Kbd>?</Kbd> все клавиши
          </p>
          {help && (
            <ShortcutHelp
              onClose={() => setHelp(false)}
              items={[
                [<Kbd>R</Kbd>, "начать или остановить запись"],
                ...(autoRoles ? [] : [[<Kbd>S</Kbd>, "сменить, кто говорит: врач или пациент"] as [React.ReactNode, string]]),
                [<><Kbd>Ctrl</Kbd> + <Kbd>Enter</Kbd></>, "составить документ (когда есть текст)"],
                [<><Kbd>Tab</Kbd>, <Kbd>Enter</Kbd></>, "перейти к строке и исправить её; Enter в поле — сохранить"],
                [<Kbd>?</Kbd>, "это окно"],
              ]}
            />
          )}
          {error && <p className="text-sm text-red-600">{error}</p>}
          <section className="rounded bg-white p-4 shadow-sm">
            <h2 className="mb-2 font-medium">Расшифровка</h2>
            {rows.length === 0 && <p className="text-sm text-slate-500">Нажмите «Начать запись» и говорите. Фразы появляются после паузы.</p>}
            <ol className="space-y-1.5 text-sm">
              {rows.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 sm:flex-nowrap">
                  <span className="w-8 shrink-0 text-xs text-slate-400">{r.id > 0 ? `#${r.id}` : ""}</span>
                  {r.pending || r.id < 0 ? (
                    <b className={`w-20 shrink-0 ${r.speaker === "Врач" ? "text-teal-700" : "text-slate-700"}`}>{r.speaker}:</b>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setLineSpeaker(r.id, r.speaker === "Врач" ? "Пациент" : "Врач")}
                      title={`Нажмите, чтобы эта строка стала «${r.speaker === "Врач" ? "Пациент" : "Врач"}» (только эта строка)`}
                      className={`w-20 shrink-0 rounded text-left font-bold hover:bg-slate-100 ${r.speaker === "Врач" ? "text-teal-700" : "text-slate-700"}`}
                    >
                      {r.speaker}:
                    </button>
                  )}
                  {r.voice !== undefined && (
                    <button
                      type="button"
                      onClick={() => swapVoice(r.voice!, r.speaker === "Врач" ? "Пациент" : "Врач")}
                      title={`Голос ${r.voice + 1}: роль определена автоматически. Нажмите, если неверно: все реплики этого голоса станут «${r.speaker === "Врач" ? "Пациент" : "Врач"}»`}
                      aria-label={`Голос ${r.voice + 1}: сменить роль на ${r.speaker === "Врач" ? "Пациент" : "Врач"}`}
                      className="shrink-0 rounded border px-1.5 text-xs text-slate-500"
                    >
                      г{r.voice + 1} ⇄
                    </button>
                  )}
                  {r.pending ? (
                    <span className="text-slate-400">…</span>
                  ) : (
                    <div className="order-last min-w-0 basis-full sm:order-none sm:basis-0 sm:flex-1">
                      {editing === r.id || !r.words ? (
                        <input
                          autoFocus={editing === r.id}
                          value={r.text}
                          onChange={(e) => setRows((all) => all.map((x) => (x.id === r.id ? { ...x, text: e.target.value, words: undefined } : x)))}
                          onBlur={() => commitEdit(r.id)}
                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
                          className="w-full rounded border border-transparent px-1 hover:border-slate-300 focus:border-teal-500"
                          aria-label={`Реплика ${r.id}`}
                        />
                      ) : (
                        <button type="button" onClick={() => setEditing(r.id)} className="w-full cursor-text rounded px-1 text-left hover:bg-slate-50" title="Нажмите, чтобы исправить">
                          {r.words.map((w, i) => (
                            <span
                              key={i}
                              title={w.p < uncertainBelow ? `Модель не уверена (${Math.round(w.p * 100)} %)` : /\d/.test(w.w) ? "Число: проверьте" : undefined}
                              className={w.p < uncertainBelow ? "rounded bg-yellow-200 px-0.5" : /\d/.test(w.w) ? "border-b-2 border-sky-400" : ""}
                            >
                              {w.w}{" "}
                            </span>
                          ))}
                        </button>
                      )}
                      {!r.pending && findDrugSuggestions(r.text).map((x, i) => (
                        <div key={i} className="mt-0.5 text-xs text-amber-800">
                          Возможно, «{x.drug}»{x.hint ? ` (${x.hint})` : ""}, а не «{x.phrase.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")}»?{" "}
                          <button
                            className="rounded border border-amber-400 bg-amber-50 px-1.5"
                            onClick={() => {
                              const text = applySuggestion(r.text, x.phrase, x.drug);
                              setRows((all) => all.map((y) => (y.id === r.id ? { ...y, text, words: undefined } : y)));
                              sendOps([{ op: "edit", id: r.id, text }], () => setRows((all) => all.map((y) => (y.id === r.id ? { ...y, saved: text } : y))));
                            }}
                          >
                            Заменить
                          </button>
                        </div>
                      ))}
                      {!r.pending && doseWarnings(r.text).map((d, i) => (
                        <div key={`dose-${i}`} role="note" className="mt-0.5 rounded bg-orange-50 px-1 text-xs text-orange-900">
                          Доза «{d.said}» для «{d.drug}»: в формуляре {d.usual === "—" ? "нет дозировок в этих единицах" : `бывает ${d.usual}`}. Проверьте, так ли сказано.
                        </div>
                      ))}
                    </div>
                  )}
                  {!r.pending && (
                    <button onClick={() => remove(r.id)} className="ml-auto px-2 text-slate-400 hover:text-red-600 sm:ml-0" aria-label={`Удалить реплику ${r.id}`}>✕</button>
                  )}
                </li>
              ))}
            </ol>
            {rows.some((r) => r.words) && (
              <p className="mt-2 text-xs text-slate-500">
                <span className="rounded bg-yellow-200 px-0.5">жёлтым</span> — слова, в которых модель сомневается;{" "}
                <span className="border-b-2 border-sky-400">подчёркнутые</span> — числа. Модель бывает уверена и в ошибках, поэтому читайте всё.
                Подсказки по препаратам и дозам — по формуляру: {FORMULARY_LABEL}.
              </p>
            )}
            {dropped > 0 && <p className="mt-2 text-xs text-slate-400">Отброшено фрагментов без речи или с шумом: {dropped}</p>}
            {usable.length > 0 && (
              <div className="mt-3 grid gap-2 text-sm sm:flex sm:flex-wrap sm:items-center">
                <select value={type} onChange={(e) => setType(e.target.value as DocType)} className="rounded border px-2 py-1">
                  {(Object.keys(docs) as DocType[]).map((t) => <option key={t} value={t}>{docs[t].label}</option>)}
                </select>
                <button disabled={busy || pending} onClick={makeDraft} className="rounded bg-teal-600 px-3 py-2 text-white disabled:opacity-50 sm:py-1">
                  {busy ? "Составляю…" : "Составить документ"}
                </button>
                <button className="rounded border px-3 py-1" onClick={() => copyText(usable.map((l) => `${l.speaker}: ${l.text}`).join("\n"))}>
                  Копировать текст
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
