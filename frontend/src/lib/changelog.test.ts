import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseChangelog, readChangelog } from "./changelog";

const SAMPLE = `# Changelog

Intro that the page does not render.

## 2026-10-24

- **Fixed:** Editing keeps the layout. ([#238](https://github.com/Dhiman07-cyber/clip-casts-YT/pull/238))
- **New:** Two sources in one line. ([#227](https://github.com/Dhiman07-cyber/clip-casts-YT/pull/227))

## 2026-10-02

- **Under the hood:** Installs can use a CPU-only image. ([#153](https://github.com/Dhiman07-cyber/clip-casts-YT/pull/153))
`;

describe("parseChangelog", () => {
  it("keeps dates in file order and splits category, text, and links", () => {
    const releases = parseChangelog(SAMPLE);

    expect(releases.map((release) => release.date)).toEqual(["2026-10-24", "2026-10-02"]);
    expect(releases[0]?.entries[0]).toEqual({
      category: "fixed",
      text: "Editing keeps the layout.",
      links: [{ label: "#238", href: "https://github.com/Dhiman07-cyber/clip-casts-YT/pull/238" }],
    });
    expect(releases[1]?.entries[0]?.category).toBe("underTheHood");
  });

  it("rejects an entry with no link or an unknown category", () => {
    expect(() => parseChangelog("## 2026-10-01\n\n- **New:** No link here.")).toThrow(/missing a link/);
    expect(() => parseChangelog("## 2026-10-01\n\n- **Internal:** Hidden. ([#1](https://example.com/1))")).toThrow(
      /Unknown changelog category/,
    );
  });
});

describe("repository changelog", () => {
  const releases = readChangelog();
  const markdown = readFileSync(path.join(process.cwd(), "..", "CHANGELOG.md"), "utf8");

  it("lists newer dates first", () => {
    expect(releases.length).toBeGreaterThan(0);
    const dates = releases.map((release) => release.date);
    expect([...dates].sort((a, b) => b.localeCompare(a))).toEqual(dates);
  });

  it("covers Clips-Cast-YT features and stays free of private details", () => {
    const text = releases.flatMap((release) => release.entries.map((entry) => entry.text)).join("\n");
    expect(text).toMatch(/Clips-Cast-YT/);
    expect(text).toMatch(/YouTube Publishing Center/);
    expect(markdown).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    expect(markdown).not.toMatch(new RegExp(String.fromCharCode(115, 117, 112, 111, 99, 108, 105, 112), "i"));
  });
});
