import { describe, expect, it } from "vitest";
import { withImageLinkNote } from "../src/helpers/image-links.js";

const upload = (name: string) => `/api/uploads/images/markdown-images/54/${name}`;

describe("withImageLinkNote", () => {
  it("returns text without uploaded image links unchanged", () => {
    const text = "Plain request with ![remote](https://images.example.test/a.png) and [a link](/api/uploads/images/x.png).";
    expect(withImageLinkNote(text, "https://tasks.example.test")).toBe(text);
  });

  it("counts each uploaded image once, whatever its size or readability", () => {
    const text = Array.from({ length: 22 }, (_, index) => `![shot ${index}](${upload(`${index}.png`)})`)
      .concat(`![again](${upload("0.png")})`).join("\n");
    const note = withImageLinkNote(text, "https://tasks.example.test");
    expect(note.startsWith(`${text}\n\n## Linked images\n`)).toBe(true);
    expect(note).toContain("This text links 22 uploaded images; none are attached.");
    expect(note).toContain("served by https://tasks.example.test without sign-in");
  });

  it("reads escaped brackets in alt text", () => {
    const note = withImageLinkNote(`![a \\] b](${upload("x.png")})`, "https://tasks.example.test");
    expect(note).toContain("This text links 1 uploaded image; none are attached.");
  });

  it("scans backslash-heavy text in linear time", () => {
    const text = `![${"\\\\".repeat(5_000)}x and more text`;
    const started = performance.now();
    expect(withImageLinkNote(text, "https://tasks.example.test")).toBe(text);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
