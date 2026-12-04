// Dev-only: drives headless Chrome over the DevTools protocol (Node stdlib only)
// to take the SPEC.md §9.3 screenshots and run an offline service-worker check.
//   node tools/browser-check.mjs [baseUrl]        (default http://127.0.0.1:8765/)
// Needs Google Chrome or Chromium on PATH (CHROME=/path/to/chrome to override).
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initialState, applyMove, legalMoves, isStuck, isUnblocked, tapProblem, clone, settle, createSession, sessionTapAt } from "../js/game.js";
import { loadLevel as readLevel, analyseLevel } from "./solve.mjs";

const BASE = process.argv[2] || "http://127.0.0.1:8765/";
const OUT = new URL("../docs/screenshots/", import.meta.url);
mkdirSync(OUT, { recursive: true });
const MOTION_DIR = process.env.MOTION_OUT ? resolve(process.env.MOTION_OUT) : "";
if (MOTION_DIR) mkdirSync(MOTION_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch() {
  const port = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(process.env.CHROME || "google-chrome", [
    "--headless=new", `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${mkdtempSync(join(tmpdir(), "bb-chrome-"))}`, "--disable-gpu", "--hide-scrollbars", "about:blank",
  ], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); const t = (await r.json()).find((x) => x.type === "page"); if (t) return { chrome, ws: t.webSocketDebuggerUrl }; } catch {}
    await sleep(200);
  }
  throw new Error("chrome did not start");
}

function client(url) {
  const ws = new WebSocket(url);
  let id = 0; const pending = new Map(); const listeners = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result); }
    else for (const l of listeners) l(msg);
  };
  const ready = new Promise((r) => (ws.onopen = r));
  return {
    ready,
    send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }),
    on: (fn) => listeners.push(fn),
    close: () => ws.close(),
  };
}

const { chrome, ws } = await launch();
const c = client(ws); await c.ready;
const errors = [];
let phase = "start";
c.on((m) => {
  if (m.method === "Runtime.exceptionThrown") errors.push(`[${phase}] ` + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === "Log.entryAdded" && m.params.entry.level === "error") errors.push(`[${phase}] ` + m.params.entry.text + " " + (m.params.entry.url || ""));
});
await c.send("Page.enable"); await c.send("Runtime.enable"); await c.send("Log.enable");
const evaluate = async (expr) => (await c.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
async function go(url, w, h, dsf = 2) {
  phase = url + " " + w + "x" + h + " dsf=" + dsf;
  await c.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: dsf, mobile: w < 1300 });
  await c.send("Page.navigate", { url });
  for (let i = 0; i < 50; i++) { await sleep(150); if (await evaluate("document.readyState === 'complete' && !!window.__busBuddies")) break; }
  await sleep(500);
}
async function shot(name) {
  const r = await c.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(new URL(name, OUT), Buffer.from(r.data, "base64"));
  console.log("saved docs/screenshots/" + name);
}
async function idle() { for (let i = 0; i < 200; i++) { await sleep(200); if (!(await evaluate("window.__busBuddies.busy"))) return; } throw new Error("idle timeout: the board was still moving after 40s"); }
const fresh = () => evaluate("localStorage.clear(); true");

// v11: a legal move list after which some free bus would strand the level (that tap is refused).
function pathToRefusal(level) {
  const seen = new Set();
  const dfs = (st, path) => {
    const nope = st.parked.find((b) => isUnblocked(b, st.parked) && tapProblem(st, b.id) === "nope");
    if (nope) return { path, nope: nope.id, states: [] };
    if (path.length > 8) return null;
    for (const b of legalMoves(st)) {
      const r = applyMove(st, b.id);
      const k = JSON.stringify(r.state.bays) + r.state.parked.map((x) => x.id).join() + r.state.loop.join("");
      if (seen.has(k)) continue; seen.add(k);
      const got = dfs(r.state, [...path, b.id]);
      if (got) return got;
    }
    return null;
  };
  return dfs(initialState(level), []);
}

/** A saved game (as an older version could have left) that is stuck, with Undo history. */
function stuckSave(level, path, nopeId) {
  const undoStack = [];
  let st = initialState(level);
  for (const id of path) { undoStack.push(clone(st)); st = applyMove(st, id).state; }
  undoStack.push(clone(st));
  const s = clone(st);
  const bus = s.parked.find((b) => b.id === nopeId);
  s.parked = s.parked.filter((b) => b.id !== nopeId);
  s.tick += 1;
  s.bays[s.bays.indexOf(null)] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled: 0, arrivedAt: s.tick };
  settle(s);
  if (!isStuck(s)) throw new Error("stuck save is not stuck");
  return { soundMuted: true, completedLevels: [], currentLevel: level.id, inProgress: { levelId: level.id, state: s, undoStack, redoStack: [] } };
}
async function loadSave(save, w, h, dsf = 2) {
  // Write the save before the app's own code runs (leaving a page saves its progress over it).
  const { identifier } = await c.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("mollysBusBuddies.v4", ${JSON.stringify(JSON.stringify(save))});`,
  });
  await go(BASE, w, h, dsf);
  await c.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  await evaluate("document.getElementById('btn-play').click(); true");
  await sleep(900);
}
const vis = (id) => evaluate(`!document.getElementById('${id}').hidden`);

async function tapAll(ids) { for (const id of ids) { await evaluate(`window.__busBuddies.tap('${id}'); true`); await idle(); } }

async function shotTo(dir, name) {
  const r = await c.send("Page.captureScreenshot", { format: "png" });
  const dest = join(dir, name);
  writeFileSync(dest, Buffer.from(r.data, "base64"));
  return dest;
}

function motionStats(samples, door, label) {
  const jumps = [];
  const births = [];
  const deaths = [];
  const boardStarts = [];
  const ringMoves = [];
  const dts = [];
  for (let i = 1; i < samples.length; i++) {
    const dt = Math.max(0.001, (samples[i].t - samples[i - 1].t) / 1000);
    dts.push(samples[i].t - samples[i - 1].t);
    const prev = new Map(samples[i - 1].people.map((p) => [p.id, p]));
    const cur = new Map(samples[i].people.map((p) => [p.id, p]));
    for (const [id, p] of cur) {
      const q = prev.get(id);
      if (!q) {
        births.push({ i, id, role: p.role, colour: p.colour });
        continue;
      }
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      const boarder = p.role === "boarder" || q.role === "boarder";
      // Speed caps: ring at 1.5x a large iPad lap, boarders walking to a bus.
      const lim = (boarder ? 2800 : 1600) * dt + 32;
      const step33 = d * (0.033 / dt);
      if (p.role === "ring") ringMoves.push(step33);
      if (d > lim) jumps.push({ i, id, role: p.role, from: q.role, colour: p.colour, d: Math.round(d * 10) / 10, dt: Math.round(dt * 1000), lim: Math.round(lim * 10) / 10 });
    }
    for (const [id, q] of prev) {
      if (cur.has(id)) continue;
      deaths.push({ i, id, role: q.role, colour: q.colour });
    }
  }
  const badBirths = births.filter((b) => b.role !== "boarder");
  const badDeaths = deaths.filter((d) => d.role !== "boarder");
  for (const s of samples) {
    if (s.flyers) {
      /* even if a person list dropped the pose, the flyer count is recorded */
    }
    for (const p of s.people) {
      if (p.role !== "boarder") continue;
      const fromDoor = door ? Math.hypot(p.x - door.x, p.y - door.y) : 0;
      boardStarts.push({ id: p.id, fromDoor: Math.round(fromDoor) });
    }
  }
  const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(p * (a.length - 1)))] : 0);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const max = (a) => (a.length ? Math.max(...a) : 0);
  const fts = dts.slice().sort((a, b) => a - b);
  const omegas = [];
  for (let i = 1; i < samples.length; i++) {
    const dt = Math.max(0.001, (samples[i].t - samples[i - 1].t) / 1000);
    const prev = new Map(samples[i - 1].people.map((p) => [p.id, p]));
    for (const p of samples[i].people) {
      if (p.role !== "ring" || p.a == null) continue;
      const q = prev.get(p.id);
      if (!q || q.a == null) continue;
      let d = p.a - q.a;
      d = ((d + 180) % 360 + 360) % 360 - 180;
      omegas.push(d / dt);
    }
  }
  const meanW = avg(omegas);
  const varW = omegas.length ? omegas.reduce((s, x) => s + (x - meanW) ** 2, 0) / omegas.length : 0;
  const sdW = Math.sqrt(varW);
  const ang = { n: omegas.length, meanDegS: Math.round(meanW * 100) / 100, sd: Math.round(sdW * 100) / 100, cv: meanW ? Math.round((sdW / Math.abs(meanW)) * 1000) / 1000 : 0 };
  return {
    label,
    frames: samples.length,
    people: samples[0]?.people.length ?? 0,
    durationMs: samples.length > 1 ? Math.round(samples[samples.length - 1].t - samples[0].t) : 0,
    maxJump: Math.round(max([...jumps.map((j) => j.d), 0]) * 10) / 10,
    jumpCount: jumps.length,
    jumps: jumps.slice(0, 8),
    avgRingStep33: Math.round(avg(ringMoves) * 100) / 100,
    maxRingStep33: Math.round(max(ringMoves) * 10) / 10,
    moving: avg(ringMoves) > 0.4,
    badBirths, badDeaths,
    boardersSeen: new Set(boardStarts.map((b) => b.id)).size,
    maxFlyers: Math.max(0, ...samples.map((s) => s.flyers || 0)),
    nearestBoarderToDoor: boardStarts.length ? Math.min(...boardStarts.map((b) => b.fromDoor)) : null,
    frameMs: fts.length ? { n: fts.length, median: Math.round(pct(fts, 0.5)), p95: Math.round(pct(fts, 0.95)), over50: fts.filter((x) => x > 50).length } : null,
    ang,
  };
}

function every33(samples) {
  if (!samples.length) return [];
  const out = [samples[0]];
  for (const s of samples) {
    if (s.t - out[out.length - 1].t >= 30) out.push(s);
  }
  if (out[out.length - 1] !== samples[samples.length - 1]) out.push(samples[samples.length - 1]);
  return out;
}

async function recordMotion(tag, ms) {
  const door = await evaluate("window.__busBuddies.door");
  const samples = (await evaluate(`window.__busBuddies.capture(${ms})`)) || [];
  const statsRaf = motionStats(samples, door, tag + "-raf");
  const stats33 = motionStats(every33(samples), door, tag);
  const ok = statsRaf.jumpCount === 0 && statsRaf.badBirths.length === 0 && statsRaf.badDeaths.length === 0 && statsRaf.moving
    && stats33.jumpCount === 0 && stats33.badBirths.length === 0 && stats33.badDeaths.length === 0 && stats33.moving;
  stats33.ok = ok;
  stats33.raf = { frames: statsRaf.frames, jumpCount: statsRaf.jumpCount, maxJump: statsRaf.maxJump, frameMs: statsRaf.frameMs };
  console.log("motion " + tag + ":", JSON.stringify({ ...stats33, jumps: stats33.jumps, badBirths: stats33.badBirths, badDeaths: stats33.badDeaths }));
  if (MOTION_DIR) writeFileSync(join(MOTION_DIR, tag + "-stats.json"), JSON.stringify({ stats: stats33, raf: statsRaf, sampleCount: samples.length }, null, 2));
  return { stats: stats33, samples, door };
}

async function recordShots(tag, n, interval) {
  if (!MOTION_DIR) return;
  for (let i = 0; i < n; i++) {
    await shotTo(MOTION_DIR, `${tag}-${String(i + 1).padStart(2, "0")}.png`);
    if (i < n - 1) await sleep(interval);
  }
}

async function waitForBoarders(ms = 9000) {
  // Forward-only resync can take most of a 7.5s lap when the door person has
  // just moved on. Wait for the first boarder before sampling the stream.
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const n = await evaluate("(window.__busBuddies.boarders() || []).length");
    if (n > 0) return n;
    await sleep(80);
  }
  throw new Error("no boarders appeared within " + ms + "ms");
}

async function tapAndConfirm(id) {
  let info = null;
  for (let i = 0; i < 25; i++) {
    info = await evaluate(`(function(){
      const b = window.__busBuddies;
      if (!b || !b.state) return { ok: false, reason: "no-session" };
      if (b.busy) return { ok: false, reason: "busy", phase: b.phase };
      const ids = (b.state.parked || []).map((p) => p.id);
      b.tap(${JSON.stringify(id)});
      return { ok: true, busy: b.busy, phase: b.phase, ids };
    })()`);
    if (info && info.ok && info.busy) { console.log("tap", id, "ok on try", i, JSON.stringify(info)); return info; }
    await sleep(120);
  }
  throw new Error("tap " + id + " did not start a settle: " + JSON.stringify(info));
}

async function runMotionChecks() {
  const reports = [];
  const first = analyseLevel(readLevel(1)).path[0];
  await go(BASE + "?level=1", 390, 844); await sleep(200);
  reports.push((await recordMotion("iphone-idle", 1000)).stats);
  if (MOTION_DIR) { await go(BASE + "?level=1", 390, 844); await sleep(200); await recordShots("iphone-idle", 8, 160); }
  await go(BASE + "?level=1", 390, 844); await sleep(120);
  await tapAndConfirm(first);
  await waitForBoarders();
  reports.push((await recordMotion("iphone-board", 4500)).stats);
  if (MOTION_DIR) {
    await go(BASE + "?level=1", 390, 844); await sleep(120);
    await tapAndConfirm(first);
    await waitForBoarders();
    await recordShots("iphone-board", 16, 140);
  }
  await go(BASE + "?level=1", 820, 1180); await sleep(200);
  reports.push((await recordMotion("ipad-idle", 1000)).stats);
  if (MOTION_DIR) { await go(BASE + "?level=1", 820, 1180); await sleep(200); await recordShots("ipad-idle", 8, 160); }
  await go(BASE + "?level=1", 820, 1180); await sleep(120);
  await tapAndConfirm(first);
  await waitForBoarders();
  reports.push((await recordMotion("ipad-board", 4500)).stats);
  if (MOTION_DIR) {
    await go(BASE + "?level=1", 820, 1180); await sleep(120);
    await tapAndConfirm(first);
    await waitForBoarders();
    await recordShots("ipad-board", 16, 140);
  }
  const path8 = analyseLevel(readLevel(8)).shortestPath;
  await go(BASE + "?level=8", 390, 844); await sleep(150);
  await tapAndConfirm(path8[0]);
  await waitForBoarders();
  reports.push((await recordMotion("iphone-l8-merge", 4500)).stats);
  if (MOTION_DIR) {
    await go(BASE + "?level=8", 390, 844); await sleep(150);
    await tapAndConfirm(path8[0]);
    await waitForBoarders();
    await recordShots("iphone-l8-merge", 16, 140);
  }
  for (const r of reports) {
    const flyers = r.maxFlyers || r.boardersSeen;
    if (/board|merge/.test(r.label) && flyers < 1 && r.boardersSeen < 1) r.ok = false;
  }
  const failed = reports.filter((r) => !r.ok);
  if (failed.length) {
    throw new Error("motion check failed: " + failed.map((r) => r.label + " jumps=" + r.jumpCount + " births=" + r.badBirths.length + " deaths=" + r.badDeaths.length + " moving=" + r.moving + " boarders=" + r.boardersSeen).join("; "));
  }
  return reports;
}

/** Three free buses tapped in a row before anyone boards; people then board at least two of them. */
function pickThreeBuses() {
  for (const id of [1, 2, 3, 5, 8, 12, 20, 30, 50]) {
    const level = readLevel(id);
    if ((level.bays ?? 5) < 3) continue;
    const first = createSession(level);
    for (const a of legalMoves(first.state)) {
      for (const b of legalMoves(first.state)) {
        for (const c3 of legalMoves(first.state)) {
          if (new Set([a.id, b.id, c3.id]).size < 3) continue;
          const s = createSession(level);
          let world = null, events = [], ok = true;
          for (const bus of [a, b, c3]) {
            const r = sessionTapAt(s, bus.id, world);
            if (!r.moved || r.lost) { ok = false; break; }
            world = r.base; events = r.events; // nothing shown yet: the next tap settles with this one
          }
          if (!ok) continue;
          const boards = events.filter((e) => e.type === "board");
          const bays = new Set(boards.map((e) => e.bay));
          if (bays.size >= 2 && boards.length >= 6 && new Set([a.colour, b.colour, c3.colour]).size >= 2) {
            return { level: id, taps: [a.id, b.id, c3.id], boards: boards.length, bays: [...bays] };
          }
        }
      }
    }
  }
  throw new Error("no level offers three taps that board at least two bays");
}

/** Taps 3 buses in quick succession and checks they arrive and board at the same time. */
async function runMultiBusCheck(tag = "multi-bus", w = 390, h = 844, dsf = 3, shots = false) {
  const pick = pickThreeBuses();
  await go(BASE + "?level=" + pick.level, w, h, dsf); await sleep(400);
  const open = await evaluate("window.__busBuddies.bayState().open");
  // Start sampling inside the game loop, then tap three buses ~120 ms apart without waiting.
  await evaluate("window.__multiCap = window.__busBuddies.capture(24000); true");
  await sleep(150);
  await evaluate(`new Promise((res) => { const ids = ${JSON.stringify(pick.taps)}; let i = 0; const tick = () => { window.__busBuddies.tap(ids[i++]); if (i < ids.length) setTimeout(tick, 120); else res(true); }; tick(); })`);
  if (shots && MOTION_DIR) {
    for (let i = 0; i < 28; i++) { await shotTo(MOTION_DIR, `${tag}-${String(i + 1).padStart(2, "0")}.png`); await sleep(110); }
  }
  const samples = (await evaluate("window.__multiCap")) || [];
  const stats = motionStats(samples.filter((s) => s.people), await evaluate("window.__busBuddies.door"), tag);
  await idle();
  const finalState = await evaluate("window.__busBuddies.state");
  const finalBays = await evaluate("window.__busBuddies.bayState()");
  let maxDriving = 0, maxOcc = 0, maxFilling = 0, maxBoardBays = 0, firstAllThree = null, sawIds = new Set(), maxEvents = 0;
  for (const s of samples) {
    const b = s.bay; if (!b) continue;
    maxDriving = Math.max(maxDriving, b.driving.length);
    const occ = b.occupied.filter(Boolean).length + b.driving.length;
    maxOcc = Math.max(maxOcc, occ);
    maxFilling = Math.max(maxFilling, b.filling.length);
    maxBoardBays = Math.max(maxBoardBays, b.boarding.length);
    maxEvents = Math.max(maxEvents, b.events);
    for (const id of b.ids) if (id) sawIds.add(id);
    if (firstAllThree == null && occ >= 3) firstAllThree = Math.round(s.t - samples[0].t);
  }
  const report = {
    tag, level: pick.level, openBays: open, taps: pick.taps, engineBoardBays: pick.bays, samples: samples.length,
    maxDrivingAtOnce: maxDriving, maxBusesInBaysOrDriving: maxOcc, maxBaysFilling: maxFilling, maxBaysWithBoardersAtOnce: maxBoardBays,
    allThreeSeenAtOnceAtMs: firstAllThree, tappedBusesSeenInBays: pick.taps.filter((x) => sawIds.has(x)),
    ringAngularCV: stats.ang, jumps: stats.jumpCount, maxJump: stats.maxJump, badBirths: stats.badBirths.length, badDeaths: stats.badDeaths.length,
    queuedEventsPeak: maxEvents,
    finalDisplayBays: finalBays.occupied, engineBays: finalState.bays.map((x) => !!x),
  };
  console.log("multi-bus " + tag + ":", JSON.stringify(report));
  if (MOTION_DIR) writeFileSync(join(MOTION_DIR, tag + "-stats.json"), JSON.stringify(report, null, 2));
  const problems = [];
  if (open < 3) problems.push("level has fewer than 3 bays");
  if (maxDriving < 2) problems.push("buses did not drive in together (max driving at once " + maxDriving + ")");
  if (maxOcc < 3) problems.push("three buses were never in the bays at the same time (max " + maxOcc + ")");
  if (report.tappedBusesSeenInBays.length < 3) problems.push("not every tapped bus reached a bay: " + report.tappedBusesSeenInBays.join(","));
  if (maxFilling < 2) problems.push("only one bus filled at a time (max bays filling " + maxFilling + ")");
  if (stats.jumpCount || stats.badBirths.length || stats.badDeaths.length) problems.push("people jumped, appeared or vanished during the multi-bus run");
  if (JSON.stringify(report.finalDisplayBays) !== JSON.stringify(report.engineBays)) problems.push("the screen and the game state disagree about the bays once everything settled");
  if (problems.length) throw new Error("multi-bus check failed: " + problems.join("; "));
  return report;
}

async function runSmoothnessMeasures() {
  const reports = [];
  const jobs = [
    { tag: "iphone-dsf3-cpu1", w: 390, h: 844, dsf: 3, cpu: 1 },
    { tag: "iphone-dsf3-cpu6", w: 390, h: 844, dsf: 3, cpu: 6 },
    { tag: "ipad-dsf2-cpu1", w: 820, h: 1180, dsf: 2, cpu: 1 },
    { tag: "ipad-dsf2-cpu4", w: 820, h: 1180, dsf: 2, cpu: 4 },
  ];
  for (const j of jobs) {
    await c.send("Emulation.setCPUThrottlingRate", { rate: j.cpu });
    await go(BASE + "?level=1", j.w, j.h, j.dsf);
    await sleep(200);
    const bus = await evaluate("window.__busBuddies.busSize");
    const rec = await recordMotion(j.tag, 1500);
    rec.stats.cpu = j.cpu;
    rec.stats.dsf = j.dsf;
    rec.stats.bus = bus;
    reports.push(rec.stats);
  }
  await c.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const bad = reports.filter((r) => !r.ang || r.ang.cv > 0.12);
  if (bad.length) throw new Error("ring angular speed was not steady: " + bad.map((r) => r.label + " cv=" + r.ang?.cv + " meanW=" + r.ang?.meanDegS).join("; "));
  const skinny = reports.filter((r) => r.bus && r.bus.parkWid < 38);
  if (skinny.length) throw new Error("parked buses smaller than 38px: " + skinny.map((r) => r.label + " " + r.bus.parkWid).join("; "));
  return reports;
}

if (process.env.MULTI_ONLY) {
  phase = "multi-bus";
  await runMultiBusCheck("multi-bus-iphone", 390, 844, 3, true);
  await runMultiBusCheck("multi-bus-ipad", 820, 1180, 2, false);
  c.close(); chrome.kill();
  process.exit(0);
}

if (process.env.MEASURE_ONLY) {
  phase = "smoothness-measure";
  const reports = await runSmoothnessMeasures();
  console.log("smoothness measures:", reports.map((r) => r.label + " cv=" + (r.ang && r.ang.cv) + " meanW=" + (r.ang && r.ang.meanDegS) + " p95=" + (r.frameMs && r.frameMs.p95) + " over50=" + (r.frameMs && r.frameMs.over50) + " busWid=" + (r.bus && Math.round(r.bus.parkWid * 10) / 10)).join("; "));
  c.close(); chrome.kill();
  process.exit(0);
}

if (process.env.MOTION_ONLY) {
  phase = "motion-check";
  const motionReports = await runMotionChecks();
  console.log("motion checks passed:", motionReports.map((r) => r.label + " maxJump=" + r.maxJump + " avgStep33=" + r.avgRingStep33 + " frameP95=" + (r.frameMs && r.frameMs.p95)).join("; "));
  c.close(); chrome.kill();
  process.exit(0);
}

// 1. iPhone title
await go(BASE, 390, 844); await fresh(); await go(BASE, 390, 844);
await shot("01-iphone-title.png");
// 2. iPhone level 1: someone stands at the bottom door (the ring may already be turning)
await go(BASE + "?level=1", 390, 844); await sleep(800);
await shot("02-iphone-level1.png");
{
  const door = await evaluate("window.__busBuddies.door");
  const ring = await evaluate("window.__busBuddies.ringPeople()");
  const nearest = ring.reduce((b, p) => {
    const d = Math.hypot(p.x - door.x, p.y - door.y);
    return !b || d < b.d ? { p, d } : b;
  }, null);
  const atDoor = nearest ? nearest.d : Infinity;
  console.log("person at door: dist=" + Math.round(atDoor) + "px people=" + ring.length + " colour=" + (nearest && nearest.p.colour) + " phase=" + (await evaluate("window.__busBuddies.phase")));
  if (!(atDoor < 80)) throw new Error("no person is at the bottom of the ring (" + atDoor + " px from the door)");
  const first = analyseLevel(readLevel(1)).path[0];
  await evaluate(`window.__busBuddies.tap('${first}'); true`);
  let boarded = [];
  for (let i = 0; i < 120; i++) {
    boarded = (await evaluate("window.__busBuddies.boarders()")) || [];
    if (boarded.length) break;
    await sleep(80);
  }
  await shot("12-board-frame-0.png");
  await sleep(280);
  await shot("12-board-frame-1.png");
  await sleep(280);
  await shot("12-board-frame-2.png");
  const fromDoor = boarded.map((b) => Math.hypot(b.x0 - door.x, b.y0 - door.y));
  const nearestStart = fromDoor.length ? Math.min(...fromDoor) : Infinity;
  console.log("boarders leave from the bottom: n=" + boarded.length + " nearest start=" + Math.round(nearestStart) + "px colours=" + boarded.map((b) => b.colour).join(","));
  if (!(nearestStart < 80)) throw new Error("boarders did not leave from the bottom of the ring (start " + nearestStart + " px from the door)");
  await idle();
}
// 3. iPhone mid-level (compare with mockups/v2/01-gameplay.png): buses in bays with countdowns,
// mystery buses, the front person glowing and a blocked bus bumping.
{
  const l8 = analyseLevel(readLevel(8)).shortestPath;
  await go(BASE + "?level=8", 390, 844); await sleep(800);
  await tapAll(l8.slice(0, 3));
  await sleep(300);
  const st = await evaluate("window.__busBuddies.state");
  const { tapProblem, isUnblocked: free } = await import("../js/game.js");
  const blocked = st.parked.find((b) => !free(b, st.parked) && !b.mystery);
  if (blocked) { console.log("bump tap on", blocked.id, "->", tapProblem(st, blocked.id)); await evaluate(`window.__busBuddies.tap('${blocked.id}'); true`); }
  await shot("03-iphone-level8-midgame.png");
  await idle();
  console.log("level 8 bays:", JSON.stringify((await evaluate("window.__busBuddies.state")).bays.map((b) => b && `${b.id}:${b.capacity - b.filled} left`)), "| bumped:", blocked?.id);
}
// 4. iPad portrait level 8 and 5. iPad landscape level 1
await go(BASE + "?level=8", 820, 1180); await sleep(1200);
await shot("04-ipad-portrait-level8.png");
await go(BASE + "?level=1", 1180, 820); await sleep(1200);
await shot("05-ipad-landscape-level1.png");
// 6. last level on iPhone (the biggest jam in the 100-level campaign)
await go(BASE + "?level=100", 390, 844); await sleep(1200);
await shot("06-iphone-level100.png");
// 7. v11: a bus that would strand the level wobbles and stays put; the stuck
// screen (from an older save) offers Undo first; out of room offers Undo too.
{
  const level = readLevel(49);
  const ref = pathToRefusal(level);
  if (!ref) throw new Error("no refusal case on level 49");
  await go(BASE + "?level=49", 390, 844); await sleep(600);
  await tapAll(ref.path);
  const before = await evaluate("JSON.stringify(window.__busBuddies.state)");
  if (MOTION_DIR) await evaluate("window.__refCap = window.__busBuddies.capture(1400); true");
  await evaluate(`window.__busBuddies.tap('${ref.nope}'); true`);
  if (MOTION_DIR) for (let i = 0; i < 12; i++) { await shotTo(MOTION_DIR, `refused-${String(i + 1).padStart(2, "0")}.png`); await sleep(60); }
  await sleep(300);
  const after = await evaluate("JSON.stringify(window.__busBuddies.state)");
  const hint = await evaluate("document.getElementById('hint').textContent");
  const stillParked = await evaluate(`window.__busBuddies.state.parked.some(b => b.id === '${ref.nope}')`);
  console.log("level 49 refusal", ref.path.join(","), "then", ref.nope, "-> unchanged:", before === after, "stillParked:", stillParked, "hint:", hint, "stuck banner:", await vis("stuck"));
  if (before !== after || !stillParked || !/nobody could get on/.test(hint)) throw new Error("refused tap did not leave the game unchanged with a gentle hint");
  await shot("07-iphone-level49-refused-tap.png");

  const save = stuckSave(level, ref.path, ref.nope);
  await loadSave(save, 390, 844, 2);
  const stuckShown = await vis("stuck");
  const buttons = await evaluate("[...document.querySelectorAll('#stuck button')].map(b => b.textContent).join('/')");
  console.log("stuck screen from save:", stuckShown, "buttons=" + buttons);
  if (!stuckShown || !/^Undo last bus\/Start again\/Levels/.test(buttons)) throw new Error("stuck screen should show Undo first, then Start again and Levels");
  await shot("07b-iphone-level49-stuck-undo.png");
  // out of room from there: tap one more bus
  const st = await evaluate("window.__busBuddies.state");
  const extra = st.parked.find((b) => isUnblocked(b, st.parked));
  await evaluate(`window.__busBuddies.tap('${extra.id}'); true`); await sleep(1300);
  const card = await evaluate("document.getElementById('card-title').textContent + ' | visible=' + !document.getElementById('overlay').hidden + ' | buttons=' + [...document.querySelectorAll('#card-actions button')].map(b => b.textContent).join('/')");
  console.log("out of room card:", card);
  if (!/Out of room! \| visible=true \| buttons=Undo\/Start again\/Levels/.test(card)) throw new Error("out-of-room card should offer Undo, Start again and Levels");
  await shot("08-iphone-level49-out-of-room.png");
  await evaluate("[...document.querySelectorAll('#card-actions button')].find(b => b.textContent === 'Undo').click(); true"); await sleep(400);
  console.log("after card Undo: lost=", await evaluate("!!window.__busBuddies.state.lost"), "card hidden=", await evaluate("document.getElementById('overlay').hidden"), "stuck banner=", await vis("stuck"));
  // Undo the last bus from the stuck screen
  if (MOTION_DIR) for (let i = 0; i < 4; i++) { await shotTo(MOTION_DIR, `undo-${String(i + 1).padStart(2, "0")}.png`); await sleep(120); }
  await evaluate("document.getElementById('stuck-undo').click(); true");
  if (MOTION_DIR) for (let i = 4; i < 16; i++) { await shotTo(MOTION_DIR, `undo-${String(i + 1).padStart(2, "0")}.png`); await sleep(120); }
  await sleep(300);
  const s2 = await evaluate("window.__busBuddies.state");
  const legal2 = legalMoves(s2);
  console.log("after stuck Undo: stuck banner=", await vis("stuck"), "stuck=", isStuck(s2), "legal moves=", legal2.map((b) => b.id).join(","), "refused bus parked again:", s2.parked.some((b) => b.id === ref.nope));
  if (isStuck(s2) || !legal2.length || (await vis("stuck"))) throw new Error("Undo from the stuck screen did not give back a playable level");
  await evaluate(`window.__busBuddies.tap('${legal2[0].id}'); true`); await sleep(500);
  const moved = await evaluate(`!window.__busBuddies.state.parked.some(b => b.id === '${legal2[0].id}')`);
  console.log("tap after Undo moved a bus:", moved);
  if (!moved) throw new Error("could not play on after Undo");
  // iPad shots of the out-of-room card
  await loadSave(save, 820, 1180, 2);
  await evaluate(`window.__busBuddies.tap('${extra.id}'); true`); await sleep(1300);
  await shot("08b-ipad-level49-out-of-room.png");
  await loadSave(save, 1180, 820, 2);
  await evaluate(`window.__busBuddies.tap('${extra.id}'); true`); await sleep(1300);
  await shot("08c-ipad-landscape-level49-out-of-room.png");
  await go(BASE, 390, 844); await fresh();
}
// small screen fit (late jam on an iPhone SE)
await go(BASE + "?level=100", 375, 667); await sleep(1000);
await shot("09-iphone-se-level100.png");
// play level 1 to the win
await go(BASE + "?level=1", 390, 844); await sleep(600);
await tapAll(analyseLevel(readLevel(1)).shortestPath);
await sleep(2000);
const winCard = await evaluate("document.getElementById('card-title').textContent + ' | visible=' + !document.getElementById('overlay').hidden");
console.log("level 1 win card:", winCard);
await shot("10-iphone-level1-win.png");

// Play a mid-campaign level through the UI along the solver's path, with a reload half way (resume check).
const path12 = analyseLevel(readLevel(12)).path;
await go(BASE + "?level=12", 390, 844); await sleep(600);
for (const [i, id] of path12.entries()) {
  if (i === 5) {
    await go(BASE, 390, 844); await sleep(400);
    const stored = await evaluate("JSON.parse(localStorage.getItem('mollysBusBuddies.v4')||'{}').inProgress && JSON.parse(localStorage.getItem('mollysBusBuddies.v4')).inProgress.levelId");
    await evaluate("document.getElementById('btn-play').click(); true");
    await sleep(1500);
    const hud = await evaluate("document.getElementById('hud-level').textContent");
    console.log("resume after reload: stored=" + stored + " hud=" + hud);
    if (!/^Level 12\b/.test(hud)) throw new Error("Play did not resume level 12 (hud=" + hud + ", stored=" + stored + ")");
  }
  await evaluate(`window.__busBuddies.tap('${id}'); true`); await idle();
}
let l12card = "";
for (let i = 0; i < 25; i++) {
  await sleep(200);
  l12card = await evaluate("document.getElementById('card-title').textContent + ' | won=' + !!(window.__busBuddies && window.__busBuddies.state && window.__busBuddies.state.queue && window.__busBuddies.state.queue.length===0 && window.__busBuddies.state.loop && window.__busBuddies.state.loop.length===0) + ' | parked=' + (window.__busBuddies && window.__busBuddies.state && window.__busBuddies.state.parked && window.__busBuddies.state.parked.length) + ' | done=' + JSON.parse(localStorage.getItem('mollysBusBuddies.v4')).completedLevels.join(',')");
  if (/Well done/.test(l12card)) break;
}
console.log("level 12 via UI (reload mid-way):", l12card);
if (!/Well done/.test(l12card)) throw new Error("level 12 did not finish after resume: " + l12card);

// Level picker should show 100 tappable buttons and scroll.
await go(BASE, 390, 844); await fresh(); await go(BASE, 390, 844);
await evaluate("document.getElementById('btn-levels').click(); true"); await sleep(400);
const picker = await evaluate("({ n: document.querySelectorAll('#level-grid .level-btn').length, text: document.getElementById('level-progress')?.textContent, decades: [...document.querySelectorAll('.level-decade')].map(e => e.textContent).slice(0,3) })");
console.log("level picker:", JSON.stringify(picker));
if (picker.n !== 100) throw new Error("level picker should list 100 levels, got " + picker.n);
await shot("13-iphone-level-picker.png");

// Motion smoothness: 30+ frames at ~33 ms on iPhone and iPad (idle spin, boarding, feeder merge).
phase = "motion-check";
const motionReports = await runMotionChecks();
console.log("motion checks passed:", motionReports.map((r) => r.label + " maxJump=" + r.maxJump + " avgStep33=" + r.avgRingStep33 + " cv=" + (r.ang && r.ang.cv) + " boarders=" + r.boardersSeen + " frameP95=" + (r.frameMs && r.frameMs.p95)).join("; "));

phase = "smoothness-measure";
const smoothReports = await runSmoothnessMeasures();
console.log("smoothness measures:", smoothReports.map((r) => r.label + " cv=" + (r.ang && r.ang.cv) + " meanW=" + (r.ang && r.ang.meanDegS) + " p95=" + (r.frameMs && r.frameMs.p95) + " over50=" + (r.frameMs && r.frameMs.over50) + " busWid=" + (r.bus && Math.round(r.bus.parkWid * 10) / 10)).join("; "));

// Several buses at once: tap 3 in quick succession (iPhone dsf 3, iPad dsf 2, and a slow phone).
phase = "multi-bus";
const multiReports = [];
multiReports.push(await runMultiBusCheck("multi-bus-iphone", 390, 844, 3, !!MOTION_DIR));
multiReports.push(await runMultiBusCheck("multi-bus-ipad", 820, 1180, 2, false));
await c.send("Emulation.setCPUThrottlingRate", { rate: 4 });
multiReports.push(await runMultiBusCheck("multi-bus-iphone-cpu4", 390, 844, 3, false));
await c.send("Emulation.setCPUThrottlingRate", { rate: 1 });
console.log("multi-bus checks passed:", multiReports.map((r) => r.tag + " driving<=" + r.maxDrivingAtOnce + " bays=" + r.maxBusesInBaysOrDriving + " filling=" + r.maxBaysFilling).join("; "));

// Offline check: SW should be controlling by now.
const swState = await evaluate("navigator.serviceWorker.ready.then(r => r.active && r.active.state)");
const swVersion = await evaluate("fetch('sw.js', { cache: 'no-store' }).then(r => r.text()).then(t => (t.match(/const VERSION = \"([^\"]+)\"/) || [])[1])");
console.log("served sw VERSION:", swVersion);
await go(BASE, 390, 844);
const controlled = await evaluate("!!navigator.serviceWorker.controller");
const cached = await evaluate("caches.keys().then(k => Promise.all(k.map(n => caches.open(n).then(c => c.keys()).then(r => n + ':' + r.length))))");
console.log("service worker:", swState, "controlling:", controlled, "caches:", JSON.stringify(cached));
await c.send("Network.enable");
await c.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
const offlineResults = [];
for (const lv of [1, 50, 100]) {
  await go(BASE + `?level=${lv}`, 390, 844);
  const ok = await evaluate(`(async () => { const s = window.__busBuddies.state; return !!s && s.parked.length > 0 && document.getElementById('hud-level').textContent; })()`);
  offlineResults.push(`level ${lv}: ${ok}`);
}
const audioOk = await evaluate("fetch('audio/win.wav').then(r => r.ok && r.headers.get('content-length') !== '0').catch(e => 'fail ' + e)");
await go(BASE + "?level=2", 390, 844); await sleep(800);
await shot("11-offline-level2.png");
console.log("offline:", offlineResults.join("; "), "| audio from cache:", audioOk);
if (errors.length) console.log("console errors:", errors.filter((e) => !/ERR_INTERNET_DISCONNECTED/.test(e)));
c.close(); chrome.kill();
