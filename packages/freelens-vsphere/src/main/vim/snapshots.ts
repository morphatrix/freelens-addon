import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";

import type { SnapshotInfo, VsSnapshot } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

/** Bounds against an aberrant answer. */
export const MAX_SNAPSHOT_DEPTH = 32;
export const MAX_SNAPSHOT_NODES = 500;

const SNAP_REF = /^snapshot-[0-9]+$/;

/**
 * Snapshot tree of a VirtualMachineSnapshotInfo node (the `val` of the VM property `snapshot`).
 * Nodes without a valid snapshot MoRef are skipped; depth and node count are bounded.
 */
export function parseSnapshotInfo(node: XmlNode | undefined): { current?: string; roots: VsSnapshot[] } {
  if (!node) return { roots: [] };
  let count = 0;
  const walk = (nodes: XmlNode[], depth: number): VsSnapshot[] => {
    const out: VsSnapshot[] = [];
    if (depth > MAX_SNAPSHOT_DEPTH) return out;
    for (const n of nodes) {
      if (count >= MAX_SNAPSHOT_NODES) break;
      const id = text(n, "snapshot")?.trim();
      if (!id || !SNAP_REF.test(id)) continue;
      count++;
      const state = text(n, "state")?.trim() ?? "";
      out.push({
        id,
        name: text(n, "name") ?? "",
        description: text(n, "description") ?? "",
        createTime: text(n, "createTime")?.trim() ?? "",
        state,
        quiesced: text(n, "quiesced")?.trim() === "true",
        memory: state === "poweredOn",
        children: walk(children(n, "childSnapshotList"), depth + 1),
      });
    }
    return out;
  };
  const roots = walk(children(node, "rootSnapshotList"), 1);
  const cur = text(node, "currentSnapshot")?.trim();
  return cur && SNAP_REF.test(cur) ? { current: cur, roots } : { roots };
}

/** Every snapshot MoRef of a tree. */
export function snapshotIds(roots: VsSnapshot[]): Set<string> {
  const ids = new Set<string>();
  const stack = [...roots];
  for (let n = stack.pop(); n; n = stack.pop()) {
    ids.add(n.id);
    stack.push(...n.children);
  }
  return ids;
}

/** Reads the snapshot tree and the consolidation flag of a VM, on demand. */
export async function fetchSnapshots(s: VimCaller, vmId: string): Promise<SnapshotInfo> {
  const specSet =
    `<specSet>${propSet("VirtualMachine", ["snapshot", "runtime.consolidationNeeded"])}` +
    `<objectSet><obj type="VirtualMachine">${xmlEscape(vmId)}</obj><skip>false</skip></objectSet></specSet>`;
  const objects = await retrieveAll(s, specSet);
  let snap: XmlNode | undefined;
  let consolidationNeeded = false;
  for (const o of objects) {
    for (const ps of children(o, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name === "snapshot") snap = val;
      else if (name === "runtime.consolidationNeeded") consolidationNeeded = val?.text.trim() === "true";
    }
  }
  return { ...parseSnapshotInfo(snap), consolidationNeeded };
}
