"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import { parseSrt, serializeSrt, type SubtitleCue } from "@/lib/srt";
import { FALLBACK_GEMINI_MODEL, PRIMARY_GEMINI_MODEL } from "@/lib/prompt";
import { translateCues, TranslationError, type TranslationCue } from "@/lib/translate";

const BATCH_SIZE = 60;

interface TranslationBatch {
  number: number;
  start: number;
  cues: SubtitleCue[];
  status: "pending" | "translating" | "done" | "error";
  error?: string;
}

interface SavedJob {
  fileName: string;
  cues: SubtitleCue[];
  translations: Record<number, string>;
  movieContext: string;
}

const MAX_WAITS = 10;
// After this many busy/timeout answers in a row, the primary model hands the batch to the fallback.
const PRIMARY_BUSY_LIMIT = 2;
// Saved only in this browser's localStorage; never part of the site or repo.
const API_KEY_STORAGE = "subtitle.geminiApiKey";
const JOB_STORAGE = "subtitle.job";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildBatches(
  cues: SubtitleCue[],
  translations: Record<number, string>,
): TranslationBatch[] {
  const batches: TranslationBatch[] = [];
  for (let start = 0; start < cues.length; start += BATCH_SIZE) {
    const batchCues = cues.slice(start, start + BATCH_SIZE);
    const done = batchCues.every((_, offset) => translations[start + offset] !== undefined);
    batches.push({
      number: batches.length + 1,
      start,
      cues: batchCues,
      status: done ? "done" : "pending",
    });
  }
  return batches;
}

export default function Home() {
  const [fileName, setFileName] = useState("");
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [batches, setBatches] = useState<TranslationBatch[]>([]);
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [apiKey, setApiKey] = useState("");
  const [movieContext, setMovieContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState("");
  const [restored, setRestored] = useState(false);
  // Set once the primary model's daily quota is used up; later batches go straight to the fallback.
  const primaryExhausted = useRef(false);

  // Restore the API key and any unfinished translation saved before a refresh.
  useEffect(() => {
    setApiKey(localStorage.getItem(API_KEY_STORAGE) ?? "");
    try {
      const saved = JSON.parse(localStorage.getItem(JOB_STORAGE) ?? "null") as SavedJob | null;
      if (saved?.cues?.length) {
        setFileName(saved.fileName);
        setCues(saved.cues);
        setTranslations(saved.translations ?? {});
        setMovieContext(saved.movieContext ?? "");
        const restoredBatches = buildBatches(saved.cues, saved.translations ?? {});
        if (Object.keys(saved.translations ?? {}).length) setBatches(restoredBatches);
        const remaining = restoredBatches.filter((batch) => batch.status !== "done").length;
        if (remaining && Object.keys(saved.translations ?? {}).length) {
          setMessage(`Өмнөх орчуулга сэргээгдлээ. «Үргэлжлүүлэх» дарж үлдсэн ${remaining} багцыг орчуулна уу.`);
        }
      }
    } catch {
      localStorage.removeItem(JOB_STORAGE);
    }
    setRestored(true);
  }, []);

  // Save progress after every change so a refresh or closed tab loses nothing.
  useEffect(() => {
    if (!restored) return;
    try {
      if (cues.length) {
        const job: SavedJob = { fileName, cues, translations, movieContext };
        localStorage.setItem(JOB_STORAGE, JSON.stringify(job));
      } else {
        localStorage.removeItem(JOB_STORAGE);
      }
    } catch {
      // Storage full or unavailable: translation still works, it just can't resume.
    }
  }, [restored, fileName, cues, translations, movieContext]);

  // Warn before leaving while a batch is in flight (its progress would be lost).
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  function updateApiKey(value: string) {
    setApiKey(value);
    if (value.trim()) localStorage.setItem(API_KEY_STORAGE, value.trim());
    else localStorage.removeItem(API_KEY_STORAGE);
  }

  const completedCount = useMemo(
    () => batches.filter((batch) => batch.status === "done").length,
    [batches],
  );
  const hasTranslations = Object.keys(translations).length > 0;
  const allDone = batches.length > 0 && completedCount === batches.length;
  const canResume = !busy && batches.length > 0 && !allDone;

  async function readFile(file: File) {
    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith(".srt") && !lowerName.endsWith(".docx")) {
      setMessage("Зөвхөн .srt эсвэл .docx файл сонгоно уу.");
      return;
    }

    try {
      let contents: string;
      if (lowerName.endsWith(".docx")) {
        const mammoth = await import("mammoth");
        const extracted = await mammoth.extractRawText({
          arrayBuffer: await file.arrayBuffer(),
        });
        contents = extracted.value;
      } else {
        contents = new TextDecoder("utf-8").decode(await file.arrayBuffer());
      }
      const parsed = parseSrt(contents);
      setFileName(file.name);
      setCues(parsed);
      setBatches([]);
      setTranslations({});
      setMessage(`${parsed.length} хадмал мөр уншлаа.`);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Файлыг уншихад алдаа гарлаа.",
      );
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) void readFile(file);
    event.target.value = "";
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) void readFile(file);
  }

  function setBatchStatus(number: number, status: TranslationBatch["status"], error?: string) {
    setBatches((previous) =>
      previous.map((item) => (item.number === number ? { ...item, status, error } : item)),
    );
  }

  /**
   * Translates one batch with the primary model, falling back to the lighter model when the
   * primary is out of daily quota, missing, or keeps timing out. Waits out temporary limits.
   */
  async function translateBatch(batch: TranslationBatch): Promise<boolean> {
    const inputCues: TranslationCue[] = batch.cues.map((cue, offset) => ({
      id: batch.start + offset,
      text: cue.text,
    }));
    const context = cues
      .slice(Math.max(0, batch.start - 8), batch.start)
      .map((cue) => cue.text);
    let lastError = "Багцыг орчуулахад алдаа гарлаа.";
    let waits = 0;
    let primaryBusy = 0;
    let badResponses = 0;

    while (waits <= MAX_WAITS && badResponses < 2) {
      const useFallback = primaryExhausted.current || primaryBusy >= PRIMARY_BUSY_LIMIT;
      const model = useFallback ? FALLBACK_GEMINI_MODEL : PRIMARY_GEMINI_MODEL;
      try {
        const result = await translateCues({
          apiKey,
          model,
          cues: inputCues,
          context,
          movieContext,
        });
        const nextTranslations: Record<number, string> = {};
        for (const item of result) nextTranslations[item.id] = item.text;
        setTranslations((previous) => ({ ...previous, ...nextTranslations }));
        setBatchStatus(batch.number, "done");
        return true;
      } catch (error) {
        if (!(error instanceof TranslationError)) {
          lastError = error instanceof Error ? error.message : lastError;
          badResponses += 1;
          continue;
        }
        lastError = error.message;
        switch (error.code) {
          case "MISSING_API_KEY":
          case "INVALID_API_KEY":
            setBatchStatus(batch.number, "error", lastError);
            return false;
          case "DAILY_LIMIT":
          case "MODEL_NOT_FOUND":
            if (useFallback) {
              setBatchStatus(batch.number, "error", lastError);
              return false;
            }
            primaryExhausted.current = true;
            setMessage("Үндсэн загварын өнөөдрийн хязгаар дууссан тул нөөц загвараар үргэлжлүүлж байна.");
            continue;
          case "OVERLOADED":
          case "RATE_LIMITED": {
            if (error.code === "OVERLOADED" && !useFallback) primaryBusy += 1;
            if (error.code === "OVERLOADED" && primaryBusy >= PRIMARY_BUSY_LIMIT && !useFallback) {
              continue; // hand this batch to the fallback model right away
            }
            waits += 1;
            const seconds = Math.min(Math.max(error.retryAfter ?? 30, 5), 90);
            setMessage(`${error.message} ${seconds} секунд хүлээгээд үргэлжилнэ…`);
            await sleep(seconds * 1000);
            setMessage("");
            continue;
          }
          default:
            badResponses += 1;
        }
      }
    }

    setBatchStatus(batch.number, "error", lastError);
    return false;
  }

  async function translateAll() {
    if (!cues.length) {
      setMessage("Эхлээд хадмал файл сонгоно уу.");
      return;
    }
    if (!apiKey.trim()) {
      setMessage("Эхлээд Gemini API түлхүүрээ оруулна уу.");
      return;
    }
    const nextBatches = buildBatches(cues, {});
    setMessage("");
    setTranslations({});
    setBatches(nextBatches);
    await runBatches(nextBatches);
  }

  // Translates the given batches in order, stopping at the first one that fails.
  async function runBatches(queue: TranslationBatch[]) {
    setBusy(true);
    for (const batch of queue) {
      setBatchStatus(batch.number, "translating");
      if (!(await translateBatch(batch))) break;
    }
    setBusy(false);
  }

  // Continues with every batch that is not finished yet (after an error, a refresh, or the next day).
  async function resume() {
    if (busy) return;
    if (!apiKey.trim()) {
      setMessage("Эхлээд Gemini API түлхүүрээ оруулна уу.");
      return;
    }
    setMessage("");
    await runBatches(batches.filter((batch) => batch.status !== "done"));
  }

  function downloadSrt() {
    const translatedCues = cues.map((cue, index) => ({
      ...cue,
      text: translations[index] ?? cue.text,
    }));
    const blob = new Blob([serializeSrt(translatedCues)], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${fileName.replace(/\.[^.]+$/, "")}.mn.srt`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const currentBatch = batches.find((batch) => batch.status === "translating");

  return (
    <main className="min-h-screen px-4 py-8 sm:px-6 sm:py-12">
      <div className="mx-auto max-w-4xl">
        <header className="mb-8 sm:mb-10">
          <p className="mb-2 text-sm font-semibold uppercase tracking-[0.18em] text-emerald-700">
            Subtitle studio
          </p>
          <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
            Кино хадмал орчуулагч
          </h1>
          <p className="mt-3 max-w-2xl text-base leading-7 text-stone-600">
            Англи хадмалаа оруулаад, утга санааг нь алдагдуулахгүйгээр монгол хэл рүү хөрвүүлээрэй.
          </p>
        </header>

        <section className="rounded-3xl border border-stone-200 bg-white p-5 shadow-sm sm:p-8">
          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`rounded-2xl border-2 border-dashed px-5 py-8 text-center transition sm:px-8 ${
              dragging
                ? "border-emerald-600 bg-emerald-50"
                : "border-stone-300 bg-stone-50"
            }`}
          >
            <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-full bg-emerald-100 text-2xl text-emerald-800">
              ↑
            </div>
            <p className="font-semibold">Хадмал файлаа энд чирж оруулна уу</p>
            <p className="mt-1 text-sm text-stone-500">.srt эсвэл SRT тексттэй .docx</p>
            <label className="mt-5 inline-flex cursor-pointer items-center rounded-xl bg-stone-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-stone-700">
              Файл сонгох
              <input
                className="sr-only"
                type="file"
                accept=".srt,.docx"
                onChange={handleFileChange}
              />
            </label>
            {fileName && (
              <p className="mt-4 text-sm font-medium text-emerald-800">
                {fileName} · {cues.length} мөр
              </p>
            )}
          </div>

          <div className="mt-6 grid gap-5 sm:grid-cols-2">
            <label className="block text-sm font-semibold sm:col-span-2">
              Gemini API түлхүүр
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={apiKey}
                onChange={(event) => updateApiKey(event.target.value)}
                placeholder="AIza..."
                className="mt-2 w-full rounded-xl border border-stone-300 bg-white px-3.5 py-3 font-normal outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
              />
              <span className="mt-1.5 block text-xs font-normal text-stone-500">
                Түлхүүр байхгүй бол{" "}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  aistudio.google.com/apikey
                </a>{" "}
                хаягаас үнэгүй аваарай. Түлхүүр зөвхөн таны хөтөч дээр хадгалагдах тул өөр хэн ч харахгүй.
              </span>
            </label>
            <label className="block text-sm font-semibold sm:col-span-2">
              Киноны тухай нэмэлт мэдээлэл <span className="font-normal text-stone-500">(заавал биш)</span>
              <textarea
                value={movieContext}
                onChange={(event) => setMovieContext(event.target.value)}
                rows={3}
                placeholder="Жишээ: Superbad, 2007 оны өсвөр насныхны инээдмийн кино..."
                className="mt-2 w-full resize-y rounded-xl border border-stone-300 bg-white px-3.5 py-3 font-normal outline-none transition placeholder:text-stone-400 focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
              />
            </label>
          </div>

          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
            {canResume ? (
              <>
                <button
                  type="button"
                  onClick={() => void resume()}
                  className="inline-flex min-h-12 items-center justify-center rounded-xl bg-emerald-700 px-6 py-3 font-semibold text-white transition hover:bg-emerald-800"
                >
                  Үргэлжлүүлэх
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm("Одоогийн орчуулгыг устгаад эхнээс нь орчуулах уу?")) {
                      void translateAll();
                    }
                  }}
                  className="inline-flex min-h-12 items-center justify-center rounded-xl border border-stone-300 px-6 py-3 font-semibold transition hover:bg-stone-50"
                >
                  Эхнээс нь орчуулах
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!cues.length || busy}
                onClick={() => void translateAll()}
                className="inline-flex min-h-12 items-center justify-center rounded-xl bg-emerald-700 px-6 py-3 font-semibold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-stone-300"
              >
                {busy ? "Орчуулж байна…" : "Орчуулах"}
              </button>
            )}
            {hasTranslations && (
              <button
                type="button"
                disabled={!allDone}
                onClick={downloadSrt}
                className="inline-flex min-h-12 items-center justify-center rounded-xl border border-stone-300 px-6 py-3 font-semibold transition hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                .srt татах
              </button>
            )}
            {message && <p role="status" className="text-sm text-stone-600">{message}</p>}
          </div>

          {batches.length > 0 && (
            <div className="mt-6" aria-live="polite">
              <div className="mb-2 flex justify-between text-sm text-stone-600">
                <span>
                  {busy && currentBatch
                    ? `Багц ${currentBatch.number} / ${batches.length}`
                    : `Дууссан багц ${completedCount} / ${batches.length}`}
                </span>
                <span>{Math.round((completedCount / batches.length) * 100)}%</span>
              </div>
              <div
                className="h-2.5 overflow-hidden rounded-full bg-stone-200"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={batches.length}
                aria-valuenow={completedCount}
                aria-label="Орчуулгын явц"
              >
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${(completedCount / batches.length) * 100}%` }}
                />
              </div>
              {batches.some((batch) => batch.status === "error") && (
                <div className="mt-3 space-y-2">
                  {batches
                    .filter((batch) => batch.status === "error")
                    .map((batch) => (
                      <div
                        key={batch.number}
                        className="flex flex-col gap-2 rounded-xl bg-rose-50 p-3 text-sm text-rose-800 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <span>Багц {batch.number}: {batch.error}</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void resume()}
                          className="self-start font-semibold underline disabled:opacity-50 sm:self-auto"
                        >
                          Дахин оролдох
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}
        </section>

        {hasTranslations && (
          <section className="mt-8 overflow-hidden rounded-3xl border border-stone-200 bg-white shadow-sm">
            <div className="flex flex-col gap-1 border-b border-stone-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
              <div>
                <h2 className="text-lg font-bold">Орчуулгын урьдчилсан харагдац</h2>
                <p className="text-sm text-stone-500">Хадмалын дугаар, хугацаа өөрчлөгдөөгүй.</p>
              </div>
              <span className="text-sm text-stone-500">{Object.keys(translations).length} / {cues.length} мөр</span>
            </div>
            <div className="divide-y divide-stone-200">
              {cues.map((cue, index) => (
                <div key={`${cue.index}-${index}`} className="grid gap-3 p-4 sm:grid-cols-2 sm:gap-5 sm:p-5">
                  <div>
                    <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-400">
                      {cue.index} · {cue.start} → {cue.end} · English
                    </p>
                    <p className="whitespace-pre-wrap text-sm leading-6 text-stone-700">{cue.text}</p>
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-emerald-700">
                      Монгол
                    </p>
                    <p className="whitespace-pre-wrap text-sm leading-6">
                      {translations[index] ?? (
                        <span className="text-stone-400">Орчуулгыг хүлээж байна…</span>
                      )}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <p className="mt-6 text-center text-xs leading-5 text-stone-500">
          Хадмалын текстийг зөвхөн орчуулгын үед Google Gemini руу шууд илгээнэ. Өөр серверт хадгалахгүй.
        </p>
      </div>
    </main>
  );
}
