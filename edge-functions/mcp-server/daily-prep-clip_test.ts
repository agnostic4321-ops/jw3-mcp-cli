// daily-prep-clip_test — the diary upsert stays under the app's 64 KB
// body_md CHECK (jw3_ai migration 20261217100200): keep the newest 60,000
// UTF-8 bytes, cut on a character boundary (mirror of agent-chat clipNoteTail).
// Also pins AGENT-09: propose_diary_note can overwrite a note, so destructiveHint.
import { assert, assertEquals } from "jsr:@std/assert@0.224.0";
import { clipNoteTail, DIARY_NOTE_MAX_BYTES } from "./daily-prep.ts";
import { TOOLS } from "./tools.ts";

const bytes = (s: string) => new TextEncoder().encode(s).length;

Deno.test("clipNoteTail: short notes pass through unchanged", () => {
  const s = "## Daily analysis — 2026-12-08\nok";
  assertEquals(clipNoteTail(s), s);
  const exact = "a".repeat(DIARY_NOTE_MAX_BYTES);
  assertEquals(clipNoteTail(exact), exact);
});

Deno.test("clipNoteTail: keeps the newest 60,000 bytes (ASCII)", () => {
  const s = "old".repeat(10_000) + "x".repeat(DIARY_NOTE_MAX_BYTES - 5) + "NEWER";
  const out = clipNoteTail(s);
  assertEquals(bytes(out), DIARY_NOTE_MAX_BYTES);
  assert(out.endsWith("NEWER"));
  assert(!out.includes("old"));
});

Deno.test("clipNoteTail: multi-byte text is cut on a character boundary", () => {
  const s = "中".repeat(30_000) + "末"; // 90,003 bytes
  const out = clipNoteTail(s);
  assert(bytes(out) <= DIARY_NOTE_MAX_BYTES);
  assert(!out.includes("\uFFFD"), "no broken character at the cut");
  assert(out.endsWith("末"));
  assertEquals(bytes(out), 60_000);
});

Deno.test("propose_diary_note is annotated destructive (replace overwrites the note)", () => {
  const t = (TOOLS as Array<{ name: string; annotations?: { destructiveHint?: boolean } }>)
    .find((x) => x.name === "propose_diary_note");
  assert(t, "propose_diary_note tool exists");
  assertEquals(t.annotations?.destructiveHint, true);
});
