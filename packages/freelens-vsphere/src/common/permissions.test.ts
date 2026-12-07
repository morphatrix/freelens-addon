import { describe, expect, it } from "vitest";
import { canModifyPermissions, isServiceAccount, losesOwnAccess, principalParts, sameAccount } from "./permissions";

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
  it("detects the loss of the right to change permissions", () => {
    expect(canModifyPermissions(admin)).toBe(true);
    expect(canModifyPermissions(custom)).toBe(true);
    expect(canModifyPermissions(ro)).toBe(false);
    expect(losesOwnAccess("jdoe@corp.local", "CORP\\jdoe", false, admin, ro)).toBe(true);
    expect(losesOwnAccess("jdoe@corp.local", "CORP\\jdoe", false, admin, undefined)).toBe(true);
    expect(losesOwnAccess("jdoe@corp.local", "CORP\\jdoe", false, admin, custom)).toBe(false);
    expect(losesOwnAccess("jdoe@corp.local", "CORP\\jdoe", false, ro, undefined)).toBe(false);
    expect(losesOwnAccess("jdoe@corp.local", "CORP\\jdoe", true, admin, undefined)).toBe(false);
    expect(losesOwnAccess(undefined, "CORP\\jdoe", false, admin, undefined)).toBe(false);
  });
});
