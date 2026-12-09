import assert from "node:assert/strict";
import { ApiError } from "../http.ts";
import { parseCursor } from "./reports.ts";

const id = "44444444-4444-4444-8444-444444444444";

Deno.test("a list cursor is a real date and a transaction id, exactly as returned", () => {
  assert.deepEqual(parseCursor(`2026-11-08|${id}`), { date: "2026-11-08", id });
  for (
    const cursor of [
      "",
      id,
      "2026-11-08",
      `2026-11-08|${"-".repeat(36)}`,
      `2026-11-08|${id.slice(1)}`,
      `2026-13-01|${id}`,
      `2026-02-30|${id}`,
      `08/11/2026|${id}`,
      `2026-11-08|${id}|extra`,
      `2026-11-08|${id}' OR true --`,
    ]
  ) {
    assert.throws(
      () => parseCursor(cursor),
      (error) =>
        error instanceof ApiError && error.status === 400 && error.code === "invalid_cursor",
      cursor,
    );
  }
});
