// Molly's Bus Buddies — official rules (v2 buses + mystery + out-of-room; v6 boarding:
// the packed ring is a conveyor. The person at the bottom (the pickup) hops onto a
// matching bay bus if one has a seat; if not, they carry on round and the next person
// gets a turn. Pure functions, no DOM. Shared by the game, the solver and the tests.
import { BAY_COUNT, MIN_BAYS } from "./slots.js";
import { blockerMap, blocks, peel } from "./park.js";

// ---------- level helpers ----------

export function colourCounts(arr) {
  const c = {};
  for (const x of arr) c[x] = (c[x] || 0) + 1;
  return c;
}

export function seatCounts(buses) {
  const s = {};
  for (const b of buses) s[b.colour] = (s[b.colour] || 0) + b.capacity;
  return s;
}

export function peopleMatchSeats(level) {
  const q = colourCounts(level.queue);
  const s = seatCounts(level.buses);
  const keys = new Set([...Object.keys(q), ...Object.keys(s)]);
  for (const k of keys) if ((q[k] || 0) !== (s[k] || 0)) return false;
  return true;
}

export function queueConflicts(queue) {
  if (queue.length === 0) return 0;
  let runs = 1;
  for (let i = 1; i < queue.length; i++) if (queue[i] !== queue[i - 1]) runs++;
  return runs - new Set(queue).size;
}

/** Waves needed to clear the car park when nothing else matters (0 = all free at the start). */
export function maxBlockingDepth(buses) {
  const { layers, stuck } = peel(buses);
  return stuck.length ? Infinity : layers.length - 1;
}

/** How many buses cannot drive out at the start. */
export function blockedAtStart(buses) {
  const map = blockerMap(buses);
  return buses.filter((b) => map[b.id].length > 0).length;
}

// ---------- state ----------

export function clone(state) {
  return {
    loopCapacity: state.loopCapacity,
    tick: state.tick,
    queue: state.queue.slice(),
    loop: state.loop.slice(),
    parked: state.parked.map((b) => ({ ...b })),
    bays: state.bays.map((b) => (b ? { ...b } : null)),
    departed: state.departed.slice(),
    lost: state.lost ? { ...state.lost } : null,
  };
}

export function occupiedBayCount(state) {
  let n = 0;
  for (const b of state.bays) if (b) n++;
  return n;
}

/** Bay index of the earliest-arrived bay bus of this colour with a free seat, or -1. */
export function boardingBay(colour, bays) {
  let best = -1;
  for (let i = 0; i < bays.length; i++) {
    const b = bays[i];
    if (b && b.colour === colour && b.filled < b.capacity) {
      if (best < 0 || b.arrivedAt < bays[best].arrivedAt) best = i;
    }
  }
  return best;
}

/**
 * Official deterministic settle (v10: exit-crossing order). Mutates state.
 * The loop array is kept in spatial order round the ring and is never rotated:
 * loop index grows going backwards round the ring, so as the turntable turns the
 * people cross the bottom exit in increasing index order.
 * `start` is the index of the next person who will cross the exit (the screen works
 * it out from where people are drawn). We look at people in that order, one lap:
 * if a bay bus of their colour has a free seat they board it (earliest-arrived such
 * bus when two share a colour); otherwise they carry on round. People who boarded
 * leave a space, so the next person in the queue walks onto the ring (added at the
 * end of the array). After a full lap with nobody boarding we wait for a new bus.
 * Returns { events, peak }. Events: enter, board {at: index in the loop right then},
 * depart, and skip {n} (people who passed the exit without boarding; no state change).
 */
export function settle(state, start = 0) {
  const events = [];
  let peak = occupiedBayCount(state);
  let skips = 0;
  const flushSkip = () => { if (skips) { events.push({ type: "skip", n: skips }); skips = 0; } };
  const fill = () => {
    while (state.loop.length < state.loopCapacity && state.queue.length > 0) {
      const p = state.queue.shift();
      state.loop.push(p);
      flushSkip();
      events.push({ type: "enter", colour: p });
    }
  };
  // A bus that is already full drives off first. (v11: a tap made while the screen
  // was between a bus's last boarder and its departure used to leave that full bus
  // in its bay for ever, so the bays silted up and an empty bus had nobody to take.)
  for (let b = 0; b < state.bays.length; b++) {
    const bay = state.bays[b];
    if (bay && bay.filled >= bay.capacity) {
      state.bays[b] = null;
      state.departed.push(bay.id);
      events.push({ type: "depart", bay: b, busId: bay.id, colour: bay.colour });
    }
  }
  fill();
  peak = Math.max(peak, occupiedBayCount(state));
  let n = state.loop.length;
  if (n === 0) return { events, peak };
  let i = ((Math.trunc(start) % n) + n) % n;
  let checked = 0;
  for (let guard = 0; guard < 100000; guard++) {
    n = state.loop.length;
    if (n === 0) { flushSkip(); return { events, peak }; }
    if (i >= n) i = 0;
    if (checked >= n) return { events, peak }; // a full lap with nobody boarding
    const bi = boardingBay(state.loop[i], state.bays);
    if (bi >= 0) {
      flushSkip();
      const colour = state.loop[i];
      state.loop.splice(i, 1);
      const bay = state.bays[bi];
      bay.filled += 1;
      events.push({ type: "board", colour, bay: bi, busId: bay.id, at: i });
      if (bay.filled >= bay.capacity) {
        state.bays[bi] = null;
        state.departed.push(bay.id);
        events.push({ type: "depart", bay: bi, busId: bay.id, colour: bay.colour });
      }
      fill();
      peak = Math.max(peak, occupiedBayCount(state));
      checked = 0;
      if (i >= state.loop.length) i = 0;
      continue;
    }
    i = (i + 1) % n;
    skips += 1;
    checked += 1;
  }
  throw new Error("settle overflow");
}

/** Seats still empty on a bay bus (the countdown badge). */
export function seatsLeft(bayBus) {
  return bayBus ? bayBus.capacity - bayBus.filled : 0;
}

/** The colour of the person at the bottom pickup, or null. */
export function frontColour(state) {
  return state.loop[0] ?? state.queue[0] ?? null;
}

/** How many loading bays a level has (2 to 5; older data without a count gets all five). */
export function bayCountOf(level) {
  const n = level?.bays;
  return Number.isInteger(n) && n >= MIN_BAYS && n <= BAY_COUNT ? n : BAY_COUNT;
}

export function initialState(level) {
  const state = {
    loopCapacity: level.loopCapacity,
    tick: 0,
    queue: level.queue.slice(),
    loop: [],
    parked: parkedFromLevel(level),
    bays: new Array(bayCountOf(level)).fill(null),
    departed: [],
    lost: null,
  };
  settle(state);
  return state;
}

/** Parked buses for a level, each carrying the ids of the buses in its way (geometry is fixed). */
export function parkedFromLevel(level) {
  const map = blockerMap(level.buses);
  return level.buses.map((b) => ({
    id: b.id, colour: b.colour, capacity: b.capacity, x: b.x, y: b.y, angle: b.angle,
    mystery: b.mystery === true, blockers: map[b.id],
  }));
}

/** A bus can drive out when no parked bus touches the strip ahead of it (js/park.js). */
export function isUnblocked(bus, parked) {
  if (Array.isArray(bus.blockers)) {
    for (const b of parked) if (b.id !== bus.id && bus.blockers.includes(b.id)) return false;
    return true;
  }
  for (const b of parked) if (b.id !== bus.id && blocks(b, bus)) return false;
  return true;
}

/** A mystery bus shows its colour only once its way out is clear. */
export function isRevealed(bus, parked) {
  return !bus.mystery || isUnblocked(bus, parked);
}

export function hasFreeBay(state) {
  return state.bays.some((b) => b === null);
}

/** Moves that put a bus into a free bay (sending a bus when every bay is full loses instead). */
export function legalMoves(state) {
  if (state.lost || isWon(state) || !hasFreeBay(state)) return [];
  return state.parked.filter((b) => isUnblocked(b, state.parked) && !wouldStrand(state, b.id));
}

/** Bays all full and nobody on the ring can board: a dead end (only Undo helps). */
function strandedNow(state) {
  return !state.lost && !isWon(state) && !hasFreeBay(state) && !canAnyoneBoard(state);
}

/**
 * v11: would sending this bus now leave the game in a dead end? We place it, let
 * everyone board who can, and look: if every bay is then full and nobody on the
 * ring matches any of those buses, the level could never be finished. Such a tap
 * is refused gently (the bus wobbles and stays put). Never removes a winning move.
 */
export function wouldStrand(state, busId) {
  const bus = state.parked.find((b) => b.id === busId);
  if (!bus || !hasFreeBay(state)) return false;
  const next = clone(state);
  next.parked = next.parked.filter((b) => b.id !== busId);
  next.tick += 1;
  const bay = next.bays.findIndex((b) => b === null);
  next.bays[bay] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled: 0, arrivedAt: next.tick };
  settle(next);
  return strandedNow(next);
}

/** Why a tap is not a normal move: null if it parks in a bay, else "blocked" | "full" | "nope" (it would strand the level) | "over" | "missing". */
export function tapProblem(state, busId) {
  if (state.lost || isWon(state)) return "over";
  const bus = state.parked.find((b) => b.id === busId);
  if (!bus) return "missing";
  if (!isUnblocked(bus, state.parked)) return "blocked";
  if (!hasFreeBay(state)) return "full";
  if (wouldStrand(state, busId)) return "nope";
  return null;
}

/**
 * Send a bus out and settle. Returns a NEW state plus { bay, events, peak, lost }.
 * If every bay is already full the bus has nowhere to go: the level is lost
 * (state.lost = { busId }), the bus stays in its space, and Undo can take it back.
 */
export function applyMove(state, busId) {
  const problem = tapProblem(state, busId);
  if (problem === "full") {
    const next = clone(state);
    next.tick += 1;
    next.lost = { busId };
    return { state: next, bay: -1, events: [], peak: occupiedBayCount(next), lost: true };
  }
  if (problem) throw new Error(`illegal move ${busId}: ${problem}`);
  const next = clone(state);
  const idx = next.parked.findIndex((b) => b.id === busId);
  const bus = next.parked[idx];
  const bay = next.bays.findIndex((b) => b === null);
  next.parked.splice(idx, 1);
  next.tick += 1;
  next.bays[bay] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled: 0, arrivedAt: next.tick };
  const afterPlace = occupiedBayCount(next);
  const { events, peak } = settle(next);
  return { state: next, bay, events, peak: Math.max(afterPlace, peak), lost: false };
}

export function isLost(state) {
  return !!state.lost;
}

export function isWon(state) {
  return !state.lost && state.queue.length === 0 && state.loop.length === 0 &&
    state.parked.length === 0 && state.bays.every((b) => b === null);
}

/** True if anyone already on the ring could hop on from the pickup (after a turn). */
export function canAnyoneBoard(state) {
  for (const p of state.loop) if (boardingBay(p, state.bays) >= 0) return true;
  return false;
}

/**
 * Stuck: not won or lost, every bay is full, and nobody on the ring can hop on
 * even after a full turn. (People still in the feeders cannot reach the pickup
 * until a space frees on the ring.) Sending any other bus now loses.
 */
export function isStuck(state) {
  if (isWon(state) || state.lost) return false;
  if (canAnyoneBoard(state)) return false;
  // v11: also stuck when bays are free but every bus that could drive out would strand the level.
  return !hasFreeBay(state) || legalMoves(state).length === 0;
}

/**
 * Canonical key: parked ids, each bay's id + filled (+ arrival rank, because
 * FIFO boarding depends on it), queue and loop order.
 */
export function keyOf(state) {
  const parked = state.parked.map((b) => b.id).sort().join(",");
  const ticks = state.bays.filter(Boolean).map((b) => b.arrivedAt).sort((a, b) => a - b);
  const bays = state.bays.map((b) => (b ? `${b.id}:${b.filled}:${ticks.indexOf(b.arrivedAt)}` : "-")).join("|");
  const letter = (c) => (c === "pink" ? "k" : c[0]);
  return `${parked}#${bays}#${state.queue.map(letter).join("")}#${state.loop.map(letter).join("")}${state.lost ? "#lost:" + state.lost.busId : ""}`;
}

export function sameState(a, b) {
  return keyOf(a) === keyOf(b);
}

// ---------- game session with undo (used by the UI and tests) ----------

export function createSession(level, saved) {
  // A save made with a different number of bays (an older version of the game)
  // cannot be replayed on this level, so that level starts afresh.
  const fits = saved?.state && Array.isArray(saved.state.bays) && saved.state.bays.length === bayCountOf(level);
  const s = {
    level,
    state: fits ? clone(saved.state) : initialState(level),
    undoStack: fits && saved.undoStack ? saved.undoStack.map(clone) : [],
  };
  return s;
}

/**
 * Tap a bus. Returns { moved:false, problem } for a blocked bus (it bumps) or a finished level,
 * else { moved:true, bay, events, lost, before }. A move that loses can be undone.
 */
export function sessionTap(session, busId) {
  const problem = tapProblem(session.state, busId);
  if (problem && problem !== "full") return { moved: false, problem };
  const before = clone(session.state);
  const r = applyMove(session.state, busId);
  session.undoStack.push(before);
  session.state = r.state;
  return { moved: true, bay: r.bay, events: r.events, lost: r.lost, before };
}

/**
 * Replay one settle event on a state, so the screen can work out exactly where the
 * game is "right now" while earlier events are still being shown.
 */
export function applyEvent(state, e) {
  if (e.type === "enter") {
    if (state.queue.length) state.loop.push(state.queue.shift());
  } else if (e.type === "skip") {
    // v10: the loop keeps its spatial order; a skip only says people passed the exit.
  } else if (e.type === "board") {
    const bay = state.bays[e.bay];
    if (state.loop.length && bay) { state.loop.splice(e.at ?? 0, 1); bay.filled += 1; }
  } else if (e.type === "depart") {
    const bay = state.bays[e.bay];
    if (bay) { state.bays[e.bay] = null; state.departed.push(bay.id); }
  }
  return state;
}

/** The state after the first events of a log have been shown, starting from `base` (a copy). */
export function replayEvents(base, events) {
  const s = clone(base);
  for (const e of events) applyEvent(s, e);
  return s;
}

/**
 * Tap a bus while earlier boarding may still be on screen. `world` is the state as the
 * screen shows it right now (null when everything has settled). The new bus drives into
 * a free bay straight away and everyone still waiting is settled together with every
 * bus now in a bay, so people at the pickup board whichever bay bus matches their colour.
 * Deterministic for the same taps and the same moment. Returns like sessionTap plus
 * { base } (the world with the bus placed, before settling) for the screen to replay from.
 * A tap when every bay is full on screen right now is refused with problem "busy".
 */
export function sessionTapAt(session, busId, world = null, start = 0) {
  const problem = tapProblem(session.state, busId);
  // With a world on screen, the dead-end test below runs against that world instead.
  if (problem && problem !== "full" && !(problem === "nope" && world)) return { moved: false, problem };
  if (problem === "full") return sessionTap(session, busId);
  if (world && !hasFreeBay(world)) return { moved: false, problem: "busy" };
  const before = clone(session.state);
  const next = clone(world || session.state);
  const idx = next.parked.findIndex((b) => b.id === busId);
  if (idx < 0) return { moved: false, problem: "missing" };
  const bus = next.parked[idx];
  const bay = next.bays.findIndex((b) => b === null);
  next.parked.splice(idx, 1);
  next.tick += 1;
  next.bays[bay] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled: 0, arrivedAt: next.tick };
  const base = clone(next);
  const { events } = settle(next, start);
  if (strandedNow(next)) return { moved: false, problem: "nope" };
  session.undoStack.push(before);
  session.state = next;
  return { moved: true, bay, events, lost: false, before, base };
}

export function sessionUndo(session) {
  if (session.undoStack.length === 0) return false;
  session.state = session.undoStack.pop();
  return true;
}

export function sessionRestart(session) {
  session.state = initialState(session.level);
  session.undoStack = [];
}
