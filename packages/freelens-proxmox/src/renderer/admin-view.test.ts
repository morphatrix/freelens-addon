import { describe, expect, it } from "vitest";
import {
  aclEntryIsSelf,
  aclRows,
  aclSelfWarning,
  dateFromExpire,
  expireFromDate,
  expireToSend,
  groupHasSelf,
  groupsToSend,
  isSelfPrincipal,
  roleUsedBySelf,
} from "./admin-view";

import type { AclEntry, PveGroup } from "../common/admin/access";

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

const H = "freelens@pve!app";
const groups: PveGroup[] = [
  { groupid: "adm", members: ["freelens@pve"] },
  { groupid: "other", members: ["x@pve"] },
];
const ent = (type: AclEntry["type"], ugid: string, roleid = "R"): AclEntry => ({
  path: "/",
  type,
  ugid,
  roleid,
  propagate: true,
});

describe("self protection helpers", () => {
  it("detects a group holding the connection user", () => {
    expect(groupHasSelf(H, ["freelens@pve"])).toBe(true);
    expect(groupHasSelf(H, ["x@pve"])).toBe(false);
  });
  it("detects ACL rows of the user, the token or a group of the user", () => {
    expect(aclEntryIsSelf(H, ent("user", "freelens@pve"), groups)).toBe(true);
    expect(aclEntryIsSelf(H, ent("token", H), groups)).toBe(true);
    expect(aclEntryIsSelf(H, ent("group", "adm"), groups)).toBe(true);
    expect(aclEntryIsSelf(H, ent("group", "other"), groups)).toBe(false);
    expect(aclEntryIsSelf(H, ent("user", "x@pve"), groups)).toBe(false);
  });
  it("detects a role used by the connection", () => {
    const acl = [ent("group", "adm", "Custom"), ent("user", "x@pve", "Other")];
    expect(roleUsedBySelf(H, "Custom", acl, groups)).toBe(true);
    expect(roleUsedBySelf(H, "Other", acl, groups)).toBe(false);
  });
});

describe("expireToSend", () => {
  it("does not send an untouched expiry", () => {
    expect(expireToSend("2027-01-31", "2027-01-31", false)).toBeUndefined();
  });
  it("sends the new date, or 0 to clear on an edit", () => {
    expect(expireToSend("", "2027-01-31", false)).toBe(expireFromDate("2027-01-31"));
    expect(expireToSend("2027-01-31", "", false)).toBe(0);
    expect(expireToSend("2027-01-31", "", true)).toBeUndefined();
  });
});

describe("aclSelfWarning", () => {
  it("warns for the user, the token and a group of the connection", () => {
    expect(aclSelfWarning(H, "user", "freelens@pve", groups)).toMatch(/remplace/);
    expect(aclSelfWarning(H, "token", H, groups)).toMatch(/remplace/);
    expect(aclSelfWarning(H, "group", "adm", groups)).toMatch(/remplace/);
  });
  it("is silent for another principal", () => {
    expect(aclSelfWarning(H, "user", "x@pve", groups)).toBeNull();
    expect(aclSelfWarning(H, "group", "other", groups)).toBeNull();
  });
});

describe("groupsToSend", () => {
  it("sends nothing on a create without groups", () => {
    expect(groupsToSend("", "", true)).toBeUndefined();
  });
  it("sends the list on a create with groups", () => {
    expect(groupsToSend("", "a, b", true)).toEqual(["a", "b"]);
  });
  it("sends nothing on an edit that did not touch the field", () => {
    expect(groupsToSend("a,b", "a,b", false)).toBeUndefined();
  });
  it("sends the list, possibly empty, on an edit that changed it", () => {
    expect(groupsToSend("a,b", "a", false)).toEqual(["a"]);
    expect(groupsToSend("a", "", false)).toEqual([]);
  });
});
