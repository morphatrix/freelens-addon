import type { Snapshot } from "./types";

/** Turns the raw snapshot list of PVE into snapshots: drops the current entry, flags its parent, sorts by time. */
export function parseSnapshots(raw: unknown): Snapshot[] {
  if (!Array.isArray(raw)) return [];
  let currentParent: string | undefined;
  const out: Snapshot[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (typeof r.name !== "string" || r.name === "") continue;
    if (r.name === "current") {
      if (typeof r.parent === "string" && r.parent !== "") currentParent = r.parent;
      continue;
    }
    const s: Snapshot = {
      name: r.name,
      description: typeof r.description === "string" ? r.description : "",
      vmstate: r.vmstate === 1 || r.vmstate === true,
      current: false,
    };
    if (typeof r.snaptime === "number" && Number.isFinite(r.snaptime)) s.snaptime = r.snaptime;
    if (typeof r.parent === "string" && r.parent !== "") s.parent = r.parent;
    out.push(s);
  }
  for (const s of out) s.current = s.name === currentParent;
  return out.sort((a, b) => (a.snaptime ?? 0) - (b.snaptime ?? 0));
}
