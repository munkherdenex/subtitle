import {
  buildSystemPrompt,
  buildUserMessage,
  PRIMARY_GEMINI_MODEL,
} from "./prompt";

export interface TranslationCue {
  id: number;
  text: string;
}

export interface TranslateOptions {
  apiKey: string;
  cues: TranslationCue[];
  context: string[];
  movieContext: string;
  model?: string;
}

interface FormattingTag {
  token: string;
  original: string;
}

export type TranslationErrorCode =
  | "MISSING_API_KEY"
  | "INVALID_API_KEY"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "DAILY_LIMIT"
  | "MODEL_NOT_FOUND"
  | "BAD_RESPONSE"
  | "NETWORK";

export class TranslationError extends Error {
  constructor(
    message: string,
    readonly code: TranslationErrorCode,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

// A full batch from the primary model can take a minute or more when Google is busy.
const REQUEST_TIMEOUT_MS = 180_000;

function parseRetryDelaySeconds(detail: string): number | undefined {
  const match = detail.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  return match ? Math.ceil(Number(match[1])) : undefined;
}

async function callGemini(options: TranslateOptions, cues: TranslationCue[]): Promise<string> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new TranslationError(
      "Gemini API түлхүүрээ дээрх талбарт оруулна уу.",
      "MISSING_API_KEY",
    );
  }
  const model = options.model?.trim() || PRIMARY_GEMINI_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: buildSystemPrompt() }] },
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: buildUserMessage(
                    cues,
                    options.context.slice(-8),
                    options.movieContext,
                  ),
                },
              ],
            },
          ],
          generationConfig: { responseMimeType: "application/json" },
          // Movie dialogue is often profane; don't let the default filters block faithful translations.
          safetySettings: [
            "HARM_CATEGORY_HARASSMENT",
            "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            "HARM_CATEGORY_DANGEROUS_CONTENT",
          ].map((category) => ({ category, threshold: "BLOCK_NONE" })),
        }),
      },
    );
  } catch {
    clearTimeout(timer);
    if (controller.signal.aborted) {
      throw new TranslationError("Gemini удаан хариу өгөхгүй байна.", "OVERLOADED", 10);
    }
    throw new TranslationError(
      "Gemini-тэй холбогдож чадсангүй. Интернэт холболтоо шалгана уу.",
      "NETWORK",
    );
  }
  clearTimeout(timer);

  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 429) {
      if (/PerDay/i.test(detail)) {
        throw new TranslationError(
          "Gemini-ийн өдрийн үнэгүй хязгаар дууслаа. Хуудсаа хаалгүй маргааш (Монголын цагаар 16 цагаас хойш) «Дахин оролдох» дарж үргэлжлүүлээрэй.",
          "DAILY_LIMIT",
        );
      }
      throw new TranslationError(
        "Gemini-ийн минутын хязгаарт хүрлээ.",
        "RATE_LIMITED",
        parseRetryDelaySeconds(detail) ?? 30,
      );
    }
    if (response.status === 503 || response.status === 500) {
      throw new TranslationError("Gemini түр ачаалалтай байна.", "OVERLOADED", 20);
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      (response.status === 400 && /API_KEY_INVALID|API key not valid/i.test(detail))
    ) {
      throw new TranslationError(
        "Gemini API түлхүүр буруу байна. https://aistudio.google.com/apikey хаягаас шалгана уу.",
        "INVALID_API_KEY",
      );
    }
    if (response.status === 404) {
      throw new TranslationError(`"${model}" загвар олдсонгүй.`, "MODEL_NOT_FOUND");
    }
    throw new TranslationError(
      `Gemini хүсэлт амжилтгүй (${response.status}): ${detail.slice(0, 200)}`,
      "BAD_RESPONSE",
    );
  }

  const payload = (await response.json()) as {
    promptFeedback?: { blockReason?: string };
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
  };
  const finishReason = payload.candidates?.[0]?.finishReason;
  if (
    payload.promptFeedback?.blockReason ||
    (finishReason && /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(finishReason))
  ) {
    throw new TranslationError(
      "Google энэ хэсгийн агуулгыг хориглосон тул орчуулсангүй. Дахин оролдоно уу.",
      "BAD_RESPONSE",
    );
  }
  const text = (payload.candidates?.[0]?.content?.parts ?? [])
    .filter((part) => !part.thought && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
  if (!text.trim()) {
    throw new TranslationError("Gemini хоосон хариу буцаалаа.", "BAD_RESPONSE");
  }
  return text;
}

/**
 * Translates one batch of cues. Retries once if the model returns malformed output;
 * throws TranslationError for anything that needs the caller's attention.
 */
export async function translateCues(options: TranslateOptions): Promise<TranslationCue[]> {
  const { protectedCues, tagsById } = protectFormatting(options.cues);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const responseText = await callGemini(options, protectedCues);
    const translations = parseTranslations(responseText, options.cues, tagsById);
    if (translations) return translations;
  }
  throw new TranslationError(
    "Gemini-ийн хариу буруу форматтай байна. Дахин оролдоно уу.",
    "BAD_RESPONSE",
  );
}

export function protectFormatting(cues: TranslationCue[]) {
  const tagsById = new Map<number, FormattingTag[]>();
  let counter = 0;
  const protectedCues = cues.map(({ id, text }) => {
    const tags: FormattingTag[] = [];
    const safeText = text.replace(/<\/?[a-z][^>]*>/gi, (original) => {
      const token = `__SRT_FORMAT_${counter++}__`;
      tags.push({ token, original });
      return token;
    });
    tagsById.set(id, tags);
    return { id, text: safeText };
  });
  return { protectedCues, tagsById };
}

export function parseTranslations(
  responseText: string,
  cues: TranslationCue[],
  tagsById: Map<number, FormattingTag[]>,

): TranslationCue[] | null {
  const jsonText = responseText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const translations = (parsed as { translations?: unknown }).translations;
  if (!Array.isArray(translations) || translations.length !== cues.length) {
    return null;
  }

  const sourceIds = new Set(cues.map((cue) => cue.id));
  const translatedIds = new Set<number>();
  const result: TranslationCue[] = [];
  for (const item of translations) {
    if (
      !item ||
      typeof item !== "object" ||
      !Number.isSafeInteger((item as TranslationCue).id) ||
      typeof (item as TranslationCue).text !== "string" ||
      !(item as TranslationCue).text.trim()
    ) {
      return null;
    }
    const translation = item as TranslationCue;
    if (!sourceIds.has(translation.id) || translatedIds.has(translation.id)) {
      return null;
    }
    translatedIds.add(translation.id);

    let text = translation.text;
    for (const { token, original } of tagsById.get(translation.id) ?? []) {
      const matches = text.split(token).length - 1;
      if (matches !== 1) return null;
      text = text.replace(token, original);
    }
    result.push({ id: translation.id, text });
  }

  return translatedIds.size === sourceIds.size ? result : null;
}

