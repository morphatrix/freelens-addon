import { moRefType } from "../common/inventory";
import { IPC } from "../common/types";
import { isMoRef } from "../common/validate";
import {
  addPortgroupBody,
  checkPortgroupName,
  checkVlan,
  networkSystemOf,
  readDvsInfo,
  readHostNetwork,
  removePortgroupBody,
  updatePortgroupBody,
} from "./vim/network";

import type { DvsInfo, HostNetwork } from "../common/types";
import type { VimCaller } from "./vim/inventory";

export interface NetworkDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
  /** Wakes the watcher after a mutation. */
  refresh: () => void;
}

const hostRefOf = (id: unknown): string => {
  if (!isMoRef(id) || moRefType(id) !== "HostSystem") throw new Error("identifiant d hote invalide");
  return id;
};

const usersOf = (g: { usedBy: string[] }): string => g.usedBy.join(", ");

/** Standard port groups of an ESXi host; the host, its network system and the current groups are read from vCenter before each change. */
export function registerNetworkHandlers(deps: NetworkDeps): void {
  const { on, knownHost, sessions, refresh } = deps;

  on(IPC.hostNetwork, async (hostId: string, hostRef: string): Promise<HostNetwork> => {
    knownHost(hostId);
    const ref = hostRefOf(hostRef);
    return (await readHostNetwork(await sessions.get(hostId), ref)).net;
  });

  on(IPC.portgroupAdd, async (hostId: string, hostRef: string, name: string, vswitch: string, vlanId: number) => {
    knownHost(hostId);
    const ref = hostRefOf(hostRef);
    const pg = checkPortgroupName(name);
    const vlan = checkVlan(vlanId);
    const s = await sessions.get(hostId);
    const { net } = await readHostNetwork(s, ref);
    if (net.portgroups.some((g) => g.name === pg)) throw new Error("un groupe de ports porte deja ce nom");
    if (typeof vswitch !== "string" || !net.vswitches.some((v) => v.name === vswitch)) {
      throw new Error("commutateur virtuel inconnu");
    }
    await s.call(addPortgroupBody(await networkSystemOf(s, ref), pg, vswitch, vlan));
    refresh();
  });

  on(
    IPC.portgroupUpdate,
    async (hostId: string, hostRef: string, pgName: string, name: string, vlanId: number, confirmVmk?: unknown) => {
      knownHost(hostId);
      const ref = hostRefOf(hostRef);
      const pg = checkPortgroupName(pgName);
      const next = checkPortgroupName(name);
      const vlan = checkVlan(vlanId);
      const s = await sessions.get(hostId);
      const { net, policies } = await readHostNetwork(s, ref);
      const cur = net.portgroups.find((g) => g.name === pg);
      if (!cur) throw new Error("groupe de ports introuvable");
      if (next !== pg) {
        if (net.portgroups.some((g) => g.name === next)) throw new Error("un groupe de ports porte deja ce nom");
        if (cur.usedBy.length > 0) {
          throw new Error(`renommage refuse, groupe utilise par : ${usersOf(cur)}`);
        }
      }
      const vmks = cur.usedBy.filter((u) => !u.startsWith("VM "));
      if (vlan !== cur.vlanId && vmks.length > 0 && confirmVmk !== true) {
        throw new Error(
          `changement de VLAN refuse, carte VMkernel sur ce groupe : ${vmks.join(", ")}, confirmation requise`,
        );
      }
      await s.call(updatePortgroupBody(await networkSystemOf(s, ref), pg, next, cur.vswitch, vlan, policies.get(pg)));
      refresh();
    },
  );

  on(IPC.portgroupRemove, async (hostId: string, hostRef: string, pgName: string) => {
    knownHost(hostId);
    const ref = hostRefOf(hostRef);
    const pg = checkPortgroupName(pgName);
    const s = await sessions.get(hostId);
    const { net } = await readHostNetwork(s, ref);
    const cur = net.portgroups.find((g) => g.name === pg);
    if (!cur) throw new Error("groupe de ports introuvable");
    if (cur.usedBy.length > 0) throw new Error(`suppression refusee, groupe utilise par : ${usersOf(cur)}`);
    await s.call(removePortgroupBody(await networkSystemOf(s, ref), pg));
    refresh();
  });

  on(IPC.dvsInfo, async (hostId: string, ref: string): Promise<DvsInfo> => {
    knownHost(hostId);
    const t = isMoRef(ref) ? moRefType(ref) : undefined;
    if (t !== "Network" && t !== "DistributedVirtualPortgroup") throw new Error("identifiant de reseau invalide");
    return readDvsInfo(await sessions.get(hostId), ref as string);
  });
}
