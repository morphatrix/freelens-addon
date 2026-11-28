import { describe, expect, it } from "vitest";
import { parseAplinfo, parseContent } from "./storage-content";

describe("parseContent", () => {
  it("parses the local-lvm listing", () => {
    const raw = [
      { volid: "local-lvm:vm-101-disk-0", content: "images", vmid: 101, size: 34359738368, format: "raw" },
      { volid: "local-lvm:vm-100-disk-0", content: "images", vmid: 100, size: 8589934592, format: "raw" },
      { volid: "local-lvm:vm-101-cloudinit", content: "images", vmid: 101, size: 4194304, format: "raw" },
    ];
    const items = parseContent(raw);
    expect(items.map((i) => i.volid)).toEqual([
      "local-lvm:vm-100-disk-0",
      "local-lvm:vm-101-cloudinit",
      "local-lvm:vm-101-disk-0",
    ]);
    expect(items.every((i) => i.content === "images" && i.vmid !== undefined && !i.protected)).toBe(true);
  });

  it("sorts by content first and ignores junk", () => {
    const items = parseContent([
      { volid: "local:vztmpl/a.tar.zst", content: "vztmpl", protected: 1 },
      { volid: "local:iso/z.iso", content: "iso" },
      { content: "iso" },
      null,
    ]);
    expect(items.map((i) => i.content)).toEqual(["iso", "vztmpl"]);
    expect(items[1]?.protected).toBe(true);
    expect(parseContent("x")).toEqual([]);
  });
});

describe("parseAplinfo", () => {
  it("keeps the template fields and drops entries without name", () => {
    const out = parseAplinfo([
      {
        template: "b.tar.zst",
        package: "b",
        os: "debian-12",
        version: "1",
        headline: "h",
        description: "d",
        section: "system",
        type: "lxc",
        extra: 1,
      },
      { template: "a.tar.zst" },
      { package: "x" },
    ]);
    expect(out.map((e) => e.template)).toEqual(["a.tar.zst", "b.tar.zst"]);
    expect(out[1]).toEqual({
      template: "b.tar.zst",
      package: "b",
      os: "debian-12",
      version: "1",
      headline: "h",
      description: "d",
      section: "system",
      type: "lxc",
    });
    expect(out[0]?.os).toBe("");
  });
});
