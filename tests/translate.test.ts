import { describe, expect, it } from "vitest";
import { parseTranslations, protectFormatting } from "../lib/translate";

describe("translation response handling", () => {
  const cues = [
    { id: 0, text: "<i>Hello</i> there" },
    { id: 1, text: "Goodbye" },
  ];

  it("restores formatting tags after translation", () => {
    const { protectedCues, tagsById } = protectFormatting(cues);
    expect(protectedCues[0].text).not.toContain("<i>");
    const [open, close] = protectedCues[0].text.match(/__SRT_FORMAT_\d+__/g)!;
    const response = JSON.stringify({
      translations: [
        { id: 0, text: `${open}Сайн уу${close}` },
        { id: 1, text: "Баяртай" },
      ],
    });
    expect(parseTranslations(response, cues, tagsById)).toEqual([
      { id: 0, text: "<i>Сайн уу</i>" },
      { id: 1, text: "Баяртай" },
    ]);
  });

  it("accepts JSON wrapped in a code fence", () => {
    const { tagsById } = protectFormatting([{ id: 1, text: "Goodbye" }]);
    const response = '```json\n{"translations":[{"id":1,"text":"Баяртай"}]}\n```';
    expect(parseTranslations(response, [{ id: 1, text: "Goodbye" }], tagsById)).toEqual([
      { id: 1, text: "Баяртай" },
    ]);
  });

  it("rejects missing or unknown ids", () => {
    const { tagsById } = protectFormatting(cues);
    expect(
      parseTranslations('{"translations":[{"id":1,"text":"Баяртай"}]}', cues, tagsById),
    ).toBeNull();
    expect(
      parseTranslations(
        '{"translations":[{"id":0,"text":"a"},{"id":5,"text":"b"}]}',
        cues,
        tagsById,
      ),
    ).toBeNull();
  });
});
