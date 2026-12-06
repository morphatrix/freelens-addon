import { describe, expect, it } from "vitest";
import { parseXml } from "../../common/xml";
import { fetchSnapshots, MAX_SNAPSHOT_DEPTH, MAX_SNAPSHOT_NODES, parseSnapshotInfo, snapshotIds } from "./snapshots";

import type { VimCaller } from "./inventory";

const tree = (id: number, name: string, state: string, kids = "", quiesced = "false") =>
  `<rootSnapshotList><snapshot type="VirtualMachineSnapshot">snapshot-${id}</snapshot><vm type="VirtualMachine">vm-1</vm>` +
  `<name>${name}</name><description>d ${id}</description><id>${id}</id><createTime>2026-12-06T10:00:00Z</createTime>` +
  `<state>${state}</state><quiesced>${quiesced}</quiesced><backupManifest></backupManifest><replaySupported>false</replaySupported>${kids}</rootSnapshotList>`;
const kid = (s: string) => s.replaceAll("rootSnapshotList", "childSnapshotList");

const info = (inner: string) => parseXml(`<val xsi:type="VirtualMachineSnapshotInfo">${inner}</val>`);

describe("parseSnapshotInfo", () => {
  it("returns no root without a snapshot property", () => {
    expect(parseSnapshotInfo(undefined)).toEqual({ roots: [] });
    expect(parseSnapshotInfo(info(""))).toEqual({ roots: [] });
  });

  it("parses a two level tree and the current snapshot", () => {
    const xml =
      `<currentSnapshot type="VirtualMachineSnapshot">snapshot-2</currentSnapshot>` +
      tree(1, "base &amp; co", "poweredOff", kid(tree(2, "child", "poweredOn", "", "true")));
    const r = parseSnapshotInfo(info(xml));
    expect(r.current).toBe("snapshot-2");
    expect(r.roots).toHaveLength(1);
    expect(r.roots[0]).toMatchObject({
      id: "snapshot-1",
      name: "base & co",
      description: "d 1",
      createTime: "2026-12-06T10:00:00Z",
      state: "poweredOff",
      quiesced: false,
      memory: false,
    });
    expect(r.roots[0]?.children[0]).toMatchObject({
      id: "snapshot-2",
      state: "poweredOn",
      memory: true,
      quiesced: true,
    });
    expect([...snapshotIds(r.roots)]).toEqual(expect.arrayContaining(["snapshot-1", "snapshot-2"]));
  });

  it("skips nodes with an invalid MoRef and ignores a bad current", () => {
    const xml =
      `<currentSnapshot type="VirtualMachineSnapshot">vm-9</currentSnapshot>` +
      tree(1, "a", "poweredOff").replace("snapshot-1", "evil");
    expect(parseSnapshotInfo(info(xml))).toEqual({ roots: [] });
  });

  it("bounds the depth", () => {
    let inner = "";
    for (let i = MAX_SNAPSHOT_DEPTH + 5; i >= 1; i--) inner = tree(i, `n${i}`, "poweredOff", kid(inner));
    let depth = 0;
    for (let n = parseSnapshotInfo(info(inner)).roots[0]; n; n = n.children[0]) depth++;
    expect(depth).toBe(MAX_SNAPSHOT_DEPTH);
  });

  it("bounds the node count", () => {
    const xml = Array.from({ length: MAX_SNAPSHOT_NODES + 50 }, (_, i) => tree(i + 1, "n", "poweredOff")).join("");
    expect(parseSnapshotInfo(info(xml)).roots).toHaveLength(MAX_SNAPSHOT_NODES);
  });
});

describe("fetchSnapshots", () => {
  const caller = (xml: string, bodies: string[]): VimCaller =>
    ({
      serviceContent: async () => ({ propertyCollector: "pc" }),
      sessionKey: () => "k",
      call: async (b: string) => {
        bodies.push(b);
        return parseXml(xml);
      },
    }) as unknown as VimCaller;

  it("reads snapshot and consolidationNeeded of the VM", async () => {
    const bodies: string[] = [];
    const xml =
      `<RetrievePropertiesExResponse><returnval><objects><obj type="VirtualMachine">vm-1</obj>` +
      `<propSet><name>runtime.consolidationNeeded</name><val xsi:type="xsd:boolean">true</val></propSet>` +
      `<propSet><name>snapshot</name><val xsi:type="VirtualMachineSnapshotInfo">${tree(1, "a", "poweredOff")}</val></propSet>` +
      `</objects></returnval></RetrievePropertiesExResponse>`;
    const r = await fetchSnapshots(caller(xml, bodies), "vm-1");
    expect(r.consolidationNeeded).toBe(true);
    expect(r.roots.map((x) => x.id)).toEqual(["snapshot-1"]);
    expect(bodies[0]).toContain("<pathSet>snapshot</pathSet>");
    expect(bodies[0]).toContain(`<obj type="VirtualMachine">vm-1</obj>`);
  });

  it("answers an empty tree when the VM has no snapshot", async () => {
    const xml = `<RetrievePropertiesExResponse><returnval><objects><obj type="VirtualMachine">vm-1</obj><propSet><name>runtime.consolidationNeeded</name><val xsi:type="xsd:boolean">false</val></propSet></objects></returnval></RetrievePropertiesExResponse>`;
    expect(await fetchSnapshots(caller(xml, []), "vm-1")).toEqual({ roots: [], consolidationNeeded: false });
  });
});
