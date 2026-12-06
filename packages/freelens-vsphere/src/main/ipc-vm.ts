import { moRefType } from "../common/inventory";
import { IPC } from "../common/types";
import { isMoRef } from "../common/validate";
import { xmlEscape } from "../common/xml";
import { fetchProps } from "./vim/props";
import { buildReconfigSpec, parseVmChange, readVmHardware, readVmState, resolveNetwork } from "./vim/vm-spec";

import type { VmChange, VmHardware } from "../common/types";
import type { XmlNode } from "../common/xml";
import type { VimCaller } from "./vim/inventory";

export interface VmDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
  /** Wakes the watcher after a mutation. */
  refresh: () => void;
  taskRefOf: (resp: XmlNode) => string;
}

const MAX_VM_NAME_LENGTH = 80;
const MAX_NOTES_LENGTH = 4096;
const NAME_REJECT = /[\u0000-\u001f\u007f-\u009f]/;
const NOTES_REJECT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** VM MoRef, checked by id prefix and type. */
const vmRefOf = (id: unknown): string => {
  if (!isMoRef(id) || moRefType(id) !== "VirtualMachine") throw new Error("identifiant de VM invalide");
  return id;
};
const vmNameOf = (v: unknown): string => {
  if (
    typeof v !== "string" ||
    v.length < 1 ||
    v.length > MAX_VM_NAME_LENGTH ||
    NAME_REJECT.test(v) ||
    v.trim() === ""
  ) {
    throw new Error("nom de VM invalide, 1 a 80 caracteres");
  }
  return v;
};
const notesOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length > MAX_NOTES_LENGTH || NOTES_REJECT.test(v)) {
    throw new Error("notes invalides, 4096 caracteres maximum");
  }
  return v;
};

const vmThis = (vmId: string): string => `<_this type="VirtualMachine">${xmlEscape(vmId)}</_this>`;

/** ReconfigVM_Task with an already serialised VirtualMachineConfigSpec body; later tasks (hardware) reuse it. */
const reconfigBody = (vmId: string, spec: string): string =>
  `<ReconfigVM_Task>${vmThis(vmId)}<spec>${spec}</spec></ReconfigVM_Task>`;

/**
 * Host and resource pool where a template comes back as a VM: the host the template sits on and the root pool of its
 * cluster or standalone compute resource, both read in vCenter, never given by the renderer.
 */
async function placementOf(s: VimCaller, vmId: string): Promise<{ host: string; pool: string }> {
  const vm = await fetchProps(s, "VirtualMachine", vmId, ["config.template", "runtime.host"]);
  if (vm.get("config.template") !== "true") throw new Error("la VM n est pas un modele");
  const host = vm.get("runtime.host");
  if (!isMoRef(host) || moRefType(host) !== "HostSystem") throw new Error("hote du modele introuvable");
  const cr = (await fetchProps(s, "HostSystem", host, ["parent"])).get("parent");
  const crType = isMoRef(cr) ? moRefType(cr) : undefined;
  if (!cr || (crType !== "ClusterComputeResource" && crType !== "ComputeResource")) {
    throw new Error("cluster de l hote introuvable");
  }
  const pool = (await fetchProps(s, crType, cr, ["resourcePool"])).get("resourcePool");
  if (!isMoRef(pool) || moRefType(pool) !== "ResourcePool") throw new Error("pool de ressources introuvable");
  return { host, pool };
}

/** Lifecycle of a VM: delete, rename, notes, conversion to and from a template. */
export function registerVmHandlers(deps: VmDeps): void {
  const { on, knownHost, sessions, refresh, taskRefOf } = deps;

  on(IPC.vmDelete, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    const resp = await s.call(`<Destroy_Task>${vmThis(vmId)}</Destroy_Task>`);
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmRename, async (hostId: string, vmId: string, name: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const n = vmNameOf(name);
    const s = await sessions.get(hostId);
    const resp = await s.call(`<Rename_Task>${vmThis(vmId)}<newName>${xmlEscape(n)}</newName></Rename_Task>`);
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmNotesGet, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const props = await fetchProps(
      await sessions.get(hostId),
      "VirtualMachine",
      vmId,
      ["config.annotation"],
      new Set(["config.annotation"]),
    );
    return props.get("config.annotation") ?? "";
  });

  on(IPC.vmNotesSet, async (hostId: string, vmId: string, notes: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const n = notesOf(notes);
    const s = await sessions.get(hostId);
    const resp = await s.call(reconfigBody(vmId, `<annotation>${xmlEscape(n)}</annotation>`));
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmMarkTemplate, async (hostId: string, vmId: string): Promise<void> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    await s.call(`<MarkAsTemplate>${vmThis(vmId)}</MarkAsTemplate>`);
    refresh();
  });

  on(IPC.vmMarkVm, async (hostId: string, vmId: string): Promise<void> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    const { host, pool } = await placementOf(s, vmId);
    await s.call(
      `<MarkAsVirtualMachine>${vmThis(vmId)}<pool type="ResourcePool">${xmlEscape(pool)}</pool>` +
        `<host type="HostSystem">${xmlEscape(host)}</host></MarkAsVirtualMachine>`,
    );
    refresh();
  });

  on(IPC.vmHardware, async (hostId: string, vmId: string): Promise<VmHardware> => {
    knownHost(hostId);
    vmRefOf(vmId);
    return readVmHardware(await sessions.get(hostId), vmId);
  });

  on(IPC.vmReconfigure, async (hostId: string, vmId: string, change: VmChange): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const c = parseVmChange(change);
    const s = await sessions.get(hostId);
    const net = c.kind === "nicAdd" || c.kind === "nicNetwork" ? await resolveNetwork(s, vmId, c.network) : undefined;
    const spec = buildReconfigSpec(await readVmState(s, vmId), c, net);
    const resp = await s.call(reconfigBody(vmId, spec));
    refresh();
    return taskRefOf(resp);
  });
}
