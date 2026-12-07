import { describe, expect, it } from "vitest";
import { MEASURED, QUERY_CONFIG_OPTION } from "../../../test/query-config-option";
import { parseXml } from "../../common/xml";
import {
  buildCreateSpec,
  buildReconfigSpec,
  FALLBACK_GUEST_DEVICES,
  guestDevicesOf,
  hardwareOf,
  parseGuestDescriptors,
  parseVmChange,
  readVmHardware,
  readVmState,
  resolveNetwork,
} from "./vm-spec";

import type { VimCaller } from "./inventory";
import type { VmState } from "./vm-spec";

const dev = (type: string, inner: string): string => `<VirtualDevice xsi:type="${type}">${inner}</VirtualDevice>`;
const info = (label: string): string => `<deviceInfo><label>${label}</label><summary>${label}</summary></deviceInfo>`;

const DEVICES = [
  dev("VirtualIDEController", `<key>200</key>${info("IDE 0")}<busNumber>0</busNumber>`),
  dev(
    "ParaVirtualSCSIController",
    `<key>1000</key>${info("SCSI controller 0")}<controllerKey>100</controllerKey><unitNumber>3</unitNumber>` +
      `<busNumber>0</busNumber><device>2000</device><scsiCtlrUnitNumber>7</scsiCtlrUnitNumber>`,
  ),
  dev(
    "VirtualAHCIController",
    `<key>15000</key>${info("SATA controller 0")}<busNumber>0</busNumber><device>16000</device>`,
  ),
  dev(
    "VirtualCdrom",
    `<key>16000</key>${info("CD/DVD drive 1")}<backing xsi:type="VirtualCdromRemoteAtapiBackingInfo"><deviceName></deviceName>` +
      `<useAutoDetect>false</useAutoDetect></backing><connectable><startConnected>false</startConnected>` +
      `<allowGuestControl>true</allowGuestControl><connected>false</connected><status>ok</status></connectable>` +
      `<controllerKey>15000</controllerKey><unitNumber>0</unitNumber>`,
  ),
  dev(
    "VirtualDisk",
    `<key>2000</key>${info("Hard disk 1")}<backing xsi:type="VirtualDiskFlatVer2BackingInfo">` +
      `<fileName>[Datastore] test/test.vmdk</fileName><datastore type="Datastore">datastore-13</datastore>` +
      `<diskMode>persistent</diskMode><thinProvisioned>false</thinProvisioned></backing>` +
      `<controllerKey>1000</controllerKey><unitNumber>0</unitNumber><capacityInKB>10485760</capacityInKB>` +
      `<capacityInBytes>10737418240</capacityInBytes>`,
  ),
  dev(
    "VirtualVmxnet3",
    `<key>4000</key>${info("Network adapter 1")}<backing xsi:type="VirtualEthernetCardNetworkBackingInfo">` +
      `<deviceName>VM Network</deviceName><useAutoDetect>false</useAutoDetect><network type="Network">network-12</network></backing>` +
      `<connectable><startConnected>true</startConnected><allowGuestControl>false</allowGuestControl>` +
      `<connected>true</connected><status>ok</status></connectable><controllerKey>100</controllerKey>` +
      `<unitNumber>7</unitNumber><addressType>assigned</addressType><macAddress>00:50:56:8a:67:8d</macAddress>`,
  ),
].join("");

const NS = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const devicesNode = (inner: string) => parseXml(`<val ${NS}>${inner}</val>`).children;

const state = (over: Partial<VmState> = {}, extra = ""): VmState => ({
  poweredOn: false,
  template: false,
  numCPU: 2,
  coresPerSocket: 2,
  memoryMB: 2048,
  cpuHotAdd: false,
  memoryHotAdd: false,
  devices: devicesNode(DEVICES + extra),
  ...over,
});

describe("parseVmChange", () => {
  it("accepts every kind with exact fields", () => {
    expect(parseVmChange({ kind: "cpu", numCPU: 4, coresPerSocket: 2 })).toEqual({
      kind: "cpu",
      numCPU: 4,
      coresPerSocket: 2,
    });
    expect(parseVmChange({ kind: "memory", memoryMB: 4096 })).toEqual({ kind: "memory", memoryMB: 4096 });
    expect(parseVmChange({ kind: "diskAdd", capacityGB: 1 })).toEqual({ kind: "diskAdd", capacityGB: 1 });
    expect(parseVmChange({ kind: "nicAdd", network: "dvportgroup-3" })).toEqual({
      kind: "nicAdd",
      network: "dvportgroup-3",
    });
    expect(parseVmChange({ kind: "cdIso", key: 1, iso: "[ds] DISK.ISO" })).toMatchObject({ iso: "[ds] DISK.ISO" });
    expect(parseVmChange({ kind: "cdIso", key: 1, iso: "[ds] iso/a b.iso" })).toEqual({
      kind: "cdIso",
      key: 1,
      iso: "[ds] iso/a b.iso",
    });
  });
  it.each([
    [null],
    [[]],
    [{ kind: "nope" }],
    [{ kind: "cpu", numCPU: 4, coresPerSocket: 2, extra: 1 }],
    [{ kind: "cpu", numCPU: 4 }],
    [{ kind: "cpu", numCPU: 6, coresPerSocket: 4 }],
    [{ kind: "cpu", numCPU: 129, coresPerSocket: 1 }],
    [{ kind: "cpu", numCPU: "4", coresPerSocket: 2 }],
    [{ kind: "memory", memoryMB: 127 }],
    [{ kind: "memory", memoryMB: 130 }],
    [{ kind: "memory", memoryMB: 1048580 }],
    [{ kind: "diskAdd", capacityGB: 0 }],
    [{ kind: "diskAdd", capacityGB: 16385 }],
    [{ kind: "diskAdd", capacityGB: 1.5 }],
    [{ kind: "diskGrow", key: 0, capacityGB: 20 }],
    [{ kind: "diskRemove", key: 2000 }],
    [{ kind: "diskRemove", key: 2000, deleteFile: "yes" }],
    [{ kind: "nicAdd", network: "vm-1" }],
    [{ kind: "nicAdd", network: "../x" }],
    [{ kind: "nicRemove", key: -1 }],
    [{ kind: "cdIso", key: 1, iso: "[ds] ../a.iso" }],
    [{ kind: "cdIso", key: 1, iso: "[ds] a.txt" }],
    [{ kind: "cdIso", key: 1, iso: "[ds] a\n.iso" }],
    [{ kind: "cdIso", key: 1, iso: "a.iso" }],
  ])("refuses %j", (raw) => {
    expect(() => parseVmChange(raw)).toThrow();
  });
});

describe("hardwareOf", () => {
  it("parses the measured shape", () => {
    const hw = hardwareOf(state());
    expect(hw.disks).toEqual([
      {
        key: 2000,
        label: "Hard disk 1",
        capacityKB: 10485760,
        fileName: "[Datastore] test/test.vmdk",
        controllerKey: 1000,
        unitNumber: 0,
        hasSnapshots: false,
      },
    ]);
    expect(hw.nics).toEqual([
      {
        key: 4000,
        label: "Network adapter 1",
        network: { kind: "standard", ref: "network-12", name: "VM Network" },
        connected: true,
      },
    ]);
    expect(hw.cdroms).toEqual([{ key: 16000, label: "CD/DVD drive 1", connected: false }]);
    expect(hw).toMatchObject({ numCPU: 2, coresPerSocket: 2, memoryMB: 2048, cpuHotAdd: false, poweredOn: false });
  });
  it("reads a mounted iso and a distributed nic", () => {
    const iso = dev(
      "VirtualCdrom",
      `<key>16001</key>${info("CD 2")}<backing xsi:type="VirtualCdromIsoBackingInfo"><fileName>[ds] a.iso</fileName></backing>` +
        `<connectable><connected>true</connected></connectable><controllerKey>15000</controllerKey><unitNumber>1</unitNumber>`,
    );
    const dvs = dev(
      "VirtualE1000e",
      `<key>4001</key>${info("NIC 2")}<backing xsi:type="VirtualEthernetCardDistributedVirtualPortBackingInfo"><port>` +
        `<switchUuid>50 1a</switchUuid><portgroupKey>dvportgroup-5</portgroupKey></port></backing>`,
    );
    const hw = hardwareOf(state({}, iso + dvs));
    expect(hw.cdroms[1]).toEqual({ key: 16001, label: "CD 2", iso: "[ds] a.iso", connected: true });
    expect(hw.nics[1].network).toEqual({ kind: "dvs", ref: "dvportgroup-5", name: "dvportgroup-5" });
  });
});

const sess = (props: Record<string, string>, names: Record<string, string> = {}): VimCaller => ({
  serviceContent: async () => ({ propertyCollector: "pc" }) as never,
  sessionKey: () => "k",
  call: async (b: string) => {
    const out: string[] = [];
    for (const [k, v] of Object.entries({ ...props, ...names })) {
      if (b.includes(`<pathSet>${k}</pathSet>`)) out.push(`<propSet><name>${k}</name><val ${NS}>${v}</val></propSet>`);
    }
    return parseXml(`<R><returnval><objects><obj type="X">x</obj>${out.join("")}</objects></returnval></R>`);
  },
});

describe("readVmState / readVmHardware", () => {
  const props = {
    "runtime.powerState": "poweredOn",
    "config.template": "false",
    "config.hardware.numCPU": "2",
    "config.hardware.numCoresPerSocket": "2",
    "config.hardware.memoryMB": "2048",
    "config.cpuHotAddEnabled": "true",
    "config.memoryHotAddEnabled": "false",
    "config.hardware.device": DEVICES,
  };
  it("reads the state and the editable view", async () => {
    const st = await readVmState(sess(props), "vm-14");
    expect(st).toMatchObject({ poweredOn: true, cpuHotAdd: true, memoryHotAdd: false, numCPU: 2 });
    expect((await readVmHardware(sess(props), "vm-14")).disks).toHaveLength(1);
  });
});

describe("buildReconfigSpec", () => {
  it("cpu and memory when off", () => {
    expect(buildReconfigSpec(state(), { kind: "cpu", numCPU: 4, coresPerSocket: 2 })).toBe("<numCPUs>4</numCPUs>");
    expect(buildReconfigSpec(state(), { kind: "cpu", numCPU: 4, coresPerSocket: 4 })).toBe(
      "<numCPUs>4</numCPUs><numCoresPerSocket>4</numCoresPerSocket>",
    );
    expect(buildReconfigSpec(state(), { kind: "memory", memoryMB: 1024 })).toBe("<memoryMB>1024</memoryMB>");
  });
  it("hot-add rules on a running VM", () => {
    const on = { poweredOn: true };
    expect(() => buildReconfigSpec(state(on), { kind: "cpu", numCPU: 4, coresPerSocket: 2 })).toThrow(/ajout a chaud/);
    expect(() => buildReconfigSpec(state(on), { kind: "memory", memoryMB: 4096 })).toThrow(/ajout a chaud/);
    const hot = { poweredOn: true, cpuHotAdd: true, memoryHotAdd: true };
    expect(buildReconfigSpec(state(hot), { kind: "memory", memoryMB: 4096 })).toBe("<memoryMB>4096</memoryMB>");
    expect(() => buildReconfigSpec(state(hot), { kind: "memory", memoryMB: 1024 })).toThrow(/reduction/);
    expect(() => buildReconfigSpec(state(hot), { kind: "cpu", numCPU: 1, coresPerSocket: 1 })).toThrow(/reduction/);
    expect(() => buildReconfigSpec(state(hot), { kind: "cpu", numCPU: 4, coresPerSocket: 4 })).toThrow(
      /coeurs par socket/,
    );
    expect(buildReconfigSpec(state(hot), { kind: "cpu", numCPU: 4, coresPerSocket: 2 })).toBe("<numCPUs>4</numCPUs>");
  });
  it("keeps 0 cores per socket as auto: read as 0, sent only on change", () => {
    expect(hardwareOf(state({ coresPerSocket: 0 })).coresPerSocket).toBe(0);
    expect(buildReconfigSpec(state({ coresPerSocket: 0 }), { kind: "cpu", numCPU: 4, coresPerSocket: 0 })).toBe(
      "<numCPUs>4</numCPUs>",
    );
    expect(buildReconfigSpec(state({ coresPerSocket: 2 }), { kind: "cpu", numCPU: 4, coresPerSocket: 0 })).toBe(
      "<numCPUs>4</numCPUs><numCoresPerSocket>0</numCoresPerSocket>",
    );
    expect(parseVmChange({ kind: "cpu", numCPU: 3, coresPerSocket: 0 })).toEqual({
      kind: "cpu",
      numCPU: 3,
      coresPerSocket: 0,
    });
    expect(() =>
      buildReconfigSpec(state({ poweredOn: true, cpuHotAdd: true, coresPerSocket: 0 }), {
        kind: "cpu",
        numCPU: 4,
        coresPerSocket: 2,
      }),
    ).toThrow(/coeurs par socket/);
  });
  it("reads a missing or 0 numCoresPerSocket as 0", async () => {
    const p = {
      "runtime.powerState": "poweredOff",
      "config.template": "false",
      "config.hardware.numCPU": "2",
      "config.hardware.numCoresPerSocket": "0",
      "config.hardware.memoryMB": "2048",
      "config.hardware.device": DEVICES,
    };
    expect((await readVmState(sess(p), "vm-14")).coresPerSocket).toBe(0);
  });
  it("refuses a template", () => {
    expect(() => buildReconfigSpec(state({ template: true }), { kind: "memory", memoryMB: 4096 })).toThrow(/modele/);
  });
  it("refuses to grow a disk whose backing has a parent", () => {
    const snap = dev(
      "VirtualDisk",
      `<key>2001</key>${info("Hard disk 2")}<backing xsi:type="VirtualDiskFlatVer2BackingInfo">` +
        `<fileName>[Datastore] test/test-000001.vmdk</fileName><diskMode>persistent</diskMode>` +
        `<parent><fileName>[Datastore] test/test.vmdk</fileName><diskMode>persistent</diskMode></parent></backing>` +
        `<controllerKey>1000</controllerKey><unitNumber>1</unitNumber><capacityInKB>10485760</capacityInKB>`,
    );
    const st = state({}, snap);
    expect(hardwareOf(st).disks.map((d) => d.hasSnapshots)).toEqual([false, true]);
    expect(() => buildReconfigSpec(st, { kind: "diskGrow", key: 2001, capacityGB: 20 })).toThrow(
      "disque avec snapshots : agrandissement impossible, supprimer les snapshots d abord",
    );
  });
  it("grows a disk with the full device, never shrinks", () => {
    const x = buildReconfigSpec(state(), { kind: "diskGrow", key: 2000, capacityGB: 20 });
    expect(x).toMatch(/^<deviceChange><operation>edit<\/operation><device xsi:type="VirtualDisk"><key>2000<\/key>/);
    expect(x).toContain("<capacityInKB>20971520</capacityInKB><capacityInBytes>21474836480</capacityInBytes>");
    expect(x).toContain('<datastore type="Datastore">datastore-13</datastore>');
    expect(x).not.toContain("fileOperation");
    expect(() => buildReconfigSpec(state(), { kind: "diskGrow", key: 2000, capacityGB: 10 })).toThrow(/depasser/);
    expect(() => buildReconfigSpec(state(), { kind: "diskGrow", key: 2000, capacityGB: 5 })).toThrow(/depasser/);
  });
  it("adds a thin disk on the first free unit, skipping 0 used and 7", () => {
    const x = buildReconfigSpec(state(), { kind: "diskAdd", capacityGB: 5 });
    expect(x).toBe(
      "<deviceChange><operation>add</operation><fileOperation>create</fileOperation>" +
        '<device xsi:type="VirtualDisk"><key>-1</key><backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName></fileName>' +
        "<diskMode>persistent</diskMode><thinProvisioned>true</thinProvisioned></backing>" +
        "<controllerKey>1000</controllerKey><unitNumber>1</unitNumber><capacityInKB>5242880</capacityInKB></device></deviceChange>",
    );
  });
  it("skips unit 7 and refuses a full controller or no controller", () => {
    const disks = [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14].map((u) =>
      dev(
        "VirtualDisk",
        `<key>${3000 + u}</key><controllerKey>1000</controllerKey><unitNumber>${u}</unitNumber><capacityInKB>1</capacityInKB>`,
      ),
    );
    const x = buildReconfigSpec(state({}, disks.join("")), { kind: "diskAdd", capacityGB: 1 });
    expect(x).toContain("<unitNumber>15</unitNumber>");
    const full = disks.concat(
      dev("VirtualDisk", `<key>3015</key><controllerKey>1000</controllerKey><unitNumber>15</unitNumber>`),
    );
    expect(() => buildReconfigSpec(state({}, full.join("")), { kind: "diskAdd", capacityGB: 1 })).toThrow(/plein/);
    expect(() =>
      buildReconfigSpec(state({ devices: devicesNode(dev("VirtualIDEController", "<key>200</key>")) }), {
        kind: "diskAdd",
        capacityGB: 1,
      }),
    ).toThrow(/controleur SCSI/);
  });
  it("tries the next controller when the first is full", () => {
    const c2 = dev(
      "VirtualLsiLogicController",
      `<key>1001</key><busNumber>1</busNumber><scsiCtlrUnitNumber>7</scsiCtlrUnitNumber>`,
    );
    const fill = [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15].map((u) =>
      dev("VirtualDisk", `<key>${3000 + u}</key><controllerKey>1000</controllerKey><unitNumber>${u}</unitNumber>`),
    );
    const x = buildReconfigSpec(state({}, c2 + fill.slice(1).join("")), { kind: "diskAdd", capacityGB: 1 });
    expect(x).toContain("<unitNumber>0</unitNumber>");
    expect(buildReconfigSpec(state({}, c2 + fill.join("")), { kind: "diskAdd", capacityGB: 1 })).toContain(
      "<controllerKey>1001</controllerKey><unitNumber>0</unitNumber>",
    );
  });
  it("removes a disk with or without destroying the file", () => {
    expect(buildReconfigSpec(state(), { kind: "diskRemove", key: 2000, deleteFile: false })).toMatch(
      /^<deviceChange><operation>remove<\/operation><device xsi:type="VirtualDisk">/,
    );
    expect(buildReconfigSpec(state(), { kind: "diskRemove", key: 2000, deleteFile: true })).toMatch(
      /^<deviceChange><operation>remove<\/operation><fileOperation>destroy<\/fileOperation><device /,
    );
  });
  it("refuses a key that is not on the VM or of another class", () => {
    for (const c of [
      { kind: "diskGrow", key: 9999, capacityGB: 50 },
      { kind: "diskRemove", key: 4000, deleteFile: false },
      { kind: "nicRemove", key: 2000 },
      { kind: "cdEject", key: 4000 },
      { kind: "cdIso", key: 1000, iso: "[ds] a.iso" },
    ] as const) {
      expect(() => buildReconfigSpec(state(), c)).toThrow(/introuvable sur cette VM/);
    }
  });
  const std = { kind: "standard", ref: "network-12", name: "VM <Net>" } as const;
  const dvs = {
    kind: "dvs",
    ref: "dvportgroup-5",
    name: "pg",
    switchUuid: "50 1a",
    portgroupKey: "dvportgroup-5",
  } as const;
  it("adds a vmxnet3 on a standard or distributed network", () => {
    const a = buildReconfigSpec(state(), { kind: "nicAdd", network: "network-12" }, std);
    expect(a).toBe(
      "<deviceChange><operation>add</operation>" +
        '<device xsi:type="VirtualVmxnet3"><key>-1</key><backing xsi:type="VirtualEthernetCardNetworkBackingInfo">' +
        '<deviceName>VM &lt;Net&gt;</deviceName><network type="Network">network-12</network></backing>' +
        "<connectable><startConnected>true</startConnected><allowGuestControl>true</allowGuestControl><connected>false</connected></connectable>" +
        "<addressType>generated</addressType><wakeOnLanEnabled>true</wakeOnLanEnabled></device></deviceChange>",
    );
    const d = buildReconfigSpec(state({ poweredOn: true }), { kind: "nicAdd", network: "dvportgroup-5" }, dvs);
    expect(d).toContain(
      '<backing xsi:type="VirtualEthernetCardDistributedVirtualPortBackingInfo"><port><switchUuid>50 1a</switchUuid><portgroupKey>dvportgroup-5</portgroupKey></port></backing>',
    );
    expect(d).toContain("<connected>true</connected>");
    expect(() => buildReconfigSpec(state(), { kind: "nicAdd", network: "network-12" })).toThrow(/non resolu/);
  });
  it("caps the number of nics", () => {
    const many = Array.from({ length: 9 }, (_, i) => dev("VirtualVmxnet3", `<key>${5000 + i}</key>`)).join("");
    expect(() => buildReconfigSpec(state({}, many), { kind: "nicAdd", network: "network-12" }, std)).toThrow(/maximal/);
  });
  it("changes the network of a nic in place and removes a nic", () => {
    const x = buildReconfigSpec(state(), { kind: "nicNetwork", key: 4000, network: "dvportgroup-5" }, dvs);
    expect(x).toMatch(
      /^<deviceChange><operation>edit<\/operation><device xsi:type="VirtualVmxnet3"><key>4000<\/key><deviceInfo>/,
    );
    expect(x).toContain('</deviceInfo><backing xsi:type="VirtualEthernetCardDistributedVirtualPortBackingInfo">');
    expect(x).toContain("</backing><connectable>");
    expect(x).toContain("<macAddress>00:50:56:8a:67:8d</macAddress>");
    expect(x).not.toContain("VM Network");
    expect(buildReconfigSpec(state(), { kind: "nicRemove", key: 4000 })).toMatch(
      /^<deviceChange><operation>remove<\/operation>/,
    );
  });
  it("mounts an iso (connected only when running) and ejects", () => {
    const off = buildReconfigSpec(state(), { kind: "cdIso", key: 16000, iso: "[ds] a&b.iso" });
    expect(off).toContain(
      '<backing xsi:type="VirtualCdromIsoBackingInfo"><fileName>[ds] a&amp;b.iso</fileName></backing>',
    );
    expect(off).toContain("<startConnected>true</startConnected>");
    expect(off).toContain("<connected>false</connected>");
    const on = buildReconfigSpec(state({ poweredOn: true }), { kind: "cdIso", key: 16000, iso: "[ds] a.iso" });
    expect(on).toContain(
      "<startConnected>true</startConnected><allowGuestControl>true</allowGuestControl><connected>true</connected>",
    );
    const ej = buildReconfigSpec(state(), { kind: "cdEject", key: 16000 });
    expect(ej).toContain(
      '<backing xsi:type="VirtualCdromRemotePassthroughBackingInfo"><deviceName></deviceName><exclusive>false</exclusive></backing>',
    );
    expect(ej).toContain("<startConnected>false</startConnected>");
  });
});

describe("resolveNetwork", () => {
  const base = (nets: string) => ({
    "runtime.host": "host-9",
    network: nets,
    name: "VM Network",
  });
  const mk = (extra: Record<string, string>, nets: string) => {
    const props = { ...base(nets), ...extra };
    return sess(props);
  };
  const list = (...ids: string[]) =>
    ids.map((i) => `<ManagedObjectReference type="Network">${i}</ManagedObjectReference>`).join("");
  it("resolves a standard network and refuses one the host does not see", async () => {
    expect(await resolveNetwork(mk({}, list("network-12")), "vm-14", "network-12")).toEqual({
      kind: "standard",
      ref: "network-12",
      name: "VM Network",
    });
    await expect(resolveNetwork(mk({}, list("network-13")), "vm-14", "network-12")).rejects.toThrow(/non visible/);
  });
  it("queries the switch with the class given by its MoRef", async () => {
    const asked: string[] = [];
    const s: VimCaller = {
      serviceContent: async () => ({ propertyCollector: "pc" }) as never,
      sessionKey: () => "k",
      call: async (b: string) => {
        asked.push(b);
        const val = (p: string, v: string, attrs = "") =>
          `<propSet><name>${p}</name><val ${NS}${attrs}>${v}</val></propSet>`;
        let out = "";
        if (b.includes("<pathSet>runtime.host</pathSet>")) out = val("runtime.host", "host-9");
        else if (b.includes("<pathSet>network</pathSet>")) out = val("network", list("dvportgroup-5"));
        else if (b.includes("<pathSet>uuid</pathSet>")) out = val("uuid", "50 1a");
        else
          out =
            val("name", "pg") +
            val("key", "dvportgroup-5") +
            val("config.distributedVirtualSwitch", "dvs-1", ' type="VmwareDistributedVirtualSwitch"');
        return parseXml(`<R><returnval><objects><obj type="X">x</obj>${out}</objects></returnval></R>`);
      },
    };
    const r = await resolveNetwork(s, "vm-14", "dvportgroup-5");
    expect(r).toEqual({
      kind: "dvs",
      ref: "dvportgroup-5",
      name: "pg",
      switchUuid: "50 1a",
      portgroupKey: "dvportgroup-5",
    });
    expect(asked.some((b) => b.includes("<type>VmwareDistributedVirtualSwitch</type>"))).toBe(true);
    expect(asked.some((b) => b.includes("<type>DistributedVirtualSwitch</type>"))).toBe(false);
  });
});

describe("buildCreateSpec by guest family", () => {
  const base = {
    name: "vm",
    guestId: "debian12_64Guest",
    datastoreName: "ds",
    cpus: 2,
    coresPerSocket: 1,
    memoryMB: 2048,
    diskGB: 10,
    net: { kind: "standard", ref: "network-12", name: "VM Network" } as const,
  };
  it("keeps PVSCSI and vmxnet3 for Linux", () => {
    const b = buildCreateSpec(base);
    expect(b).toContain(
      `<device xsi:type="ParaVirtualSCSIController"><key>-100</key><busNumber>0</busNumber><sharedBus>noSharing</sharedBus>`,
    );
    expect(b).toContain(`xsi:type="VirtualVmxnet3"><key>-104</key>`);
  });
  it("follows the measured table when the descriptor is missing", () => {
    const b = buildCreateSpec({ ...base, guestId: "windows9_64Guest" });
    expect(b).toContain(
      `<device xsi:type="VirtualLsiLogicSASController"><key>-100</key><busNumber>0</busNumber><sharedBus>noSharing</sharedBus>`,
    );
    expect(b).toContain(`xsi:type="VirtualE1000e"><key>-104</key>`);
    const w = buildCreateSpec({ ...base, guestId: "windows2019srvNext_64Guest" });
    expect(w).toContain(`xsi:type="ParaVirtualSCSIController"`);
    expect(w).toContain(`xsi:type="VirtualVmxnet3"`);
    expect(buildCreateSpec({ ...base, guestId: "otherGuest64" })).toContain(`xsi:type="VirtualLsiLogicController"`);
  });
  it("uses the vCenter recommendation when supported, the table otherwise", () => {
    const b = buildCreateSpec({ ...base, devices: { scsi: "VirtualLsiLogicSASController", nic: "VirtualE1000" } });
    expect(b).toContain(`xsi:type="VirtualLsiLogicSASController"`);
    expect(b).toContain(`xsi:type="VirtualE1000"><key>-104</key>`);
    expect(guestDevicesOf("debian12_64Guest", { scsi: "VirtualBusLogicController" as never })).toEqual({
      scsi: "ParaVirtualSCSIController",
      nic: "VirtualVmxnet3",
    });
  });
  it("parses the guestOSDescriptor list of QueryConfigOption", () => {
    const t = parseGuestDescriptors(parseXml(QUERY_CONFIG_OPTION));
    expect(t.get("windows9_64Guest")).toEqual({ scsi: "VirtualLsiLogicSASController", nic: "VirtualE1000e" });
    expect(t.get("windows2022srvNext_64Guest")).toEqual({ scsi: "ParaVirtualSCSIController", nic: "VirtualVmxnet3" });
    expect(t.get("otherGuest64")).toEqual({ scsi: "VirtualLsiLogicController", nic: "VirtualE1000e" });
    expect(t.size).toBe(MEASURED.length);
  });
  it("measured recommendations equal the fallback table", () => {
    for (const [id, scsi, nic] of MEASURED) expect(FALLBACK_GUEST_DEVICES[id]).toEqual({ scsi, nic });
  });
});

describe("runtime.question", () => {
  const props = {
    "runtime.powerState": "poweredOn",
    "config.template": "false",
    "config.hardware.numCPU": "2",
    "config.hardware.numCoresPerSocket": "2",
    "config.hardware.memoryMB": "2048",
    "config.cpuHotAddEnabled": "false",
    "config.memoryHotAddEnabled": "false",
    "config.hardware.device": DEVICES,
  };
  const q =
    `<id>7</id><text>The guest has locked the CD-ROM door</text><choice><choiceInfo><key>0</key><label>Cancel</label></choiceInfo>` +
    `<choiceInfo><key>1</key><label>Yes</label></choiceInfo><defaultIndex>0</defaultIndex></choice>`;
  it("is read with the hardware", async () => {
    const hw = await readVmHardware(sess({ ...props, "runtime.question": q }), "vm-14");
    expect(hw.question).toEqual({ id: "7", text: "The guest has locked the CD-ROM door", choices: ["Cancel", "Yes"] });
  });
  it("is absent without a question", async () => {
    expect((await readVmHardware(sess(props), "vm-14")).question).toBeUndefined();
  });
});
