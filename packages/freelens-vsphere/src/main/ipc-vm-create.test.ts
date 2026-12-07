import { describe, expect, it } from "vitest";
import { QUERY_CONFIG_OPTION } from "../../test/query-config-option";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerVmHandlers } from "./ipc-vm";

type Val = string | string[];
const TASK = `<X><returnval type="Task">task-9</returnval></X>`;

/** Inventory of the lab: datacenter-2 holds host-9/host-10 (cluster domain-c8), datastore-13/14 and network-12; datacenter-9 holds host-50 and datastore-60. */
const INV: Record<string, Record<string, Val>> = {
  "vm-1": { parent: "group-v4", "config.template": "false", "runtime.host": "host-9", datastore: ["datastore-13"] },
  "vm-2": { parent: "group-v4", "config.template": "true", "runtime.host": "host-9", datastore: ["datastore-13"] },
  "vm-3": { parent: "resgroup-v7", "config.template": "false", "runtime.host": "host-9", datastore: ["datastore-13"] },
  "group-v4": { parent: "datacenter-2" },
  "datacenter-2": { vmFolder: "group-v4" },
  "host-9": { parent: "domain-c8", datastore: ["datastore-13", "datastore-14"], network: ["network-12"] },
  "host-10": { parent: "domain-c8", datastore: ["datastore-13"] },
  "host-50": { parent: "group-h51", datastore: ["datastore-60"] },
  "domain-c8": { parent: "group-h5", resourcePool: "resgroup-11", environmentBrowser: "envbrowser-1" },
  "group-h5": { parent: "datacenter-2" },
  "group-h51": { parent: "datacenter-9" },
  "datacenter-9": {},
  "datastore-13": { parent: "group-s6", name: "Datastore&lt;1" },
  "datastore-14": { parent: "group-s6" },
  "network-12": { name: "VM Network" },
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
      if (b.startsWith("<QueryConfigOption")) return parseXml(QUERY_CONFIG_OPTION);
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
  const actions = () =>
    bodies.filter((b) => !b.startsWith("<RetrievePropertiesEx") && !b.startsWith("<QueryConfigOption"));
  const queries = () => bodies.filter((b) => b.startsWith("<QueryConfigOption"));
  return { call, actions, queries };
}

const spec = {
  name: "web<1",
  guestId: "debian12_64Guest",
  hostRef: "host-9",
  datastoreRef: "datastore-13",
  cpus: 4,
  coresPerSocket: 2,
  memoryMB: 4096,
  diskGB: 20,
};

describe("host visible", () => {
  it("lists the datastores and networks a host sees, refuses another type", async () => {
    const t = setup();
    expect(await t.call(IPC.hostVisible, "h1", "host-9")).toEqual({
      datastores: ["datastore-13", "datastore-14"],
      networks: ["network-12"],
    });
    expect(await t.call(IPC.hostVisible, "h1", "host-10")).toEqual({ datastores: ["datastore-13"], networks: [] });
    await expect(t.call(IPC.hostVisible, "h1", "vm-1")).rejects.toThrow(/hote invalide/);
  });
});

describe("create", () => {
  it("creates in the vmFolder of the datacenter with the pool of the host and the devices in order", async () => {
    const t = setup();
    expect(await t.call(IPC.vmCreate, "h1", "datacenter-2", spec)).toBe("task-9");
    const [body] = t.actions();
    expect(body).toMatch(
      /^<CreateVM_Task><_this type="Folder">group-v4<\/_this><config><name>web&lt;1<\/name><guestId>debian12_64Guest<\/guestId>/,
    );
    expect(body).toContain(
      `<files><vmPathName>[Datastore&lt;1]</vmPathName></files><numCPUs>4</numCPUs><numCoresPerSocket>2</numCoresPerSocket><memoryMB>4096</memoryMB>`,
    );
    expect(body).toContain(
      `</config><pool type="ResourcePool">resgroup-11</pool><host type="HostSystem">host-9</host></CreateVM_Task>`,
    );
    const keys = [...(body ?? "").matchAll(/<key>(-\d+)<\/key>/g)].map((m) => m[1]);
    expect(keys).toEqual(["-100", "-101", "-102", "-103"]);
    expect(body).toContain(
      `xsi:type="ParaVirtualSCSIController"><key>-100</key><busNumber>0</busNumber><sharedBus>noSharing</sharedBus>`,
    );
    expect(body).toContain(
      `<operation>add</operation><fileOperation>create</fileOperation><device xsi:type="VirtualDisk"><key>-101</key>`,
    );
    expect(body).toContain(`<thinProvisioned>true</thinProvisioned>`);
    expect(body).toContain(
      `<controllerKey>-100</controllerKey><unitNumber>0</unitNumber><capacityInKB>20971520</capacityInKB>`,
    );
    expect(body).toContain(`xsi:type="VirtualAHCIController"><key>-102</key><busNumber>0</busNumber>`);
    expect(body).toContain(`VirtualCdromRemotePassthroughBackingInfo`);
    expect(body).toContain(`<controllerKey>-102</controllerKey><unitNumber>0</unitNumber>`);
    expect(body).not.toContain("VirtualVmxnet3");
  });

  it("takes controller and NIC from the descriptors of the compute resource, queried once", async () => {
    const t = setup();
    await t.call(IPC.vmCreate, "h1", "datacenter-2", {
      ...spec,
      guestId: "windows9_64Guest",
      networkRef: "network-12",
    });
    await t.call(IPC.vmCreate, "h1", "datacenter-2", { ...spec, guestId: "windows2019srvNext_64Guest" });
    const [a, b] = t.actions();
    expect(a).toContain(`xsi:type="VirtualLsiLogicSASController"`);
    expect(a).toContain(`xsi:type="VirtualE1000e"><key>-104</key>`);
    expect(b).toContain(`xsi:type="ParaVirtualSCSIController"`);
    expect(t.queries()).toEqual([
      `<QueryConfigOption><_this type="EnvironmentBrowser">envbrowser-1</_this></QueryConfigOption>`,
    ]);
  });

  it("adds an ISO and a vmxnet3 on the network seen by the host", async () => {
    const t = setup();
    await t.call(IPC.vmCreate, "h1", "datacenter-2", {
      ...spec,
      networkRef: "network-12",
      iso: "[Datastore<1] iso/a&b.iso",
    });
    const [body] = t.actions();
    expect(body).toContain(
      `<backing xsi:type="VirtualCdromIsoBackingInfo"><fileName>[Datastore&lt;1] iso/a&amp;b.iso</fileName>`,
    );
    expect(body).toContain(`<startConnected>true</startConnected>`);
    expect(body).toContain(`xsi:type="VirtualVmxnet3"><key>-104</key>`);
    expect(body).toContain(`<deviceName>VM Network</deviceName><network type="Network">network-12</network>`);
  });

  it("refuses any invalid request without a mutation", async () => {
    const t = setup();
    const bad: [string, unknown, RegExp][] = [
      ["datacenter-2", { ...spec, guestId: "evilGuest" }, /systeme invite/],
      ["datacenter-2", { ...spec, name: "" }, /nom de VM/],
      ["datacenter-2", { ...spec, cpus: 3, coresPerSocket: 2 }, /diviser/],
      ["datacenter-2", { ...spec, cpus: 0 }, /CPU/],
      ["datacenter-2", { ...spec, memoryMB: 4097 }, /multiple de 4/],
      ["datacenter-2", { ...spec, diskGB: 0 }, /taille/],
      ["datacenter-2", { ...spec, iso: "[a] ../x.iso" }, /ISO/],
      ["datacenter-2", { ...spec, networkRef: "host-9" }, /reseau/],
      ["datacenter-2", { ...spec, powerOn: true }, /champ inconnu/],
      ["datacenter-2", { ...spec, hostRef: undefined }, /obligatoires/],
      ["datacenter-2", null, /invalide/],
      ["host-9", spec, /datacenter invalide/],
      ["datacenter-2", { ...spec, hostRef: "host-50" }, /hote n est pas dans ce datacenter/],
      ["datacenter-2", { ...spec, datastoreRef: "datastore-60" }, /datastore n est pas dans ce datacenter/],
      ["datacenter-2", { ...spec, hostRef: "host-10", datastoreRef: "datastore-14" }, /pas visible/],
    ];
    for (const [dc, req, re] of bad) await expect(t.call(IPC.vmCreate, "h1", dc, req)).rejects.toThrow(re);
    await expect(t.call(IPC.vmCreate, "h2", "datacenter-2", spec)).rejects.toThrow(/hote inconnu/);
    expect(t.actions()).toEqual([]);
  });

  it("refuses a network the host does not see", async () => {
    const t = setup();
    await expect(
      t.call(IPC.vmCreate, "h1", "datacenter-2", { ...spec, hostRef: "host-10", networkRef: "network-12" }),
    ).rejects.toThrow(/non visible/);
    expect(t.actions()).toEqual([]);
  });
});
