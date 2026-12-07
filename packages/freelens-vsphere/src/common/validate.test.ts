import { describe, expect, it } from "vitest";
import { ACTION_PRIVILEGE, CONFIRM_ACTIONS, type VsObject } from "./types";
import {
  hostActionsFor,
  isAddress,
  isHostAction,
  isMoRef,
  isPort,
  isTaskRef,
  isUsername,
  isVmAction,
  vmActionsFor,
} from "./validate";

const vm = (o: Partial<VsObject>): VsObject => ({ id: "vm-1", kind: "vm", name: "x", ...o });

describe("isUsername", () => {
  it.each(["administrator@vsphere.local", "DOMAINE\\jdupont", "j.dupont@corp.example"])("accepts %s", (s) => {
    expect(isUsername(s)).toBe(true);
  });
  it.each(["jdupont", "a b@x", "a@b@c", "D\\", "", "@x", 42])("rejects %s", (s) => {
    expect(isUsername(s)).toBe(false);
  });
});

describe("isMoRef", () => {
  it.each(["vm-14", "group-v4", "domain-s10", "resgroup-11"])("accepts %s", (s) => {
    expect(isMoRef(s)).toBe(true);
  });
  it.each(["vm-", "../x", "VM-1", "", `vm-${"1".repeat(40)}`, 3])("rejects %s", (s) => {
    expect(isMoRef(s)).toBe(false);
  });
});

describe("isTaskRef", () => {
  it("accepts task and session task refs", () => {
    expect(isTaskRef("task-123")).toBe(true);
    expect(isTaskRef("session[52ab-1c]52cd-9f")).toBe(true);
  });
  it("rejects others", () => {
    expect(isTaskRef("task-")).toBe(false);
    expect(isTaskRef("vm-1")).toBe(false);
    expect(isTaskRef("session[x]y")).toBe(false);
  });
});

describe("isPort / isAddress", () => {
  it("ports", () => {
    expect(isPort(443)).toBe(true);
    expect(isPort(0)).toBe(false);
    expect(isPort(65536)).toBe(false);
    expect(isPort("443")).toBe(false);
  });
  it.each(["vcenter.home.lan", "vc01", "10.0.0.5", "::1", "fe80::1:2"])("accepts %s", (s) => {
    expect(isAddress(s)).toBe(true);
  });
  it.each(["", "-a.b", "a-.b", "a b", "a..b", "999.1.1.1", "a/b", `${"a".repeat(64)}.x`, `${"a.".repeat(130)}a`])(
    "rejects %s",
    (s) => {
      expect(isAddress(s)).toBe(false);
    },
  );
});

describe("actions", () => {
  it("type guards", () => {
    expect(isVmAction("powerOn")).toBe(true);
    expect(isVmAction("enterMaintenance")).toBe(false);
    expect(isHostAction("exitMaintenance")).toBe(true);
    expect(isHostAction("reset")).toBe(false);
  });
  it("CONFIRM_ACTIONS", () => {
    expect(CONFIRM_ACTIONS.has("powerOn")).toBe(false);
    expect(CONFIRM_ACTIONS.has("exitMaintenance")).toBe(false);
    for (const a of ["powerOff", "suspend", "reset", "shutdownGuest", "rebootGuest", "enterMaintenance"] as const) {
      expect(CONFIRM_ACTIONS.has(a)).toBe(true);
    }
  });
  it("ACTION_PRIVILEGE", () => {
    expect(ACTION_PRIVILEGE.shutdownGuest).toBe("VirtualMachine.Interact.PowerOff");
    expect(ACTION_PRIVILEGE.rebootGuest).toBe("VirtualMachine.Interact.Reset");
    expect(ACTION_PRIVILEGE.exitMaintenance).toBe("Host.Config.Maintenance");
  });
  it("vmActionsFor", () => {
    expect(vmActionsFor(vm({ powerState: "poweredOn", toolsStatus: "guestToolsRunning" }))).toEqual([
      "shutdownGuest",
      "rebootGuest",
      "suspend",
      "reset",
      "powerOff",
    ]);
    expect(vmActionsFor(vm({ powerState: "poweredOn", toolsStatus: "guestToolsNotRunning" }))).toEqual([
      "suspend",
      "reset",
      "powerOff",
    ]);
    expect(vmActionsFor(vm({ powerState: "poweredOff" }))).toEqual(["powerOn"]);
    expect(vmActionsFor(vm({ powerState: "suspended" }))).toEqual(["powerOn"]);
    expect(vmActionsFor(vm({ powerState: "poweredOff", template: true }))).toEqual([]);
    expect(vmActionsFor(vm({}))).toEqual([]);
    expect(vmActionsFor(vm({ kind: "host", powerState: "poweredOn" }))).toEqual([]);
  });
  it("hostActionsFor", () => {
    expect(hostActionsFor(vm({ kind: "host", maintenance: true }))).toEqual(["exitMaintenance"]);
    expect(hostActionsFor(vm({ kind: "host" }))).toEqual(["enterMaintenance"]);
    expect(hostActionsFor(vm({ kind: "vm" }))).toEqual([]);
  });
});

describe("isDsSegment", () => {
  it("accepts a plain name and refuses slash, dot names, control characters, edge spaces and long names", async () => {
    const { isDsSegment } = await import("./validate");
    expect(isDsSegment("ISO 2026")).toBe(true);
    for (const bad of ["", ".", "..", "a/b", "a\\b", " a", "a ", "a\u0000b", "a\u0085b", "\ud800", "x".repeat(256), 3])
      expect(isDsSegment(bad)).toBe(false);
    expect(isDsSegment("x".repeat(255))).toBe(true);
  });
});
