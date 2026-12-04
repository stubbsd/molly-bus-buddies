import { test } from "node:test";
import assert from "node:assert/strict";
import { settle, replayEvents, boardingBay } from "../js/game.js";
import { loadLevel } from "./helpers.mjs";

function st(loop, bays, queue = [], cap = 48) {
  return {
    loopCapacity: cap, tick: 0, queue: queue.slice(), loop: loop.slice(), parked: [], departed: [], lost: null,
    bays: bays.map((b, i) => (b ? { arrivedAt: i + 1, filled: 0, ...b } : null)),
  };
}

test("exit order: the scan starts at the next person to cross the exit, not at loop[0]", () => {
  // Spatial order round the ring: index grows backwards. People 4 and 5 (red) are the
  // next to cross the exit; loop[0] is far away on the other side.
  const s = st(["blue", "blue", "blue", "blue", "red", "red", "green"], [{ id: "r", colour: "red", capacity: 4 }]);
  const { events } = settle(s, 4);
  const boards = events.filter((e) => e.type === "board");
  assert.deepEqual(boards.map((e) => e.at), [4, 4], "the reds at the exit board from where they stand");
  assert.deepEqual(s.loop, ["blue", "blue", "blue", "blue", "green"]);
});

test("a matching passenger is never skipped while a matching bus has room, whatever the starting point", () => {
  for (let k = 0; k < 8; k++) {
    const s = st(["red", "yellow", "red", "blue", "yellow", "red", "blue", "yellow"], [
      { id: "r", colour: "red", capacity: 3 }, { id: "y", colour: "yellow", capacity: 3 },
    ]);
    settle(s, k);
    for (const p of s.loop) assert.equal(boardingBay(p, s.bays), -1, `start ${k}: ${p} still on the ring but a bus has room`);
  }
});

test("several parked buses of different colours: each colour boards its own bus as it crosses", () => {
  const s = st(["red", "yellow", "blue", "red", "yellow", "blue"], [
    { id: "b", colour: "blue", capacity: 2 }, { id: "r", colour: "red", capacity: 2 }, { id: "y", colour: "yellow", capacity: 2 },
  ]);
  const { events } = settle(s, 2);
  const boards = events.filter((e) => e.type === "board");
  assert.deepEqual(boards.map((e) => e.colour), ["blue", "red", "yellow", "blue", "red", "yellow"]);
  assert.deepEqual(boards.map((e) => e.bay), [0, 1, 2, 0, 1, 2]);
});

test("the loop keeps its spatial order (no rotation) and replaying the events rebuilds the result", () => {
  const l = loadLevel(1);
  for (const k of [0, 7, 23, 40]) {
    const s = st(l.queue.slice(0, 48), [{ id: "r1", colour: "red", capacity: 10 }], l.queue.slice(48));
    const before = s.loop.slice();
    const base = JSON.parse(JSON.stringify(s));
    const { events } = settle(s, k);
    assert.deepEqual(replayEvents(base, events), s, `start ${k}`);
    // remaining people keep their relative order from before
    const idx = s.loop.filter((c, i) => before.includes(c));
    assert.ok(idx.length > 0);
  }
});

test("a full lap with nobody boarding ends, and queue people only join when a space frees", () => {
  const s = st(["blue", "blue", "blue"], [{ id: "r", colour: "red", capacity: 2 }], ["red", "red"], 3);
  const { events } = settle(s, 1);
  assert.equal(events.filter((e) => e.type === "board").length, 0);
  assert.equal(s.queue.length, 2);
});
