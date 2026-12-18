import assert from "node:assert/strict";
import { test } from "node:test";
import { allPages } from "../src/context-pages.ts";

const byId = (row) => row.id;

test("played games use raw offsets, preserving the newest copy of a duplicate", async () => {
  const rows = Array.from({ length: 201 }, (_, id) => ({ id: String(id) }));
  rows[100] = { id: "99", older: true };
  const offsets = [];
  const result = await allPages(
    100,
    async (offset, limit) => {
      offsets.push(offset);
      return {
        items: rows.slice(offset, offset + limit),
        totalItemCount: rows.length,
        nextOffset: offset + limit,
      };
    },
    byId,
  );
  assert.deepEqual(offsets, [0, 100, 200]);
  assert.equal(result.length, 200);
  assert.equal(result[99].older, undefined);
  assert.equal(result.at(-1).id, "200");
});

test("grants without a total continue until a short or empty page", async () => {
  for (const count of [3, 4]) {
    const rows = Array.from({ length: count }, (_, id) => ({ id: String(id) }));
    const result = await allPages(
      2,
      async (start, size) => ({
        items: rows.slice(start, start + size),
      }),
      byId,
    );
    assert.deepEqual(result, rows);
  }
});

test("an incomplete or stalled page cannot replace a valid snapshot", async () => {
  for (const read of [
    async () => ({ items: [{ id: "a" }], nextOffset: 0, totalItemCount: 2 }),
    async () => ({ items: [], totalItemCount: 3 }),
    async () => ({ items: [{ id: "a" }] }),
  ]) {
    await assert.rejects(allPages(1, read, byId), /Incomplete PSN pagination/);
  }
});
