// v11: an empty bus must never take the last bay with nobody left to fill it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSession, sessionTap, sessionTapAt, sessionUndo, settle, replayEvents, legalMoves, tapProblem,
  isStuck, isWon, isLost, colourCounts, seatCounts, clone,
} from "../js/game.js";
import { candidate, targetFor, rng } from "../tools/design-levels.mjs";
import { loadCampaign } from "./helpers.mjs";

const levels = loadCampaign();

test("every level has exactly one seat per passenger in every colour", () => {
  assert.equal(levels.length, 100);
  for (const l of levels) {
    const people = colourCounts(l.queue), seats = seatCounts(l.buses);
    assert.deepEqual(Object.keys(seats).sort(), Object.keys(people).sort(), `level ${l.id} colours`);
    for (const c of Object.keys(seats)) assert.equal(seats[c], people[c], `level ${l.id} ${c}: ${seats[c]} seats for ${people[c]} people`);
  }
});

test("the level designer also builds one seat per passenger in every colour", () => {
  let built = 0;
  for (const id of [1, 6, 25, 50, 75, 100]) {
    for (let k = 0; k < 4; k++) {
      const c = candidate(targetFor(id), rng(id * 1000 + k));
      if (!c) continue;
      built++;
      assert.deepEqual(colourCounts(c.queue), seatCounts(c.buses), `designer level ${id} try ${k}`);
    }
  }
  assert.ok(built >= 6);
});

// Ring full of greens and blues; only one red person in the whole level, so the
// second empty red bus has nobody to take it.
const tiny = (bays = 2) => ({
  id: 98, name: "test", bays, loopCapacity: 6, park: { w: 40, h: 10 },
  queue: ["red", ...Array(10).fill("green"), ...Array(4).fill("blue")],
  buses: [
    { id: "r1", colour: "red", capacity: 1, x: 2, y: 5, angle: 0 },
    { id: "g1", colour: "green", capacity: 10, x: 5, y: 5, angle: 0 },
    { id: "b1", colour: "blue", capacity: 4, x: 8, y: 5, angle: 0 },
  ],
});

test("a bus whose colour has nobody left to board it cannot take the last bay; it stays put", () => {
  const s = createSession(tiny(2));
  assert.equal(sessionTap(s, "b1").moved, true, "blue waits in bay 1 (no blue on the ring yet)");
  // Make the dead end: the ring holds only greens, so a red bus in the last bay
  // would sit there with nobody to take it and every bay full.
  s.state.loop = s.state.loop.map(() => "green");
  assert.equal(tapProblem(s.state, "r1"), "nope");
  const before = clone(s.state);
  const t = sessionTap(s, "r1");
  assert.equal(t.moved, false);
  assert.equal(t.problem, "nope");
  assert.deepEqual(s.state, before, "nothing changes and the bus stays in its space");
  assert.ok(!legalMoves(s.state).some((b) => b.id === "r1"));
  // the green bus is still fine: the greens on the ring fill it
  assert.equal(tapProblem(s.state, "g1"), null);
  // the same check runs while earlier boarding is still on screen
  const w = sessionTapAt(s, "r1", clone(s.state), 0);
  assert.equal(w.moved, false);
  assert.equal(w.problem, "nope");
  assert.deepEqual(s.state, before);
});

test("a full bus left in its bay by a tap between its last boarder and its departure drives off", () => {
  const s = { loopCapacity: 6, tick: 2, queue: [], loop: ["blue"], parked: [], departed: [], lost: null,
    bays: [{ id: "r1", colour: "red", capacity: 2, filled: 2, arrivedAt: 1 }, null, null] };
  const { events } = settle(s);
  assert.equal(s.bays[0], null);
  assert.deepEqual(s.departed, ["r1"]);
  assert.ok(events.some((e) => e.type === "depart" && e.busId === "r1"));
});

function fuzz(level, seed, games) {
  let r = seed >>> 0;
  const rnd = () => { r = (r * 1103515245 + 12345) % 2147483648; return r / 2147483648; };
  const out = { won: 0, stuck: 0, fullLeft: 0, unclaimedShort: 0 };
  for (let g = 0; g < games; g++) {
    const s = createSession(level);
    let base = null, events = [];
    for (let step = 0; step < 300; step++) {
      if (isWon(s.state)) { out.won++; break; }
      if (isStuck(s.state) || isLost(s.state)) { out.stuck++; break; }
      if (s.state.bays.some((b) => b && b.filled >= b.capacity)) out.fullLeft++;
      // every bus still in the car park has enough of its colour left over (on the ring,
      // in the feeders or still to come) once the bay buses' empty seats are taken off
      const left = colourCounts(s.state.loop.concat(s.state.queue));
      for (const b of s.state.bays) if (b) left[b.colour] = (left[b.colour] || 0) - (b.capacity - b.filled);
      for (const b of s.state.parked) if ((left[b.colour] || 0) < b.capacity) out.unclaimedShort++;
      const free = s.state.parked.filter((b) => !tapProblem(s.state, b.id) || tapProblem(s.state, b.id) === "nope");
      if (!free.length) { if (base) { base = null; events = []; continue; } out.stuck++; break; }
      // the screen may be part-way through the last tap's boarding
      const k = events.length ? Math.floor(rnd() * (events.length + 1)) : 0;
      const world = base && k < events.length ? replayEvents(base, events.slice(0, k)) : null;
      const res = sessionTapAt(s, free[Math.floor(rnd() * free.length)].id, world, Math.floor(rnd() * 48));
      if (!res.moved) { base = null; events = []; continue; }
      base = res.base; events = res.events;
    }
  }
  return out;
}

test("fast taps on every level never reach a dead end or leave a full bus in a bay", () => {
  for (const l of levels) {
    const f = fuzz(l, l.id * 7 + 3, 6);
    assert.equal(f.stuck, 0, `level ${l.id}: dead end reached`);
    assert.equal(f.fullLeft, 0, `level ${l.id}: a full bus stayed in its bay`);
    assert.equal(f.unclaimedShort, 0, `level ${l.id}: a parked bus had too few passengers left`);
    assert.equal(f.won, 6, `level ${l.id}: every game finishes`);
  }
});

test("Undo from the stuck screen gives back a playable level that can still be won", () => {
  const l = levels.find((x) => x.id === 3);
  const s = createSession(l);
  sessionTap(s, legalMoves(s.state)[0].id);
  const keep = clone(s.state);
  // An old save could hold a dead end: every free bay holds a bus nobody on the ring matches.
  s.undoStack.push(clone(s.state));
  while (s.state.bays.some((b) => b === null)) {
    const cand = s.state.parked.find((b) => b.blockers.every((id) => !s.state.parked.some((p) => p.id === id)));
    s.state.parked = s.state.parked.filter((b) => b.id !== cand.id);
    s.state.tick += 1;
    s.state.bays[s.state.bays.indexOf(null)] = { id: cand.id, colour: "purple", capacity: 4, filled: 0, arrivedAt: s.state.tick };
  }
  assert.equal(isStuck(s.state), true, "the stuck screen would show");
  assert.ok(sessionUndo(s));
  assert.deepEqual(s.state, keep);
  assert.equal(isStuck(s.state), false);
  assert.ok(legalMoves(s.state).length > 0, "there are buses to tap again");
  let r = 5;
  for (let step = 0; step < 300 && !isWon(s.state); step++) {
    const m = legalMoves(s.state);
    assert.ok(m.length > 0, "never stuck after Undo");
    r = (r * 1103515245 + 12345) % 2147483648;
    sessionTap(s, m[r % m.length].id);
  }
  assert.ok(isWon(s.state), "the level can still be finished");
});

test("the stuck screen and the out-of-room card put Undo first and also offer Start again and Levels", async () => {
  const { readText } = await import("./helpers.mjs");
  const html = readText("index.html");
  const i = html.indexOf('id="stuck"');
  const box = html.slice(i, html.indexOf("</div>\n</body>", i));
  assert.ok(box.indexOf("stuck-undo") < box.indexOf("stuck-restart"));
  assert.ok(box.indexOf("stuck-restart") > 0 && box.indexOf("stuck-levels") > 0);
  const main = readText("js/main.js");
  assert.match(main, /\$\("stuck-undo"\)\.addEventListener\("click", undo\)/);
  assert.match(main, /\$\("stuck-levels"\)\.addEventListener/);
});
