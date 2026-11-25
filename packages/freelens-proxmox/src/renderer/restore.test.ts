import { describe, expect, it } from "vitest";
import { restoreCheck, restoreConflict } from "./restore";

const existing = new Set([101, 102]);

describe("restoreCheck", () => {
  it("accepts a free target whatever was typed", () => {
    expect(restoreCheck({ target: 200, existing, typed: "" })).toEqual({ force: false, ok: true });
    expect(restoreCheck({ target: 200, existing, typed: "abc" })).toEqual({ force: false, ok: true });
  });

  it("requires the vmid to be typed for an existing target", () => {
    expect(restoreCheck({ target: 101, existing, typed: "" })).toEqual({ force: true, ok: false });
  });

  it("accepts the typed vmid, spaces ignored", () => {
    expect(restoreCheck({ target: 101, existing, typed: " 101 " })).toEqual({ force: true, ok: true });
  });

  it("refuses a partial or different vmid", () => {
    expect(restoreCheck({ target: 101, existing, typed: "10" }).ok).toBe(false);
    expect(restoreCheck({ target: 101, existing, typed: "102" }).ok).toBe(false);
  });
});

describe("restoreConflict", () => {
  const guests = [
    { vmid: 101, type: "qemu", node: "pve" },
    { vmid: 102, type: "lxc", node: "pve" },
    { vmid: 103, type: "qemu", node: "pve2" },
  ];

  it("allows a free target and a same-type same-node target", () => {
    expect(restoreConflict({ target: 200, kind: "qemu", node: "pve", guests })).toBeNull();
    expect(restoreConflict({ target: 101, kind: "qemu", node: "pve", guests })).toBeNull();
  });

  it("blocks a target of another type", () => {
    expect(restoreConflict({ target: 102, kind: "qemu", node: "pve", guests })).toEqual({ type: "lxc", node: "pve" });
  });

  it("blocks a target on another node", () => {
    expect(restoreConflict({ target: 103, kind: "qemu", node: "pve", guests })).toEqual({ type: "qemu", node: "pve2" });
  });
});
