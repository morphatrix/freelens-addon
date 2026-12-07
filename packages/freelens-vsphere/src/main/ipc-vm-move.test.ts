import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerVmHandlers } from "./ipc-vm";

type Val = string | string[];
const TASK = `<X><returnval type="Task">task-9</returnval></X>`;

/** Inventory of the lab: dc-1 holds vm-1 (host-9, datastore-13) and vm-2 (template); dc-2 holds host-50 and datastore-60. */
const INV: Record<string, Record<string, Val>> = {
  "vm-1": {
    parent: "group-v4",
    "config.template": "false",
    "runtime.host": "host-9",
    resourcePool: "resgroup-30",
    datastore: ["datastore-13"],
  },
  "vm-4": {
    parent: "group-v4",
    "config.template": "false",
    "runtime.host": "host-9",
    resourcePool: "resgroup-v7",
    datastore: ["datastore-13"],
  },
  "vm-5": {
    parent: "group-v4",
    "config.template": "false",
    "runtime.host": "host-9",
    resourcePool: "resgroup-30",
    datastore: ["datastore-13", "datastore-14"],
  },
  "vm-2": { parent: "group-v4", "config.template": "true", "runtime.host": "host-9", datastore: ["datastore-13"] },
  "vm-3": { parent: "resgroup-v7", "config.template": "false", "runtime.host": "host-9", datastore: ["datastore-13"] },
  "group-v4": { parent: "datacenter-2" },
  "datacenter-2": {},
  "host-9": { parent: "domain-c8", datastore: ["datastore-13", "datastore-14"] },
  "host-10": { parent: "domain-c8", datastore: ["datastore-13"] },
  "host-20": { parent: "domain-c20", datastore: ["datastore-13"] },
  "domain-c20": { parent: "group-h5", resourcePool: "resgroup-21" },
  "host-50": { parent: "group-h51", datastore: ["datastore-60"] },
  "domain-c8": { parent: "group-h5", resourcePool: "resgroup-11" },
  "group-h5": { parent: "datacenter-2" },
  "group-h51": { parent: "datacenter-9" },
  "datacenter-9": {},
  "datastore-13": { parent: "group-s6" },
  "datastore-14": { parent: "group-s6" },
  "datastore-60": { parent: "group-s61" },
  "group-s6": { parent: "datacenter-2" },
  "group-s61": { parent: "datacenter-9" },
};

function setup() {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const session = {
    serviceContent: async () => ({ propertyCollector: "pc" }),
    sessionKey: () => "k",
    call: async (b: string) => {
      bodies.push(b);
      if (!b.startsWith("<RetrievePropertiesEx")) return parseXml(TASK);
      const id = /<obj type="[A-Za-z]+">([^<]+)<\/obj>/.exec(b)?.[1] ?? "";
      const paths = [...b.matchAll(/<pathSet>([^<]+)<\/pathSet>/g)].map((m) => m[1] as string);
      const props = INV[id] ?? {};
      const out = paths
        .filter((p) => props[p] !== undefined)
        .map((p) => {
          const v = props[p] as Val;
          const val = Array.isArray(v)
            ? `<val xsi:type="ArrayOfManagedObjectReference">${v.map((r) => `<ManagedObjectReference type="Datastore">${r}</ManagedObjectReference>`).join("")}</val>`
            : `<val>${v}</val>`;
          return `<propSet><name>${p}</name>${val}</propSet>`;
        });
      return parseXml(
        `<RetrievePropertiesExResponse><returnval><objects><obj type="X">${id}</obj>${out.join("")}</objects></returnval></RetrievePropertiesExResponse>`,
      );
    },
  };
  registerVmHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: { get: async () => session as never },
    refresh: () => undefined,
    taskRefOf: () => "task-9",
  });
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)?.(...a) as Promise<unknown>;
  const actions = () => bodies.filter((b) => !b.startsWith("<RetrievePropertiesEx"));
  return { call, actions };
}

const base = { powerOn: false, asTemplate: false };
const vmThis = (id: string) => `<_this type="VirtualMachine">${id}</_this>`;

describe("clone", () => {
  it("clones in the folder of the source with the chosen host, pool and datastore in WSDL order", async () => {
    const t = setup();
    expect(
      await t.call(IPC.vmClone, "h1", "vm-1", {
        ...base,
        name: "c<1",
        hostRef: "host-10",
        datastoreRef: "datastore-13",
        powerOn: true,
      }),
    ).toBe("task-9");
    expect(t.actions()).toEqual([
      `<CloneVM_Task>${vmThis("vm-1")}<folder type="Folder">group-v4</folder><name>c&lt;1</name><spec><location>` +
        `<datastore type="Datastore">datastore-13</datastore><pool type="ResourcePool">resgroup-30</pool><host type="HostSystem">host-10</host>` +
        `</location><template>false</template><powerOn>true</powerOn></spec></CloneVM_Task>`,
    ]);
  });

  it("sends the root pool when the clone goes to another compute resource, and trims the name", async () => {
    const t = setup();
    await t.call(IPC.vmClone, "h1", "vm-1", { ...base, name: "  c ", hostRef: "host-20" });
    expect(t.actions()[0]).toContain(`<name>c</name>`);
    expect(t.actions()[0]).toContain(
      `<pool type="ResourcePool">resgroup-21</pool><host type="HostSystem">host-20</host>`,
    );
  });

  it("keeps the source placement without choice and can target a template", async () => {
    const t = setup();
    await t.call(IPC.vmClone, "h1", "vm-1", { ...base, name: "c", asTemplate: true });
    expect(t.actions()[0]).toContain(`<location></location><template>true</template><powerOn>false</powerOn>`);
  });

  it("adds the host and root pool of a template when none is chosen", async () => {
    const t = setup();
    await t.call(IPC.vmClone, "h1", "vm-2", { ...base, name: "c" });
    expect(t.actions()[0]).toContain(
      `<location><pool type="ResourcePool">resgroup-11</pool><host type="HostSystem">host-9</host></location>`,
    );
  });

  it("refuses bad input, foreign datacenter, invisible datastore and vApp VMs without mutation", async () => {
    const t = setup();
    const bad: [string, unknown, RegExp][] = [
      ["vm-1", { ...base, name: "" }, /nom de VM/],
      ["vm-1", { ...base, name: "c", extra: 1 }, /champ inconnu/],
      ["vm-1", { ...base, name: "c", powerOn: "yes" }, /options/],
      ["vm-1", { name: "c", powerOn: true, asTemplate: true }, /options|modele/],
      ["vm-1", { ...base, name: "c", powerOn: true, asTemplate: true }, /modele/],
      ["vm-1", { ...base, name: "c", hostRef: "datastore-13" }, /hote invalide/],
      ["vm-1", { ...base, name: "c", datastoreRef: "host-9" }, /datastore invalide/],
      ["vm-1", { ...base, name: "c", hostRef: "host-50" }, /datacenter/],
      ["vm-1", { ...base, name: "c", datastoreRef: "datastore-60" }, /datacenter/],
      ["vm-1", { ...base, name: "c", hostRef: "host-10", datastoreRef: "datastore-14" }, /pas visible/],
      ["vm-3", { ...base, name: "c" }, /dossier/],
      ["vm-1", null, /invalide/],
    ];
    for (const [vm, req, re] of bad) await expect(t.call(IPC.vmClone, "h1", vm, req)).rejects.toThrow(re);
    await expect(t.call(IPC.vmClone, "h1", "host-9", { ...base, name: "c" })).rejects.toThrow(/VM invalide/);
    expect(t.actions()).toEqual([]);
  });
});

describe("migrate", () => {
  it("keeps the pool inside the same cluster: no pool sent", async () => {
    const t = setup();
    await t.call(IPC.vmMigrate, "h1", "vm-1", { hostRef: "host-10" });
    expect(t.actions()).toEqual([
      `<RelocateVM_Task>${vmThis("vm-1")}<spec><host type="HostSystem">host-10</host></spec>` +
        `<priority>defaultPriority</priority></RelocateVM_Task>`,
    ]);
  });

  it("sends the root pool of another compute resource", async () => {
    const t = setup();
    await t.call(IPC.vmMigrate, "h1", "vm-1", { hostRef: "host-20" });
    expect(t.actions()[0]).toContain(
      `<spec><pool type="ResourcePool">resgroup-21</pool><host type="HostSystem">host-20</host></spec>`,
    );
  });

  it("refuses when a datastore of the VM is invisible to the target host, or the VM is in a vApp", async () => {
    const t = setup();
    await expect(t.call(IPC.vmMigrate, "h1", "vm-5", { hostRef: "host-10" })).rejects.toThrow(/pas visible/);
    await expect(t.call(IPC.vmClone, "h1", "vm-5", { ...base, name: "c", hostRef: "host-10" })).rejects.toThrow(
      /pas visible/,
    );
    await expect(t.call(IPC.vmMigrate, "h1", "vm-4", { hostRef: "host-10" })).rejects.toThrow(/vApp/);
    await expect(t.call(IPC.vmClone, "h1", "vm-4", { ...base, name: "c" })).rejects.toThrow(/vApp/);
    expect(t.actions()).toEqual([]);
  });

  it("relocates the storage only", async () => {
    const t = setup();
    await t.call(IPC.vmMigrate, "h1", "vm-1", { datastoreRef: "datastore-14" });
    expect(t.actions()[0]).toContain(`<spec><datastore type="Datastore">datastore-14</datastore></spec>`);
  });

  it("refuses an empty, identical, foreign or invisible target", async () => {
    const t = setup();
    const bad: [unknown, RegExp][] = [
      [{}, /choisir/],
      [{ hostRef: "host-9" }, /identique/],
      [{ hostRef: "host-9", datastoreRef: "datastore-13" }, /identique/],
      [{ hostRef: "host-50" }, /datacenter/],
      [{ hostRef: "host-10", datastoreRef: "datastore-14" }, /pas visible/],
      [{ hostRef: "vm-1" }, /hote invalide/],
      [{ hostRef: "host-10", x: 1 }, /champ inconnu/],
    ];
    for (const [req, re] of bad) await expect(t.call(IPC.vmMigrate, "h1", "vm-1", req)).rejects.toThrow(re);
    expect(t.actions()).toEqual([]);
  });
});
