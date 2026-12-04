import { readFileSync } from "node:fs";
export const ROOT = new URL("../", import.meta.url);
export const readText = (p) => readFileSync(new URL(p, ROOT), "utf8");

let campaign = null;
export function loadCampaign() {
  if (!campaign) {
    const data = JSON.parse(readText("levels/campaign.json"));
    campaign = Array.isArray(data) ? data : data.levels;
  }
  return campaign;
}
export const loadLevel = (id) => {
  const l = loadCampaign().find((x) => x.id === id);
  if (!l) throw new Error("level " + id + " missing");
  return l;
};
export const allLevels = () => loadCampaign().slice();
export function placeBus(state, bus, bayIndex, filled = 0) {
  state.parked = state.parked.filter((b) => b.id !== bus.id);
  state.tick += 1;
  state.bays[bayIndex] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled, arrivedAt: state.tick };
}

/** Put a bus in the first free bay and settle, bypassing the v11 dead-end refusal
 *  (to build a stuck state, as an older save could hold). */
export async function forceSend(session, id) {
  const { settle } = await import("../js/game.js");
  const s = session.state;
  const bus = s.parked.find((b) => b.id === id);
  s.parked = s.parked.filter((b) => b.id !== id);
  s.tick += 1;
  const bay = s.bays.findIndex((b) => b === null);
  s.bays[bay] = { id: bus.id, colour: bus.colour, capacity: bus.capacity, filled: 0, arrivedAt: s.tick };
  settle(s);
}
