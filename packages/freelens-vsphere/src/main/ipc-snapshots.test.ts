import { describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerSnapshotHandlers } from "./ipc-snapshots";

const TREE =
  `<RetrievePropertiesExResponse><returnval><objects><obj type="VirtualMachine">vm-1</obj>` +
  `<propSet><name>snapshot</name><val xsi:type="VirtualMachineSnapshotInfo"><rootSnapshotList><snapshot type="VirtualMachineSnapshot">snapshot-5</snapshot>` +
  `<name>a</name><description></description><id>5</id><createTime>t</createTime><state>poweredOff</state><quiesced>false</quiesced></rootSnapshotList></val></propSet>` +
  `</objects></returnval></RetrievePropertiesExResponse>`;
const TASK = `<X><returnval type="Task">task-9</returnval></X>`;

function setup() {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const refresh = vi.fn();
  const session = {
    serviceContent: async () => ({ propertyCollector: "pc" }),
    sessionKey: () => "k",
    call: async (b: string) => {
      bodies.push(b);
      return parseXml(b.startsWith("<RetrievePropertiesEx") ? TREE : TASK);
    },
  };
  registerSnapshotHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: { get: async () => session as never },
    refresh,
    taskRefOf: () => "task-9",
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  const actions = () => bodies.filter((b) => !b.startsWith("<RetrievePropertiesEx"));
  return { call, bodies, actions, refresh };
}

describe("snapshot handlers", () => {
  it("lists", async () => {
    const t = setup();
    const r = (await t.call(IPC.snapshotList, "h1", "vm-1")) as { roots: unknown[] };
    expect(r.roots).toHaveLength(1);
    await expect(t.call(IPC.snapshotList, "nope", "vm-1")).rejects.toThrow("hote inconnu");
    await expect(t.call(IPC.snapshotList, "h1", "host-1")).rejects.toThrow("VM invalide");
  });

  it("creates with escaped fields and strict booleans", async () => {
    const t = setup();
    expect(await t.call(IPC.snapshotCreate, "h1", "vm-1", `a<&"b`, "l1\nl2", true, false)).toBe("task-9");
    expect(t.actions()[0]).toBe(
      `<CreateSnapshot_Task><_this type="VirtualMachine">vm-1</_this><name>a&lt;&amp;&quot;b</name>` +
        `<description>l1&#10;l2</description><memory>true</memory><quiesce>false</quiesce></CreateSnapshot_Task>`,
    );
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it("refuses invalid name, description and booleans without calling vCenter", async () => {
    const t = setup();
    const bad: unknown[][] = [
      ["", "d", true, false],
      ["x".repeat(81), "d", true, false],
      ["a\tb", "d", true, false],
      ["a", "x".repeat(513), true, false],
      ["a", "d\u0000", true, false],
      ["a", "d\r", true, false],
      ["a", "d", "true", false],
      ["a", "d", true, 0],
      [42, "d", true, false],
      ["a", "d", true, true],
    ];
    for (const b of bad) await expect(t.call(IPC.snapshotCreate, "h1", "vm-1", ...b)).rejects.toThrow();
    expect(t.bodies).toEqual([]);
    expect(t.refresh).not.toHaveBeenCalled();
    await t.call(IPC.snapshotCreate, "h1", "vm-1", "x".repeat(80), "", false, false);
  });

  it("reverts, renames and removes a snapshot of the re-read tree", async () => {
    const t = setup();
    expect(await t.call(IPC.snapshotRevert, "h1", "vm-1", "snapshot-5")).toBe("task-9");
    await t.call(IPC.snapshotRename, "h1", "vm-1", "snapshot-5", "n&", "");
    expect(await t.call(IPC.snapshotRemove, "h1", "vm-1", "snapshot-5", true)).toBe("task-9");
    expect(t.actions()).toEqual([
      `<RevertToSnapshot_Task><_this type="VirtualMachineSnapshot">snapshot-5</_this><suppressPowerOn>false</suppressPowerOn></RevertToSnapshot_Task>`,
      `<RenameSnapshot><_this type="VirtualMachineSnapshot">snapshot-5</_this><name>n&amp;</name><description></description></RenameSnapshot>`,
      `<RemoveSnapshot_Task><_this type="VirtualMachineSnapshot">snapshot-5</_this><removeChildren>true</removeChildren><consolidate>true</consolidate></RemoveSnapshot_Task>`,
    ]);
    expect(t.refresh).toHaveBeenCalledTimes(3);
  });

  it("refuses a snapshot absent from the tree or malformed", async () => {
    const t = setup();
    for (const id of ["snapshot-6", "vm-1", "snapshot-5<", 5]) {
      await expect(t.call(IPC.snapshotRevert, "h1", "vm-1", id)).rejects.toThrow();
      await expect(t.call(IPC.snapshotRename, "h1", "vm-1", id, "n", "")).rejects.toThrow();
      await expect(t.call(IPC.snapshotRemove, "h1", "vm-1", id, false)).rejects.toThrow();
    }
    await expect(t.call(IPC.snapshotRemove, "h1", "vm-1", "snapshot-5", "yes")).rejects.toThrow("booleen");
    expect(t.actions()).toEqual([]);
    expect(t.refresh).not.toHaveBeenCalled();
  });

  it("removes all and consolidates", async () => {
    const t = setup();
    await t.call(IPC.snapshotRemoveAll, "h1", "vm-1");
    await t.call(IPC.snapshotConsolidate, "h1", "vm-1");
    expect(t.actions()).toEqual([
      `<RemoveAllSnapshots_Task><_this type="VirtualMachine">vm-1</_this><consolidate>true</consolidate></RemoveAllSnapshots_Task>`,
      `<ConsolidateVMDisks_Task><_this type="VirtualMachine">vm-1</_this></ConsolidateVMDisks_Task>`,
    ]);
    expect(t.refresh).toHaveBeenCalledTimes(2);
    await expect(t.call(IPC.snapshotConsolidate, "h1", "datastore-1")).rejects.toThrow("VM invalide");
  });
});
