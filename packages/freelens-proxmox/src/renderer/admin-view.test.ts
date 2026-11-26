import { describe, expect, it } from "vitest";
import { aclRows, dateFromExpire, expireFromDate, isSelfPrincipal } from "./admin-view";

describe("isSelfPrincipal", () => {
  it("matches the user and the token of the host", () => {
    expect(isSelfPrincipal("freelens@pve!app", "freelens@pve")).toBe(true);
    expect(isSelfPrincipal("freelens@pve!app", "freelens@pve!app")).toBe(true);
  });
  it("refuses other principals", () => {
    expect(isSelfPrincipal("freelens@pve!app", "claude-vm@pve")).toBe(false);
    expect(isSelfPrincipal("freelens@pve!app", "freelens@pve!other")).toBe(false);
    expect(isSelfPrincipal("", "")).toBe(false);
  });
});

describe("aclRows", () => {
  it("sorts / before /vms/101", () => {
    const rows = aclRows([
      { path: "/vms/101", type: "user", ugid: "a@pve", roleid: "PVEVMUser", propagate: true },
      { path: "/", type: "group", ugid: "adm", roleid: "Administrator", propagate: true },
    ]);
    expect(rows.map((r) => r.path)).toEqual(["/", "/vms/101"]);
    expect(rows[0]?.principal).toBe("@adm");
  });
});

describe("expire", () => {
  it("round trips and flags malformed input", () => {
    expect(expireFromDate("")).toBeUndefined();
    expect(Number.isNaN(expireFromDate("12/01"))).toBe(true);
    const e = expireFromDate("2027-01-31");
    expect(dateFromExpire(e)).toBe("2027-01-31");
  });
});
