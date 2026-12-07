import { describe, expect, it } from "vitest";
import { parseObjects } from "./inventory";
import { parseXml } from "./xml";

const obj = (type: string, id: string, status: string) =>
  `<objects><obj type="${type}">${id}</obj><propSet><name>name</name><val>n-${id}</val></propSet><propSet><name>overallStatus</name><val>${status}</val></propSet></objects>`;

describe("overallStatus", () => {
  it("is read for hosts and datastores only", () => {
    const root = parseXml(
      `<R><returnval>${obj("HostSystem", "host-1", "red")}${obj("Datastore", "datastore-2", "yellow")}${obj("Folder", "group-v3", "green")}</returnval></R>`,
    );
    const rv = root.children.find((c) => c.name === "returnval");
    const list = parseObjects(rv?.children.filter((c) => c.name === "objects") ?? []);
    expect(list.map((o) => o.overallStatus)).toEqual(["red", "yellow", undefined]);
  });
});
