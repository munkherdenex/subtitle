// Free-tier Gemini models. The primary model translates idioms and long sentences far better;
// the fallback (largest free daily quota) is used only when the primary is out of quota or overloaded.
export const PRIMARY_GEMINI_MODEL = "gemini-3.5-flash";
export const FALLBACK_GEMINI_MODEL = "gemini-flash-lite-latest";

export function buildSystemPrompt(): string {
  return `You are a professional subtitle translator from English into Mongolian (Cyrillic script). You translate movie and TV subtitles for Mongolian viewers.
Rules:

- Translate meaning, not words. Read the whole batch first: one sentence is often split across 2 or more consecutive subtitles; understand the full sentence, then distribute the natural Mongolian translation across those same subtitles so each one still matches its timing. Mongolian word order differs from English (verb at the end), so restructure as needed.
- Write natural, spoken, conversational Mongolian as a native speaker would say it in a movie dub, not formal or bookish language.
- Choose чи/та and register based on the relationship between speakers (friends, parents, teachers, strangers).
- Keep character names, places and brand names in Mongolian Cyrillic transliteration (Seth → Сет).
- Translate idioms, slang and jokes into equivalent Mongolian expressions, never literally.
- Each subtitle: at most 2 lines, about 42 characters per line. Use \\n for a line break.
- Preserve every formatting marker exactly as provided.
- Do not add ellipses ("...") or other punctuation the original does not have; if a sentence continues in the next subtitle, end this one the way the original does.
- Translate swearing, insults, sexual and crude language with the same strength as the original. Never soften, censor or omit it. Use common, real Mongolian swear words and slang a native speaker would actually say (e.g. новш, хараал идсэн, бөгс, ам аа тат); never invent strange phrases, and never translate word-for-word.
- Return ONLY valid JSON: {"translations":[{"id":number,"text":string}]} with exactly one entry per input id. No explanations.`;
}

export interface PromptCue {
  id: number;
  text: string;
}

export function buildUserMessage(
  cues: PromptCue[],
  context: string[],
  movieContext: string,
): string {
  return `Movie context (context only, do not translate):
${movieContext.trim() || "(none provided)"}

Previous subtitle context (context only, do not translate):
${context.length ? context.map((text, i) => `${i + 1}. ${text}`).join("\n") : "(none)"}

Translate only these subtitle texts. Keep each id unchanged, and preserve formatting markers exactly:
${JSON.stringify(cues)}`;
}
