"use client";

import { useEffect, useMemo, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import { parseSrt, serializeSrt, type SubtitleCue } from "@/lib/srt";
import type { TranslationTone } from "@/lib/prompt";
import { translateCues, TranslationError } from "@/lib/translate";

const BATCH_SIZE = 60;

interface TranslationBatch {
  number: number;
  start: number;
  cues: SubtitleCue[];
  status: "pending" | "translating" | "done" | "error";
  error?: string;
}

// Errors that retrying right away cannot fix.
const FATAL_CODES = new Set<string>([
  "MISSING_API_KEY",
  "INVALID_API_KEY",
  "DAILY_LIMIT",
  "MODEL_NOT_FOUND",
]);
const MAX_RATE_LIMIT_WAITS = 10;
// The key lives only in this browser's localStorage; it is never part of the site or repo.
const API_KEY_STORAGE = "subtitle.geminiApiKey";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBatchCues(cues: SubtitleCue[], start: number): SubtitleCue[] {
  return cues.slice(start, start + BATCH_SIZE);
}

export default function Home() {
  const [fileName, setFileName] = useState("");
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [batches, setBatches] = useState<TranslationBatch[]>([]);
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [tone, setTone] = useState<TranslationTone>("softened");
  const [apiKey, setApiKey] = useState("");

  useEffect(() => {
    setApiKey(localStorage.getItem(API_KEY_STORAGE) ?? "");
  }, []);

  function updateApiKey(value: string) {
    setApiKey(value);
    if (value.trim()) localStorage.setItem(API_KEY_STORAGE, value.trim());
    else localStorage.removeItem(API_KEY_STORAGE);
  }
  const [movieContext, setMovieContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState("");

  const completedCount = useMemo(
    () => batches.filter((batch) => batch.status === "done").length,
    [batches],
  );
  const hasTranslations = Object.keys(translations).length > 0;
  const allDone = batches.length > 0 && completedCount === batches.length;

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

  async function translateBatch(batch: TranslationBatch): Promise<boolean> {
    const inputCues = batch.cues.map((cue, offset) => ({
      id: batch.start + offset,
      text: cue.text,
    }));
    const context = cues
      .slice(Math.max(0, batch.start - 8), batch.start)
      .map((cue) => cue.text);
    let lastError = "Багцыг орчуулахад алдаа гарлаа.";
    let rateLimitWaits = 0;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        let result;
        try {
          result = await translateCues({ apiKey, cues: inputCues, context, tone, movieContext });
        } catch (error) {
          if (!(error instanceof TranslationError)) throw error;
          if (FATAL_CODES.has(error.code)) {
            lastError = error.message;
            break;
          }
          if (error.code === "RATE_LIMITED" && rateLimitWaits < MAX_RATE_LIMIT_WAITS) {
            rateLimitWaits += 1;
            attempt -= 1; // waiting out the per-minute limit is not a failed attempt
            const seconds = Math.min(Math.max(error.retryAfter ?? 30, 5), 90);
            setMessage(`Gemini-ийн минутын хязгаарт хүрлээ. ${seconds} секунд хүлээгээд үргэлжилнэ…`);
            await sleep(seconds * 1000);
            setMessage("");
            continue;
          }
          throw error;
        }
        const nextTranslations: Record<number, string> = {};
        for (const item of result) nextTranslations[item.id] = item.text;
        setTranslations((previous) => ({ ...previous, ...nextTranslations }));
        setBatches((previous) =>
          previous.map((item) =>
            item.number === batch.number
              ? { ...item, status: "done", error: undefined }
              : item,
          ),
        );
        return true;
      } catch (error) {
        lastError =
          error instanceof Error ? error.message : "Сүлжээний алдаа гарлаа.";
      }
    }

    setBatches((previous) =>
      previous.map((item) =>
        item.number === batch.number
          ? { ...item, status: "error", error: lastError }
          : item,
      ),
    );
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
    const nextBatches: TranslationBatch[] = [];
    for (let start = 0; start < cues.length; start += BATCH_SIZE) {
      nextBatches.push({
        number: nextBatches.length + 1,
        start,
        cues: getBatchCues(cues, start),
        status: "pending",
      });
    }
    setMessage("");
    setTranslations({});
    setBatches(nextBatches);
    await runBatches(nextBatches);
  }

  // Translates the given batches in order, stopping at the first one that fails.
  async function runBatches(queue: TranslationBatch[]) {
    setBusy(true);
    for (const batch of queue) {
      setBatches((previous) =>
        previous.map((item) =>
          item.number === batch.number
            ? { ...item, status: "translating", error: undefined }
            : item,
        ),
      );
      if (!(await translateBatch(batch))) break;
    }
    setBusy(false);
  }

  // Retries a failed batch, then carries on with the batches that never ran.
  async function retryBatch(number: number) {
    if (busy) return;
    const queue = batches.filter(
      (item) =>
        item.number === number || (item.number > number && item.status === "pending"),
    );
    if (!queue.length) return;
    await runBatches(queue);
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
            <label className="block text-sm font-semibold">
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
                Үнэгүй түлхүүр:{" "}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  aistudio.google.com/apikey
                </a>
                . Зөвхөн энэ хөтөчид хадгалагдана.
              </span>
            </label>
            <label className="block text-sm font-semibold">
              Орчуулгын өнгө
              <select
                value={tone}
                onChange={(event) => setTone(event.target.value as TranslationTone)}
                className="mt-2 w-full rounded-xl border border-stone-300 bg-white px-3.5 py-3 font-normal outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
              >
                <option value="softened">Зөөлрүүлсэн — бүдүүлэг үгийг аядуулах</option>
                <option value="faithful">Үнэнч — эхийн хүч, өнгийг хадгалах</option>
              </select>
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
            <button
              type="button"
              disabled={!cues.length || busy}
              onClick={() => void translateAll()}
              className="inline-flex min-h-12 items-center justify-center rounded-xl bg-emerald-700 px-6 py-3 font-semibold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-stone-300"
            >
              {busy ? "Орчуулж байна…" : "Орчуулах"}
            </button>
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
                          onClick={() => void retryBatch(batch.number)}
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
