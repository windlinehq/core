import { expect, test } from "bun:test";
import { formatGitProgress, GitProgressParser } from "../src/git-progress";

// Recorded with git clone --progress --no-local and GIT_PROGRESS_DELAY=0.
const recording = await Bun.file(new URL("./fixtures/git-progress/clone.stderr", import.meta.url)).text();
const failure = await Bun.file(new URL("./fixtures/git-progress/failure.stderr", import.meta.url)).text();

test("parses the recorded clone phases and final counts", () => {
  const parser = new GitProgressParser();
  const events = [...parser.feed(recording), ...parser.finish()];
  expect(events.filter((event) => event.finished).map((event) => event.phase)).toEqual([
    "Enumerating objects", "Counting objects", "Compressing objects", "Receiving objects",
    "Resolving deltas", "Checking objects", "Updating files",
  ]);
  expect(events[0]).toEqual({ phase: "Enumerating objects", done: 371, finished: true });
  expect(events).toContainEqual({
    phase: "Receiving objects", percent: 100, done: 371, total: 371,
    bytes: Math.round(1.13 * 1024 ** 2), bytesPerSecond: Math.round(24.63 * 1024 ** 2), finished: true,
  });
  expect(events).toContainEqual({
    phase: "Resolving deltas", percent: 100, done: 320, total: 320, finished: true,
  });
  expect(events.at(-1)).toEqual({
    phase: "Updating files", percent: 100, done: 360, total: 360, finished: true,
  });
  expect(parser.errorText).toContain("Cloning into 'checkout'...");
  expect(parser.errorText).toContain("remote: Total 371");
  expect(parser.errorText).not.toContain("Receiving objects");
});

test("keeps partial lines across chunks and accepts split CRLF", () => {
  const singleChunk = new GitProgressParser();
  const split = new GitProgressParser();
  const expected = singleChunk.feed(recording);
  const events = [...recording].flatMap((character) => split.feed(character));
  expect(split.finish()).toEqual([]);
  expect(events).toEqual(expected);
  expect(split.errorText).toBe(singleChunk.errorText);

  const parser = new GitProgressParser();
  expect(parser.feed("first\nremote: Counting objects: 30% (3/")).toEqual([]);
  expect(parser.feed("10)\r")).toEqual([
    { phase: "Counting objects", percent: 30, done: 3, total: 10, finished: false },
  ]);
  expect(parser.feed("\nfatal: missing")).toEqual([]);
  expect(parser.finish()).toEqual([]);
  expect(parser.errorText).toBe("first\\u{a}fatal: missing");
});

test.each([
  ["1.20 MiB", "800.00 KiB/s", Math.round(1.20 * 1024 ** 2), 800 * 1024, "1.2 MiB at 800 KiB/s"],
  ["3.50 GiB", "2.50 MiB/s", 3.5 * 1024 ** 3, 2.5 * 1024 ** 2, "3.5 GiB at 2.5 MiB/s"],
  ["6.50 KiB", "120 bytes/s", 6.5 * 1024, 120, "6.5 KiB at 120 bytes/s"],
  ["950 bytes", "25 B/s", 950, 25, "950 bytes at 25 bytes/s"],
])("parses receiving %s at %s", (size, rate, bytes, bytesPerSecond, detail) => {
  const parser = new GitProgressParser();
  expect(parser.feed(`Receiving objects: 45% (45/100), ${size} | ${rate}, done.`)).toEqual([]);
  const events = parser.finish();
  expect(events).toEqual([
    { phase: "Receiving objects", percent: 45, done: 45, total: 100, bytes, bytesPerSecond, finished: true },
  ]);
  expect(formatGitProgress(events[0])).toBe(`Receiving objects 45% (${detail})`);
});

test("keeps Git diagnostics and escapes controls", () => {
  const parser = new GitProgressParser();
  expect(parser.feed(failure)).toEqual([]);
  expect(parser.errorText).toBe("fatal: repository 'missing-source' does not exist");
  expect(parser.feed("remote: \u001b[31mmessage\u202e\r\n")).toEqual([]);
  expect(parser.errorText).toBe(
    "fatal: repository 'missing-source' does not exist\\u{a}remote: \\u{1b}[31mmessage\\u{202e}",
  );
});

test("parses colored remote prefixes, phases with no counts, and filtering progress", () => {
  const parser = new GitProgressParser();
  expect(parser.feed("\u001b[32mremote:\u001b[0m \u001b[1mFiltering content\u001b[0m: 45%\r"))
    .toEqual([{ phase: "Filtering content", percent: 45, finished: false }]);
  expect(parser.feed("Receiving objects: 100% (12/12), 1.20 KiB | 1.20 KiB/s, done.\r"))
    .toEqual([{
      phase: "Receiving objects", percent: 100, done: 12, total: 12,
      bytes: Math.round(1.20 * 1024), bytesPerSecond: Math.round(1.20 * 1024), finished: true,
    }]);
});

test("bounds unfinished lines and retained diagnostics", () => {
  const parser = new GitProgressParser();
  parser.feed("x".repeat(100_000));
  parser.feed("y".repeat(100_000));
  expect(parser.feed("\nfatal: final diagnostic")).toEqual([]);
  parser.finish();
  expect(parser.errorText).toContain("[Git output line omitted]");
  expect(parser.errorText).toContain("fatal: final diagnostic");
  expect(parser.errorText.length).toBeLessThan(100_000);

  const flood = new GitProgressParser();
  flood.feed("error: repeated\n".repeat(20_000));
  expect(flood.errorText.length).toBeLessThan(100_000);
  expect(flood.errorText).toContain("[earlier Git output omitted]");
});
