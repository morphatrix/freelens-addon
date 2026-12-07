import { describe, expect, it } from "vitest";
import {
  canModifyPermissions,
  isServiceAccount,
  lockoutRisk,
  principalParts,
  roleLosesAdmin,
  sameAccount,
} from "./permissions";

const admin = { id: -1, privileges: [] };
const ro = { id: -2, privileges: ["System.Read"] };
const custom = { id: 7, privileges: ["Authorization.ModifyPermissions"] };

describe("permissions helpers", () => {
  it("recognizes service accounts", () => {
    expect(isServiceAccount("VSPHERE.LOCAL\\vpxd-87dee64f-9b2d-4cec-a817-c5268a254e68")).toBe(true);
    expect(isServiceAccount("VSPHERE.LOCAL\\Administrator")).toBe(false);
    expect(isServiceAccount("CORP\\svc-87dee64f-9b2d-4cec-a817-c5268a254e68")).toBe(false);
  });
  it("compares accounts across notations", () => {
    expect(principalParts("CORP\\JDoe")).toEqual({ name: "jdoe", domain: "corp" });
    expect(sameAccount("CORP\\jdoe", "JDOE@corp.local")).toBe(true);
    expect(sameAccount("VSPHERE.LOCAL\\Administrator", "administrator@vsphere.local")).toBe(true);
    expect(sameAccount("CORP\\jdoe", "jdoe@other.local")).toBe(false);
    expect(sameAccount("CORP\\jdoe", "bob@corp.local")).toBe(false);
  });
  it("matches on the name alone in loose mode", () => {
    expect(sameAccount("jdoe@example.com", "CORP\\jdoe")).toBe(false);
    expect(sameAccount("jdoe@example.com", "CORP\\jdoe", true)).toBe(true);
  });
  it("fails closed on the own account, whatever the permission held today", () => {
    const base = {
      self: "jdoe@corp.local",
      principal: "CORP\\jdoe",
      group: false,
      entity: "group-d1",
      root: "group-d1",
      next: ro,
    };
    expect(canModifyPermissions(admin)).toBe(true);
    expect(canModifyPermissions(custom)).toBe(true);
    expect(canModifyPermissions(ro)).toBe(false);
    expect(lockoutRisk({ ...base, current: undefined })).toBe("self");
    expect(lockoutRisk({ ...base, current: { propagate: true, role: admin }, next: undefined })).toBe("self");
    expect(lockoutRisk({ ...base, principal: "jdoe@example.com", current: undefined })).toBe("self");
    expect(lockoutRisk({ ...base, current: undefined, next: custom })).toBeUndefined();
    expect(lockoutRisk({ ...base, principal: "CORP\\bob", current: undefined })).toBeUndefined();
    expect(lockoutRisk({ ...base, self: undefined, current: undefined })).toBe("self");
    expect(lockoutRisk({ ...base, self: ["x@corp.local", "CORP\\jdoe"], current: undefined })).toBe("self");
    expect(lockoutRisk({ ...base, self: ["x@corp.local", undefined], current: undefined })).toBeUndefined();
  });
  it("flags propagation turned off on the root only", () => {
    const base = { self: "jdoe@corp.local", principal: "CORP\\jdoe", group: false, root: "group-d1", next: admin };
    const current = { propagate: true, role: admin };
    expect(lockoutRisk({ ...base, entity: "group-d1", current, nextPropagate: false })).toBe("self");
    expect(lockoutRisk({ ...base, entity: "group-d1", current, nextPropagate: true })).toBeUndefined();
    expect(lockoutRisk({ ...base, entity: "datacenter-2", current, nextPropagate: false })).toBeUndefined();
  });
  it("warns softly on a group that carries the right on the root or a datacenter", () => {
    const base = { self: "jdoe@corp.local", principal: "CORP\\admins", group: true, root: "group-d1", next: ro };
    const current = { propagate: true, role: admin };
    expect(lockoutRisk({ ...base, entity: "group-d1", current })).toBe("group");
    expect(lockoutRisk({ ...base, entity: "datacenter-2", current, next: undefined })).toBe("group");
    expect(lockoutRisk({ ...base, entity: "vm-5", current })).toBeUndefined();
    expect(lockoutRisk({ ...base, entity: "group-d1", current: { propagate: true, role: ro } })).toBeUndefined();
    expect(lockoutRisk({ ...base, entity: "group-d1", current, next: custom })).toBeUndefined();
  });
});

describe("roleLosesAdmin", () => {
  const cur = { privileges: ["Authorization.ModifyPermissions", "Alarm.Create"] };
  it("is true when a held admin privilege is dropped", () => {
    expect(roleLosesAdmin(cur, ["Alarm.Create"])).toBe(true);
  });
  it("is false when kept, or never held", () => {
    expect(roleLosesAdmin(cur, ["Authorization.ModifyPermissions"])).toBe(false);
    expect(roleLosesAdmin({ privileges: ["Alarm.Create"] }, [])).toBe(false);
  });
});
