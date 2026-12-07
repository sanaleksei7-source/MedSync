# Speech recognition on clinic hardware — design

Implements decision record D1 from `docs/PHASE1_ARCHITECTURE.md`. Status: the application side is built and tested, and a first real run has been done with whisper.cpp and the `small` model on a CPU-only laptop (section 7). Everything outside section 7 is still a plan or a rough estimate. Fictional data only.

## 1. Architecture

```
Doctor's browser                  MedSync Node server                 ASR service (clinic machine)
┌─────────────────────┐  PCM      ┌──────────────────────┐  WAV       ┌─────────────────────────┐
│ microphone          │ 16 kHz    │ POST /api/asr        │ multipart  │ whisper.cpp "whisper-   │
│ → AudioWorklet      │ mono      │ • session + role     │ → /inference│  server" (or compatible)│
│ → pause segmenter   ├──────────►│ • size / rate limits │───────────►│ Whisper-class model     │
│ → editable transcript│ per phrase│ • silence + noise    │  {text}    │ bound to 127.0.0.1      │
└─────────────────────┘           │   filter             │◄───────────┴─────────────────────────┘
                                  │ • audit: seconds only│
                                  └──────────────────────┘
```

- **Capture:** the browser records at 16 kHz mono with an AudioWorklet (`public/pcm-worklet.js`). Sound is never played back, never written to a file, never stored in the browser.
- **Segmentation:** `src/audio/segmenter.ts` cuts the stream at pauses (0.7 s), keeps 0.3 s of lead-in, caps a segment at 25 s, drops clicks shorter than 0.4 s of voiced sound, and adapts its loudness threshold to room noise. Silence is never sent. This also reduces the model's "hallucinations".
- **Server:** `POST /api/asr` (`server/app.ts`) needs a logged-in doctor, accepts raw 16-bit PCM only (0.3–30 s), limits 60 segments per user per minute, rejects silence by loudness, drops known Whisper hallucination phrases ("Продолжение следует", "Субтитры…", "Спасибо за просмотр"), and returns the text. It records only the duration of each segment in the audit log.
- **Engine:** `server/asr/engine.ts`. `HttpWhisperEngine` talks to a whisper.cpp-compatible `POST /inference` (multipart file, `language=ru`, `response_format=json`, answer `{"text": "..."}`). `MockEngine` (`ASR_ENGINE=mock`) returns a clearly labelled test string so the microphone path can be checked without a model.
- **Local-only rule (enforced in code):** `ASR_URL` must point to the same machine. A LAN address (10.x, 192.168.x, 172.16–31.x) is accepted only with `https`. Any other host is refused unless `ASR_ALLOW_REMOTE=1` **and** `https` — meant for a legally approved in-country service only. The server refuses to start with an unsafe address.
- **Speaker labels:** automatic voice separation is not used (tested in section 12: it does not work on per-phrase requests). The "Врач / Пациент" buttons stay; the label is the one selected when the phrase ends. A realistic upgrade is two microphones (one per speaker) so the channel decides the speaker.
- **Output:** numbered lines `{id, speaker, text}`, the same format the rest of the app uses. The doctor can edit or delete any line before "Составить документ"; the page blocks drafting while phrases are still being recognized.

Configuration (`.env`, not committed):

```
ASR_URL=http://127.0.0.1:8080        # whisper.cpp server on this machine
# ASR_ENGINE=mock                    # test the microphone path without a model
```

## 2. Model and hardware (proposal, not measured)

| Tier | Where it runs | Model | Rough memory | What to expect |
|---|---|---|---|---|
| A: pilot on a doctor's PC | CPU only, modern 6–8 cores, 16 GB RAM | Whisper `small` (≈244 M parameters), or `medium` | `small`: about 1–2 GB; `medium`: about 3–5 GB | `small` is usually faster than real time on such a CPU but is the least accurate on Russian medical terms. `medium` is slower and may be close to real time. Fine for trying the workflow, **not** a basis for trusting drug names or doses |
| B: clinic server with a GPU | NVIDIA GPU with 8 GB+ VRAM (12 GB comfortable) | Whisper `large-v3` or `large-v3-turbo` | roughly 4–10 GB VRAM depending on the runtime and precision | The best open option for Russian. Typically many times faster than real time on a GPU |

Delay per minute of audio: with the pause-based design, a phrase appears after the speaker pauses plus the processing time for that phrase. As a very rough planning figure from general experience (not measured here): Tier B well under 10 s of processing per minute of audio; Tier A between a few seconds and about one minute per minute of audio depending on model and CPU. **Do not rely on these numbers.** `npm run asr:eval` reports the real-time factor (processing time ÷ audio length) on the actual machine; a factor below 1 means keeping up with the conversation.

Notes:
- Kyrgyz: general open models handle it poorly or not at all. Treat Kyrgyz as a later project with its own test set and probably fine-tuning.
- Where weights come from: download the model file once from the project's official source, record its SHA-256, keep it outside synced folders (OneDrive), and run the service with no internet access afterwards.
- Questions I need answered: see §6.

## 3. How to measure accuracy before anyone trusts it

Tool: `npm run asr:eval -- <folder>` (`scripts/asr-eval.ts`, metrics in `server/asr/metrics.ts`, 19 tests on the metric code).

**Test set (to be built, fictional only):**
- At least 3 hours of audio, at least 10 speakers (men and women, doctors, Russian with Kyrgyz and other accents), scripted realistic visits read aloud by doctors or volunteers, never real patients.
- Real clinic conditions: room noise, door, phone, fan, a second voice, fast speech, quiet speech, a mask.
- Reference transcripts typed by two people; disagreements resolved. Numbers written as digits.
- A separate set of silence and noise recordings (`silence-*.wav`) to measure invented text.
- Format: WAV, 16-bit, mono, 16 000 Hz (`ffmpeg -i in.mp3 -ac 1 -ar 16000 out.wav`).
- Replace `server/asr/lexicon.ts` with the clinic's real drug list, including trade names.

**What is measured (per file and overall):**
- **WER / CER** (word / character error rate) — general accuracy.
- **Drug recall** — every drug name in the reference must appear in the output (stem match).
- **Number recall** — every number (temperature, pulse, dose) must match exactly; "88" heard as "80" counts as a miss. This is the metric that matters most for patient safety.
- **Negation errors** — lost or added "не / нет / без" (changes the meaning: "аллергии нет" versus "аллергия").
- **Invented words per minute of silence** — hallucinations.
- **Real-time factor** — speed on the real hardware.

**Proposed starting acceptance bars — hypotheses to agree with practising doctors, not established facts:** WER ≤ 12 %, drug recall ≥ 98 %, number recall ≥ 98 %, negation errors ≤ 1 per 100 negations, ≤ 1 invented word per minute of silence, real-time factor ≤ 0.5. Run the same set on every candidate model and size, plus a noisy variant, and repeat after any model, runtime or settings change.

**Even if every bar is met,** the doctor still reads and corrects the text. The editable transcript and the source-tracking in the document exist because no speech model is error-free.

## 4. Remaining privacy and safety risks in this design

| # | Risk | Status / mitigation |
|---|---|---|
| 1 | Audio leaves the clinic | Mitigated in code: loopback only, LAN only over https, anything else refused. Still depends on correct deployment |
| 2 | Plain-text audio on a LAN | `http` refused for LAN addresses; `https` certificates must be set up by the operator |
| 3 | **Temporary files in the ASR service.** whisper.cpp's server can write temporary audio files (for example when it converts formats). Our client sends ready WAV, so conversion should not be needed, but this is **not verified** | Check the options of the exact version you install; do not enable format conversion; point any temp directory to a RAM disk or an encrypted folder; confirm by watching the folder during a test |
| 4 | **Logs in the ASR service or its console** might print recognized text | Not verified. Run it with logging off or redirected to nowhere, as a separate OS user; our own server logs only segment durations |
| 5 | **The project folder is inside OneDrive** (`Рабочий стол` is synced), so `data/`, models and any temp files would upload to the cloud | Keep `data/`, model files and temp folders outside synced locations on any machine that sees real data |
| 6 | Audio or text in swap / page file / hibernation file | Full-disk encryption (BitLocker) on the clinic machine |
| 7 | **Clipboard**: "Копировать текст" puts the transcript in the clipboard, and Windows clipboard history (Win+V) can keep it | Disable clipboard history on clinic machines, or remove the button for real use |
| 8 | **Transcript edits are not audited.** The doctor can change a line and nothing records who changed what | Gap. Needs server-held drafts with an edit history (Phase 1 limitation 1) |
| 9 | **The separate "Составить документ" step sends the transcript to a language model (Anthropic).** Speech recognition being local does not fix this | Remains blocked by D2 and the legal answer; needs de-identification and a processing agreement, or a model inside the jurisdiction |
| 10 | Whisper invents text on silence or noise | Mitigated by the segmenter, loudness gate and phrase filter. The filter is a short list and will not catch everything; measured by the silence set |
| 11 | Recognition errors on drug names, numbers and negations | Editable transcript, and the document's sourcing and allergy check. The allergy check works on the transcript text, so a misheard drug name can hide a conflict |
| 12 | Wrong speaker label | Manual switch; a mislabelled line can change "со слов пациента" |
| 13 | Supply chain: model weights, whisper.cpp binary, npm packages | Pin versions, record checksums, download from the official source only, review before installing |
| 14 | Recording consent and retention | Legal questions 3 and 5 in `docs/LEGAL_QUESTIONS_RU.md`. Audio is not stored, which sidesteps retention but not consent |
| 15 | Microphone permission and shared machines | The browser asks per site; use named user accounts on clinic PCs |
| 16 | Session cookie and rate limits protect the endpoint, but a logged-in doctor's machine that is compromised can submit audio | Normal endpoint security; out of scope here |

## 5. Verification done so far

- 28 checks for the engine layer: WAV build and parse, rejection of wrong formats, the local-only address policy (including a look-alike host and `172.32.x`), hallucination phrases, a fake whisper.cpp-style server (multipart request, `language=ru`, trimmed text, error handling).
- 19 checks for the accuracy metrics (WER, CER, drug recall, number recall, negations, hallucination rate).
- 11 checks for the pause segmenter on synthetic audio, run repeatedly because the test noise is random. They found and fixed a real flaw (short clicks were passing as speech).
- 16 new checks in the server integration test for `/api/asr`: login, role, content type, sample rate, odd and too-short and too-long lengths, silence skipped without calling the engine, hallucination dropped, engine failure not leaking details, service-not-configured, duration-only audit records, no text in the audit log, per-user rate limit.
- Browser: the audio worklet loads under the strict content-security policy and delivers 128-sample 32-bit float frames from a 16 kHz context.
- **Not verified:** a real microphone, a real speech model, the speed and accuracy of anything, the signed-in "Живая запись" page in a browser, and whisper.cpp's actual options and temp-file behaviour.

## 6. What I need from you

1. **Hardware at the clinic:** is there a PC or server with an NVIDIA GPU (which model, how much VRAM)? If not, how many CPU cores and how much RAM does the doctor's computer have? This decides Tier A or B.
2. **May I download a model for a real test?** I will not fetch weights without your OK. I would need to: install or download a whisper.cpp build and one model file (for example `small`, a few hundred MB; `large-v3` is a few GB), from the official project pages, and then run the service on your computer. Tell me the model, source and size you accept.
3. **Some real-sounding audio** to measure with: even 20–30 minutes of fictional scripted visits recorded by you or colleagues, in WAV, is a useful first set.
4. **Network:** will doctors' computers talk to one clinic server (then the ASR service needs https inside the clinic) or each run their own (then localhost is enough)?

## 7. First real measurements (2026-11-26)

**Setup.** whisper.cpp b5907 Windows CPU build, `ggml-small.bin` (SHA-256 checked), on an Intel Core Ultra 5 125U (12 cores, 15 GB RAM, no discrete GPU). Test audio: 5 fictional sentences generated with the Windows Russian voice (clean, not a real voice) plus 3 silence or noise files. This is a pipeline check, not an accuracy result: five clean sentences prove nothing about real clinic audio. Real voices will be worse.

**What worked.** Microphone to screen works end to end. Numbers on clean speech were exact ("37,8", "88", "120", "80", "500"), and no "не / нет" was lost.

**What failed, with the actual model output:**
- Drug names were spelled wrongly: "Амоксицилин", "пеницелин", "фурацелина". Drug recall on the 5 sentences was about 33 %. A misspelled drug can slip past the allergy check.
- A medical phrase was broken: "зев гиперемирован" became "Зевги перемирован".
- Silence and noise produced invented text: "Редактор субтитров А.Семкин" (filtered by the phrase list), "[звук сито-сито-сито]" and "[звук растрейки]" (now dropped as sound annotations). On a later run with different request settings the same noise files gave empty text, so the behaviour is not stable from run to run.
- In the first live test with a real voice, the doctor's "тридцать семь и восемь" came out as **"378"** (decimal point lost), and two extra lines the doctor did not say appeared ("-У тебя был с ней. -Угу." and "Вот именно, да мир, чан?"). These may be real background sound or invention; the page cannot tell which.
- **Speed.** Plain request: about 7 s for 6.6 s of audio (about 1× real time). With per-word confidence: about 13 s (about 2×). That is slow for a live feel on this CPU.

**Findings that shaped the design:**
- The model is **confident when it is wrong**. For the invented noise text it reported a no-speech probability near 0.00003 and a high average confidence. Filtering by "was this speech?" does not catch it.
- **Per-word confidence is still useful.** In "Амоксицилин" the pieces scored 0.20, 0.30 and 0.41, while correct words scored about 0.99. The page now highlights words below 0.5 in yellow. The 0.5 threshold is a guess and must be tuned on the real test set.
- A **vocabulary hint** (the `prompt` field with drug names) did **not** help and made two names worse, so it is not used.
- A bigger model is the real fix for spelling, but on this CPU even `small` is about real time, so `medium` or `large-v3-turbo` need a GPU.

**What was added in response:**
1. Per-word confidence is returned and shown (yellow for uncertain words). It costs about double the waiting time here, so it can be turned off with `ASR_CONFIDENCE=0`.
2. Every number is underlined, so the doctor checks digits such as "378".
3. If a recognized word is very close to a drug in the list, the page suggests the drug, and the doctor accepts with one click. Nothing is replaced automatically. Examples covered by tests: "Амоксицилин", "амексицилин", "пеницелин", "фурацелина", "фуроцелина". The drug list is a demo list (`src/data/drugs.ts`); the clinic's own formulary must replace it.
4. Text made only of a sound annotation, such as "[звук растрейки]" or "(смех)", is dropped.

**Still open:**
- (Real-voice results are in section 9.)
- Real recordings from real voices in a real room (you offered 20–30 minutes of fictional visits).
- A GPU machine and a larger model, then the same test.
- Deciding the confidence threshold from data.
- Whether to add a stricter loudness rule or a trained voice-activity model in the browser to keep background voices out.
- The suggestion step depends on the drug list; a drug missing from the list gets no suggestion.

## 8. Settings

| Variable | Meaning |
|---|---|
| `ASR_URL` | address of the speech service (same machine, or https inside the clinic network) |
| `ASR_ENGINE=mock` | labelled test strings instead of a model |
| `ASR_CONFIDENCE=0` | do not request per-word confidence (about twice as fast on a weak CPU, no yellow highlights) |
| `ASR_ALLOW_REMOTE=1` | allow a non-local https address; only with legal approval |
| `ASR_ENGINE=deepgram` + `DEEPGRAM_API_KEY` + `DEEPGRAM_ACK_CLOUD=1` | **cloud** speech recognition by Deepgram (section 10); the server refuses to start without the acknowledgement |
| `DEEPGRAM_REGION`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE` | `us` or `eu`; model (default `nova-3`); language (default `ru`) |
| `DEEPGRAM_ALLOW_PRODUCTION=1` | needed in addition when `PUBLIC_ORIGIN` is set (internet-facing server); only with legal approval |

Test tools: `npm run asr:smoke` (login and send a synthetic tone through the whole stack), `npm run asr:eval -- <folder>` (accuracy and speed on labelled recordings).

## 9. Real-voice results (2026-11-26)

**Setup.** The owner's own voice, phone recordings of the fictional script `docs/RECORDING_SCRIPT_RU.md` (11 takes, about 1.9 minutes, some with room noise, stereo 48 kHz converted to 16 kHz mono in the browser), `small` model on a CPU-only laptop, per-word confidence on. One speaker, one room, one phone: **a first look, not a validation.**

| Measure | Result |
|---|---|
| Word error rate (mean over takes) | 27 % (clean synthetic voice: 20 %) |
| Character error rate | 11 % |
| Drug names recognized correctly | 1 of 10 |
| Numbers matching the reference | 91 % (lost "20" in "двадцать миллиграммов", wrote "80-50" for 850) |
| Lost or added "не / нет" | 0 |
| Speed | about 1.1× real time (about 2× with confidence on, per the timing in section 7) |
| Invented text on silence | not measured on this voice and room (no silence-only recordings were made; one source of noise was background sound inside the speech takes) |

Examples of drug errors: пенициллин → "пенец илин", парацетамол → "расциктамол", ибупрофен → "в укуфе", омепразол → "Амепрозол", метформин → "медфармин", амлодипин → "амладит пин", азитромицин → "азитромисы", аспирин → "а спирин", фурацилин → "фуроцелина". "Зев гиперемирован" → "зевги перемирован".

**Do the safety aids catch the mistakes?** (`npm run asr:flags -- <folder>`; 191 words, 45 of them not in the reference. "Wrong" here means "not found in the reference words", which also counts harmless format differences such as "мг" for "миллиграммов", so the true error count is somewhat lower.)

| Yellow threshold (confidence below) | Errors highlighted | Correct words highlighted by mistake |
|---|---|---|
| 0.3 | 16 % | 0 % |
| 0.5 | 49 % | 7 % |
| **0.7 (now used)** | **76 %** | **20 %** |
| 0.8 | 82 % | 34 % |
| 0.9 | 89 % | 51 % |

The page now uses 0.7. The sample is small, so the threshold must be re-checked on more speakers.

**Drug suggestions** (`src/audio/suggest.ts`, demo drug list): of the 10 drug mentions, 1 was already right, **5 would be corrected by a suggestion the doctor accepts**, and 4 stay lost because the model's output was too far from the real name ("расциктамол", "в укуфе", "амладит пин" split in two). The suggestions depend on the drug list; a drug missing from it gets none.

**Conclusion.** `small` on a laptop CPU is not good enough to trust for medical terms, and about half the model's mistakes are not marked by its own confidence. The doctor must review every line, which is what the page now says. A larger model on a GPU is the real next test; it should be run on this same set.

### 9.1 Larger model on the same CPU: `large-v3-turbo` (2026-11-27)

Same 11 recordings, same machine (CPU only), per-word confidence on, model file checked against its published SHA-256. Still one speaker, one room, one phone.

| Measure | `small` | `large-v3-turbo` |
|---|---|---|
| Word error rate (mean) | 27 % | **18 %** |
| Character error rate | 11 % | **9.7 %** |
| Drug names recognized correctly | 1 of 10 | **4 of 10** |
| Numbers matching the reference | 91 % | **95.5 %** |
| Lost or added "не / нет" | 0 | 0 |
| Speed (processing time ÷ audio time) | about 1.1× plain, about 2× with confidence | **about 7×** |

What got better: pharmacy words came closer (фурацелина, Ибупруфен, Амепрозол, амладидпин) and sentences were cleaner. What did not: 6 of 10 drug names are still wrong or damaged, and "850 мг" still became "80-50 мг". The model is also not safe in the sense of review: wrong names look plausible ("Острый танзелит" for тонзиллит).

**Speed is the problem.** At about 7× real time, one minute of conversation takes about seven minutes to transcribe on this laptop CPU. That cannot keep up with a visit, so this model needs a GPU (step 2.3) or a different design. The `medium` model was not tested (not downloaded).

**Reading.** A bigger model helps (error rate about a third lower, drug names 4 times better) but does not remove the need for the doctor to check every drug and number, and it is far too slow without a GPU. Drug suggestions and a formulary picker (steps 2.4 and 2.5) are still needed. The GPU test should use this same model and set.

## 10. Deepgram (cloud) engine (2026-11-29)

The owner asked to use Deepgram for speech recognition and speech synthesis. This section covers the recognition part, which is built. Speech synthesis is not built (see the end).

**What changed.** `DeepgramEngine` in `server/asr/engine.ts` sends each speech segment to Deepgram's `/v1/listen` (WAV in the request body, key in the `Authorization` header) and maps the answer to the same result as the local engine, including per-word confidence. The local engine stays the default.

**This breaks the local-only rule on purpose, so it is fenced.** Sections 1 and 4 say audio never leaves the clinic. With Deepgram it does. Therefore:
- it starts only with `ASR_ENGINE=deepgram` **and** `DEEPGRAM_ACK_CLOUD=1` (the server refuses to start otherwise, with a message saying why);
- on a server with `PUBLIC_ORIGIN` (internet-facing) it also needs `DEEPGRAM_ALLOW_PRODUCTION=1`, meant for after the lawyer's written approval;
- the key can only be sent to `api.deepgram.com` or `api.eu.deepgram.com` (a fixed list; model and language are checked, so a setting cannot smuggle extra request parameters);
- every request carries `mip_opt_out=true`; the page shows a red "Звук уходит в облако" warning whenever this engine is active; the eval script prints the engine and a cloud notice;
- fictional data only, as everywhere else. Real patients are not allowed until the legal questions about sending audio abroad are answered (`docs/LEGAL_QUESTIONS_RU.md`).

**What Deepgram says about data (from its documentation, summarised from a web search on 2026-11-29; read the pages before relying on this).** With `mip_opt_out=true` the request is not used to improve models and is kept only as long as needed to process it; metadata about the request (no audio, no text) is kept for 90 days. A regional endpoint (`api.eu.deepgram.com`) keeps processing in the EU, and Deepgram states that a full in-region guarantee needs both the regional endpoint and the opt-out. Deepgram does not say that residency protects against foreign legal process. Our code does not send audio anywhere except the chosen endpoint, and stores none.

**Languages (from the same search; not tested by us).** Russian is supported by Nova-3, and a medical model, `nova-3-medical`, covers Russian in multilingual mode (`language=multi`). I did not find Kyrgyz in what the search returned. The exact parameter combinations should be checked against Deepgram's current documentation before use; the model and language are settings for that reason.

**Not measured.** No Deepgram key was available when this was built, so no real request was sent. The engine is tested against a fake HTTP layer (22 checks in `server/asr/engine.test.ts`): address, key placement, privacy flag, fixed endpoint list, parsing, error handling, and the start-up refusals. How accurate it is on the owner's recordings (the 11 fictional takes, `small` model: 27 % word errors, 1 of 10 drug names) is unknown. Per-word confidence from Deepgram is on a different scale than whisper.cpp's, so the 0.7 highlight threshold must be recalibrated before the yellow highlights mean anything. To measure: `ASR_ENGINE=deepgram DEEPGRAM_API_KEY=... DEEPGRAM_ACK_CLOUD=1 npm run asr:eval -- <folder>` — this sends the recordings to Deepgram, so it needs the owner's explicit OK each time.

**Speech synthesis (TTS): not needed, so not built (owner's decision, 2026-11-30).** Kept for reference. Correction, 2026-11-30: an earlier version of this note said Russian was not available. That was wrong: it was based on the older Aura-2 models (English, Spanish, German, French, Dutch, Italian, Japanese). Deepgram's newer **Flux TTS** (`/v2/speak`, streaming and batch) lists Russian as generally available, with nine voices named `flux-{voice}-ru` (Andrei, Kirill, Maxim, Mikhail, Nikolai, Vladimir, Natalia, Olga, Polina) and built-in reading of numbers, dates and abbreviations, on the US and EU endpoints (from a web search on 2026-11-30; check the docs before use, and listen to the voices on medical text before choosing one). Sending text to a TTS service is the same kind of cloud transfer as the speech recognition: fictional data only until the lawyer answers. There is still no place in the app that needs spoken output. Before building: what should be read aloud (for example a document read back for checking, or drug and dose confirmations), and when?

### 10.1 First real Deepgram run (2026-11-30)

**Setup.** The same 11 fictional recordings as sections 9 and 9.1 (owner's voice, about 1.9 minutes, WAV 16 kHz mono in `C:/Users/User/medsync-asr/recordings-wav`), sent to Deepgram with the owner's explicit approval. Model `nova-3`, language `ru`, US endpoint, `mip_opt_out=true`, `smart_format=true`. Same scoring script (`npm run asr:eval`). Still one speaker, one room, one phone: **a first look, not a validation.**

| | `small` (local, CPU) | `large-v3-turbo` (local, CPU) | Deepgram `nova-3` (cloud) |
|---|---|---|---|
| Word error rate | 27 % | 18 % | **8.4 %** |
| Drug names right | 1 of 10 | 4 of 10 | **8 of 10** |
| Numbers kept | 91 % | 95.5 % | 90.9 % |
| Lost "не / нет" | 0 | 0 | 0 |
| Speed (time to transcribe ÷ audio length) | about 1× | about 7× | **0.1×** (includes the network) |

**What it got wrong** (these are what the doctor must still catch):
- **«850 миллиграммов» came out as «80 50».** A dose split into two numbers: the most dangerous error in the run.
- Омепразол → «Альмепрозол»; ибупрофен → «ибупрофин» (in one of two takes).
- «зев» → «зел», «гиперемирован» → «гиперэмирован», «пальпируются» → «полпируются», «миндалины» → «миндолины».
- Decimals come with a dot (37.8, 38.5, 39.2) instead of the Russian comma; meaning kept, but the document should use commas.
- «4 раз» came out as «четырех раз»: correct meaning, counted as a lost number by the script (so numbers are slightly better than 90.9 % in practice).

**Reading.** On this small sample Deepgram is about three times more accurate than the best local model and gets most drug names right, and it is fast enough for live use without a GPU. It still makes the kind of error that matters most (a split dose, a wrong drug name), so the doctor's check of every drug and number stays mandatory. Not tested yet: `nova-3-medical`, the EU endpoint, silence and noise files (whether it invents text on silence), other speakers, real clinic noise, and Deepgram's per-word confidence (the yellow-highlight threshold still needs recalibrating on its scale). The legal question is unchanged: audio goes to a US company, so real patients stay out until the lawyer answers.

### 10.2 Medical model: `nova-3-medical` (2026-11-30)

Same 11 recordings, same settings, sent again with the owner's approval; model `nova-3-medical` with `language=multi` (Deepgram's medical model covers Russian only in multilingual mode, per its documentation).

| | Deepgram `nova-3` (`ru`) | Deepgram `nova-3-medical` (`multi`) |
|---|---|---|
| Word error rate | **8.4 %** | 9.0 % |
| Drug names right | **8 of 10** | 7 of 10 |
| Numbers kept | **90.9 %** | 81.8 % |
| Lost "не / нет" | 0 | 0 |
| Speed | 0.1× | 0.06× |

**What the medical model got wrong that `nova-3` got right:**
- **Temperature «39,2» became «392».** The decimal point was lost: a number that looks valid and is wrong by a factor of ten.
- **Dose «20 миллиграммов» became «28 миллиграммов».** A plausible wrong dose.
- Азитромицин → «озитромицин», амлодипин → «омолодипин».

It did fix one thing: Омепразол was right (nova-3 wrote «Альмепрозол»). Both models split «850» into «80 50» / «80-50».

**Decision for now: keep `nova-3` with `ru` as the default.** On this sample the medical model is worse where it matters most (numbers and doses), probably because Russian is only available in its multilingual mode. This is still one speaker and two minutes of audio; worth re-testing if Deepgram adds a Russian-only medical model.

## 11. Formulary and drug suggestions (step 2.4, 2026-11-30)

**One formulary for everything.** `src/data/formulary.ts` reads a table in the format of `docs/formulary-template.csv` (name, INN, trade names, forms, dose strengths, allergy group). From it come the drug list for suggestions, the dose check and the drug groups for the allergy check. The table in use now is a **demo list of 34 common drugs, not checked by a pharmacist and not a medical reference** (`src/data/formulary-data.ts`). The clinic's real formulary replaces it with `npm run formulary -- file.csv`, which checks the table and refuses it with line-by-line errors if anything is wrong (step 0.6 is still waiting for the file).

**Better suggestions.** Words are now compared "by sound": in Russian speech о/а, е/и, voiced and voiceless consonants and double letters are hard to hear, so they are treated as the same; the first sound must match, and the beginning of a word is compared only for normal case endings. Names split in two ("амладит пин") are tried as one word. Each suggestion shows the drug's forms and strengths from the formulary.

**Coverage, re-measured on every drug-name mistake recorded so far** (owner's 11 recordings; whisper `small` and `large-v3-turbo`, Deepgram `nova-3` and `nova-3-medical`): of 18 misrecognized drug names, a correct suggestion appears for **16, up from 12** with the old list and spelling-only comparison. New: «пенец илин» → пенициллин, «амладит пин» → амлодипин, «азитромисы» → азитромицин, «Альмепрозол» → омепразол. Still lost: «расциктамол» and «в укуфе» (too far from any name to guess safely). No false suggestions on 37 everyday and medical words or on correct transcripts (tests in `src/data/formulary.test.ts`).

**Dose check.** When a drug (written correctly, or misheard but recognisable) is followed by a dose that is not among its strengths in the formulary, the line gets an orange note, for example «Доза «28 мг» для «омепразол»: в формуляре бывает 10, 20, 40 мг. Проверьте». Two numbers before a unit («80 50 мг», the split 850 mg from section 10.1) are always flagged. Doses in other units (syrup in ml against tablets in mg) are not compared. This is a prompt to check, not a block: a doctor may prescribe half a tablet or two.

**Not done:** the real formulary (needs the clinic), choosing a drug from the formulary instead of trusting speech (step 2.5), Kyrgyz names.

## 12. Who is speaking: doctor or patient (step 2.6, 2026-11-30)

**Why it matters.** The allergy check on the transcript, the drug suggestions and the dose check look only at the doctor's lines. A doctor line credited to the patient hides its drug from those checks, and a patient line credited to the doctor can turn «со слов пациента» into a doctor's statement. (Drugs picked from the formulary, step 2.5, are checked against allergies whatever the labels say, so the picker is the safety net here.)

**Today.** The doctor switches the speaker by hand (S key or the button); each phrase gets the label that is selected when it ends. Nothing automatic.

**Test.** Deepgram can number voices itself (`diarize=true`, now an opt-in option of `DeepgramEngine`; off in the app). The owner's 11 recordings are one voice, so three fictional doctor–patient conversations were made offline with the Russian voices built into Windows (Pavel, male; Irina, female): the demo visit, a follow-up with many one-word answers, and one where the patient speaks first (42 lines, about 2.5 minutes; `npm run asr:dialogues -- <folder>`). They were sent to Deepgram `nova-3` with the owner's OK, two ways (`npm run asr:diarize -- <folder>`): the whole conversation in one request, and each line as its own request, the way the recording page sends audio now.

| | Whole conversation, one request | Line by line (how the page sends audio now) |
|---|---|---|
| Voices found | 2 in every conversation | **1**: every line came back as voice 0 |
| Words with the right speaker (best mapping of voices to roles) | 100 %, 97 %, 93 % | 76 %, 72 %, 67 % (only because the doctor talks more) |
| Lines with the right speaker (best mapping) | 100 %, 88 %, 90 % | 69 %, 50 %, 50 % |
| Rule «the first voice is the doctor» | right in 2 of 3; **all wrong (10 %) when the patient spoke first** | — |
| Lines wrong in the whole-conversation mode | «Да.», «Спасибо, доктор.» (patient), «Что давали от температуры?» (doctor) | every patient line |

**Reading.**
- **Line by line, Deepgram cannot tell the speakers apart at all:** voice numbers start again in every request, so each phrase is "voice 0". Turning `diarize` on in the current live path would do nothing useful.
- **On a whole conversation it separates two very different synthetic voices well**, but still loses short replies («Да.», «Нет.»), which are exactly the answers to «аллергия есть?». And it does not know *which* voice is the doctor: the simple «first voice» rule failed completely when the patient spoke first.
- These are two easy, very different synthetic voices with no overlap and a quiet room. Real visits (two people of the same sex, interruptions, a child, a relative) will be worse. **This is an upper bound, not a validation.**

**Options and recommendation (the owner decides).**

| Option | Works offline | What it needs | Risk |
|---|---|---|---|
| A. Manual switch (today) | yes | nothing new | the doctor forgets to switch; costs attention |
| B. Deepgram live stream with voice numbers (WebSocket for the whole visit), the doctor marks «это я» once, the page shows the guessed speaker and the doctor corrects | no (cloud) | rewrite of the live path from per-phrase requests to one stream per visit; new tests | short answers and similar voices mislabelled; audio still goes to the US |
| C. Whole visit re-labelled at the end | no (cloud) | keeping the visit's audio in memory until the end | holds audio longer (against the current "no audio kept" rule); labels arrive only after the visit |
| D. Two microphones (doctor's headset + room microphone), the louder channel decides | yes | a headset per doctor; a small change in the page | needs hardware; a loud patient near the headset |

**Recommendation:** keep A as it is now (it is safe and already built), do **not** switch on `diarize` in the current per-phrase path, and do not build C. If automatic labels are wanted, the next test should be **D** (local, does not depend on the cloud or on voices differing) as soon as a headset is available, and **B** only after the legal answer on sending audio abroad. Either must be judged on real two-person recordings (step 2.2), with the automatic label shown as a suggestion the doctor can see and change, never trusted silently.

### 12.1 Built: doctor and patient by voice through a Deepgram live stream (2026-11-30)

**Owner's decision (2026-11-30): use Deepgram to tell the speakers apart.** Deepgram has no doctor/patient roles (its documentation and a web search found only numbered voices: speaker 0, 1, …), so the roles are assigned on our side.

**How it works** (on only with `ASR_ENGINE=deepgram`, `DEEPGRAM_ACK_CLOUD=1` and `DEEPGRAM_SPEAKERS=1`; without the last flag recording works as before):
- The page still cuts speech at pauses and sends phrase by phrase. The server keeps **one Deepgram live stream per visit** (`wss://…/v1/listen`, `diarize=true`, `mip_opt_out=true`; key in the WebSocket subprotocol, not in the address), so voice numbers stay the same for the whole visit. After each phrase it sends one second of silence so Deepgram closes the phrase; words are matched to phrases by their timestamps. The stream closes after 2 minutes without audio; at most 50 streams at once. Audio is not stored.
- A voice heard for the first time takes the role selected on the switch at that moment; after that it is recognised by voice and the switch is ignored for it. The voice→role map lives only in server memory (a restart or a broken stream starts a new map).
- A phrase with two voices is split into two lines («Аллергия есть? — Нет.»). One stray word at the start of a phrase with another voice is joined to the rest (boundary error seen in the test).
- Each line shows «г1 ⇄» (amber when the voice is new); one click swaps that voice's role on all its lines and its next phrases. Every changed line is written to the transcript edit history (`visit.line.speaker`), the swap to the audit log as `visit.voice` (voice number and count, no text).

**Check against Deepgram** (`npm run asr:voices`, the same three fictional conversations, phrase by phrase like the page, switch set correctly the first time each voice speaks; sent with the owner's OK):

| Conversation | Lines with the right role | Corrections needed |
|---|---|---|
| Demo visit (16 lines) | 15 → **16** with the start-word rule | 0 |
| Patient speaks first (10) | 9 → **10** with the start-word rule | 0 |
| Follow-up, many one-word answers (16) | 15 of 16 right; «Семь и две.» came back **empty** | 0 |

The two wrong lines before the rule were both a first word credited to the previous voice («Да.» before «На пенициллин.», «Проходите.»); the rule was written after seeing them, so these two numbers are not an independent test. Bugs found and fixed on the way: Deepgram's `from_finalize` marker arrives in the middle of a phrase (cannot be used to end it), and without trailing silence its answers lagged one phrase behind.

**Limits.** Two very different synthetic voices, no overlap, quiet room: an easy case. Deepgram works through the queued audio at about real-time speed, so a phrase appears roughly its own length after it is sent (the per-phrase engine took about 0.1× the length). A short phrase can come back empty (one of 42 here). The whole stream goes to Deepgram in the US: fictional data only until the lawyer answers. Must be re-checked on real two-person recordings (step 2.2) before anyone relies on it.

### 12.2 No buttons: who is the doctor is decided from the words (2026-11-30)

**Owner's request: press record, nothing else.** The switch is gone in voice mode. Deepgram still only numbers the voices; which voice is the doctor is now decided on our server from what each voice says (`server/voices.ts`, `roleScore` and `observe`; nothing extra is sent anywhere):
- doctor-like: questions and requests during an exam («жалуетесь», «беспокоит», «присаживайтесь», «откройте»), prescribing and paperwork («назначаю», «добавим», «оформляю», «направляю»), formal «вы» and «-ете/-ите» verbs, a dose with a schedule («по 500 мг 3 раза в день»);
- patient-like: speaking about oneself («у меня», «мне», «болит», «кашляю»), «доктор», «спасибо», «у ребёнка».
Each voice collects a running score. With no evidence the first voice is the doctor; another voice takes over only when it leads by at least 2 points (so roles do not flip back and forth). When roles change, all earlier lines of those voices are rewritten at once, recorded in the edit history with the actor «auto». The «⇄» button is still there: one click sets the roles by hand (one doctor, so the other voice swaps too) and switches the automatic choice off for that visit.

**Check (offline, on the three Deepgram live-stream results from 12.1, nothing re-sent):** demo visit 16 of 16 lines right as they appeared; patient speaks first 9 of 10 as they appeared (the first line is shown as the doctor until the doctor speaks) and 10 of 10 after the automatic relabel; follow-up 15 of 15. **These word lists were written while looking at these same three conversations**, so this is not an independent test; Deepgram also drops question marks, so the rules do not rely on them. Weak spots: a visit where the patient mostly asks questions, a relative speaking for the patient, a doctor who says little until the end. To be judged on real recordings (step 2.2).

## 13. Key terms and the highlight threshold for Deepgram (2026-12-06)

**Key terms.** Deepgram Nova-3 accepts a list of words to prefer ("keyterm prompting", up to about 100 words; Deepgram says it works in all its languages, Russian included). With `DEEPGRAM_KEYTERMS=1` the server sends 59 terms: the formulary's drug names and clinical words (`server/asr/keyterms.ts`). Terms are checked (letters, digits, spaces; at most 100) because they go into the request address; no patient data.

**Measured** (same settings, `nova-3`, `ru`; the owner's 11 fictional recordings and the 3 synthetic conversations from section 12; sent with the owner's OK):

| | Without key terms | With key terms |
|---|---|---|
| Owner's recordings: word errors | 9.6 % | **7.0 %** |
| Owner's recordings: drug names right | 7 of 10 | **9 of 10** |
| Owner's recordings: numbers kept | 90.9 % | 90.9 % |
| Test conversations: word errors | 15.7 % | **13.7 %** |
| Test conversations: drug names right | 8 of 9 | 8 of 9 |
| Lost «не / нет» | 0 | 0 |

Fixed by key terms: фурацилина, ибупрофен, гиперемирован, пальпируются, Амлодипин. **One change for the worse in kind:** «Омепразол» came out as «амипразол» without the list and as «амброзол» with it, pulled towards амброксол, another drug on the list. Our drug suggestions still point to омепразол in both cases, but key terms make a wrong-yet-real drug name more likely; this is why the formulary picker (step 2.5) and the doctor's check stay mandatory. The word lists were partly chosen from words these recordings got wrong, so the gain on them is optimistic. The same run without key terms gave 7 of 10 drug names, where the run of 2026-11-30 gave 8 of 10: Deepgram's output varies a little from run to run.

**Highlight threshold.** Deepgram is confident even when wrong: on 414 words (both sets), the old threshold 0.7, chosen for whisper, highlighted only 3–6 % of the wrong words. Thresholds (`npm run asr:threshold -- <eval json>`, from saved confidences, nothing re-sent):

| Threshold | Wrong words highlighted | Correct words highlighted |
|---|---|---|
| 0.7 | 3–6 % | 1 % |
| 0.9 | 22–26 % | 3–4 % |
| **0.95** | **28–38 %** | **4–6 %** |

The page now takes the threshold from the server (`uncertainBelow` in `/api/me`): 0.95 for Deepgram, 0.7 for the local model. "Wrong" here means "not in the reference", which also counts harmless format differences («150» for «сто пятьдесят»), so the true catch rate is somewhat higher. Even so, **with Deepgram the yellow highlight catches well under half of the mistakes**: it is a hint, not a safety net, and the page already tells the doctor to read every line.

## 14. Two-person test, and a test-only recording switch (2026-12-06)

**First real two-person test** (owner and another person, laptop microphone, live recording with speakers by voice and key terms on): all 9 lines were marked «Врач» and none was relabelled automatically, so Deepgram effectively heard **one voice**; several phrases were misheard («горло классное», «Gloss», «Симптомовы были?»). The synthetic test of section 12.1 (two very different TTS voices) did not predict this. The audio was not kept, so the cause (microphone distance, the browser's noise suppression and automatic gain, or live diarization itself) could not be told apart.

**Changes:**
- **Test-only recording switch, `ASR_CAPTURE_DIR`** (`server/asr/capture.ts`): saves each phrase's audio as a WAV file, plus one log line per phrase (what the switch showed, the lines and voice numbers that came out, or why it was dropped). Off by default; the server refuses to start if the folder is inside OneDrive or another synced folder, inside the project, or if `PUBLIC_ORIGIN` is set; the recording page shows a red banner while it is on. **Fictional data only; delete the folder after the check.** With one saved test, the same audio can be replayed through each option (live vs whole recording, with and without browser processing) without re-recording.
- The recording page shows **how many voices were heard**, and warns «Слышен один голос» after four lines with only one voice.
- **Click «Врач:» / «Пациент:» on a line** to change that line only (recorded in the edit history). A line fixed by hand is no longer rewritten by the automatic relabelling. «⇄» still changes the whole voice.

## 15. Voices cannot be told apart: roles from the words, checked by the language model (2026-12-07)

**Second two-person test, recorded with `ASR_CAPTURE_DIR`** (11 phrases, about 45 s; fictional content): audio levels were healthy (peaks 7 000–32 000, nothing clipped). Replayed through Deepgram's **whole-recording** diarization, every word came out as **one voice**, with and without key terms; live, two voice numbers appeared but did not follow the people. So with this laptop microphone and these two voices, Deepgram cannot separate the speakers in either mode; no setting of ours fixes that. The live stream was also **worse for the text**: phrase 7 (7.2 s) came back as «Когда я» live and complete from the whole recording («Когда я её замерял, вчера было 38.9, сегодня уже 39.4»), and two more words were better from the whole recording.

**What changed** (owner's decision):
1. **Per-phrase recognition again** (`DEEPGRAM_SPEAKERS` off): each phrase is its own request, as before section 12.1, which avoids the lost words.
2. **`ASR_ROLES=words`**: while recording, each line's role is guessed from its words (`roleScore`: questions, exam, prescriptions vs talking about oneself) and, when the words say nothing, from turn-taking (the other person than the previous line). The switch is hidden; one click on «Врач:» / «Пациент:» fixes a line. Offline check: 41 of 45 lines right on the synthetic conversations, **7 of 11 on the real two-person test** (it fails when the doctor speaks twice in a row), so this is only a first guess.
3. **Before drafting, the language model checks the roles** (`server/roles.ts`, `assignRoles` in `server/llm.ts`): it gets the whole transcript *without* the program's role labels and returns a role per line number. The answer is checked (only real line numbers, only «Врач»/«Пациент»); lines the doctor fixed by hand are not changed; changes go to the edit history as «auto:model». If the check fails, the document is drafted with the roles as they were. No new data leaves: «Составить документ» already sends the transcript to Anthropic; this is a second, smaller request. **Not measured yet**: the Anthropic key is not set on this machine, so neither the role check nor drafting works until it is.
