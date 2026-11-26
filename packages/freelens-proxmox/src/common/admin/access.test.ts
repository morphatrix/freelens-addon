import { describe, expect, it } from "vitest";
import {
  type AdminState,
  hostIsAdmin,
  isAclPath,
  isGroupId,
  isRoleId,
  isTokenName,
  isUserId,
  parseAcl,
  parseGroups,
  parseRoles,
  parseTokens,
  parseUsers,
  withAcl,
  withRole,
  withToken,
} from "./access";

const ACL = [
  { path: "/", type: "token", ugid: "freelens@pve!app", roleid: "Administrator", propagate: 1 },
  { path: "/vms", type: "user", ugid: "claude-mcp@pve", roleid: "PVEVMAdmin", propagate: 1 },
  { path: "/vms", type: "user", ugid: "claude-mcp@pve", roleid: "PVEAuditor", propagate: 1 },
  { path: "/vms/101", type: "user", ugid: "claude-vm@pve", roleid: "PVEVMAdmin", propagate: 0 },
];

describe("parseAcl", () => {
  it("keeps the four measured entries, the host token as type token", () => {
    const acl = parseAcl(ACL);
    expect(acl).toHaveLength(4);
    expect(acl[0]).toEqual({
      path: "/",
      type: "token",
      ugid: "freelens@pve!app",
      roleid: "Administrator",
      propagate: true,
    });
    expect(acl[3]?.propagate).toBe(false);
  });
  it("drops malformed entries and non arrays", () => {
    expect(parseAcl(null)).toEqual([]);
    expect(parseAcl([{ path: "/", type: "other", ugid: "x", roleid: "r" }, 3])).toEqual([]);
  });
});

describe("parseUsers", () => {
  it("reads flags, groups and token ids", () => {
    const [u] = parseUsers([
      {
        userid: "freelens@pve",
        enable: 1,
        expire: 0,
        groups: "a,b",
        tokens: [{ tokenid: "app", privsep: 0 }],
        email: "x@y.z",
      },
    ]);
    expect(u).toEqual({ userid: "freelens@pve", enable: true, groups: ["a", "b"], tokens: ["app"], email: "x@y.z" });
  });
  it("enable 0 and expire", () => {
    const [u] = parseUsers([{ userid: "a@pve", enable: 0, expire: 100 }]);
    expect(u).toMatchObject({ enable: false, expire: 100, groups: [] });
  });
});

describe("parseGroups, parseRoles, parseTokens", () => {
  it("groups members", () => {
    expect(parseGroups([{ groupid: "g", comment: "c", users: "a@pve,b@pve" }])).toEqual([
      { groupid: "g", comment: "c", members: ["a@pve", "b@pve"] },
    ]);
  });
  it("roles privs and special", () => {
    expect(
      parseRoles([
        { roleid: "PVEAdmin", privs: "VM.Audit,Sys.Audit", special: 1 },
        { roleid: "mine", privs: "" },
      ]),
    ).toEqual([
      { roleid: "PVEAdmin", privs: ["VM.Audit", "Sys.Audit"], special: true },
      { roleid: "mine", privs: [], special: false },
    ]);
  });
  it("tokens", () => {
    expect(parseTokens([{ tokenid: "app", privsep: 1, expire: 5, comment: "c" }])).toEqual([
      { tokenid: "app", comment: "c", expire: 5, privsep: true },
    ]);
  });
});

describe("validators", () => {
  it("accepts and refuses", () => {
    expect(isUserId("freelens@pve")).toBe(true);
    expect(isUserId("a b@pve")).toBe(false);
    expect(isGroupId("g1")).toBe(true);
    expect(isGroupId("-g")).toBe(false);
    expect(isRoleId("PVEAdmin")).toBe(true);
    expect(isRoleId("a/b")).toBe(false);
    expect(isTokenName("app")).toBe(true);
    expect(isTokenName("1app")).toBe(false);
    expect(isAclPath("/vms/101")).toBe(true);
    expect(isAclPath("vms")).toBe(false);
    expect(isAclPath("/a;b")).toBe(false);
  });
});

describe("hostIsAdmin", () => {
  const TID = "freelens@pve!app";
  const base = (privsep: boolean): AdminState => ({
    users: [{ userid: "freelens@pve", enable: true, groups: ["ops"] }],
    tokens: [{ tokenid: "app", privsep }],
    roles: [
      { roleid: "Administrator", privs: ["Permissions.Modify", "Sys.Modify"], special: true },
      { roleid: "full", privs: ["Permissions.Modify", "Sys.Modify"], special: false },
    ],
    acl: [
      { path: "/", type: "user", ugid: "freelens@pve", roleid: "Administrator", propagate: true },
      { path: "/", type: "token", ugid: TID, roleid: "Administrator", propagate: true },
    ],
  });
  it("privsep 0 needs the user, privsep 1 also the token", () => {
    expect(hostIsAdmin(base(false), TID)).toBe(true);
    expect(hostIsAdmin(base(true), TID)).toBe(true);
    const noTokenAcl = { ...base(true), acl: base(true).acl.slice(0, 1) };
    expect(hostIsAdmin(noTokenAcl, TID)).toBe(false);
    expect(hostIsAdmin({ ...noTokenAcl, tokens: [{ tokenid: "app", privsep: false }] }, TID)).toBe(true);
  });
  it("group ACL counts for the user, expired or disabled does not", () => {
    const s = base(false);
    const viaGroup = {
      ...s,
      acl: [{ path: "/", type: "group" as const, ugid: "ops", roleid: "full", propagate: true }],
    };
    expect(hostIsAdmin(viaGroup, TID)).toBe(true);
    expect(hostIsAdmin({ ...s, users: [{ ...s.users[0]!, enable: false }] }, TID)).toBe(false);
    expect(hostIsAdmin({ ...s, tokens: [{ tokenid: "app", privsep: false, expire: 10 }] }, TID, 100)).toBe(false);
  });
  it("simulations: privsep switch, non propagating rewrite, role strip", () => {
    const s = { ...base(false), acl: base(false).acl.slice(0, 1) };
    expect(hostIsAdmin(withToken(s, TID, { privsep: true }, "freelens@pve"), TID)).toBe(false);
    const b = base(true);
    const rewritten = withAcl(b, {
      path: "/",
      roles: ["Administrator"],
      tokens: [TID],
      propagate: false,
      delete: false,
    });
    expect(hostIsAdmin(rewritten, TID)).toBe(false);
    const viaRole = {
      ...b,
      acl: [{ path: "/", type: "user" as const, ugid: "freelens@pve", roleid: "full", propagate: true }, b.acl[1]!],
    };
    expect(hostIsAdmin(viaRole, TID)).toBe(true);
    expect(hostIsAdmin(withRole(viaRole, "full", ["Sys.Modify"]), TID)).toBe(false);
  });
  it("NoAccess on / for the token, the user or a group removes admin rights", () => {
    const b = base(true);
    const noAccess = (type: "user" | "group" | "token", ugid: string) => ({
      path: "/",
      type,
      ugid,
      roleid: "NoAccess",
      propagate: true,
    });
    expect(hostIsAdmin({ ...b, acl: [...b.acl, noAccess("token", TID)] }, TID)).toBe(false);
    expect(hostIsAdmin({ ...b, acl: [...b.acl, noAccess("user", "freelens@pve")] }, TID)).toBe(false);
    expect(hostIsAdmin({ ...b, acl: [...b.acl, noAccess("group", "ops")] }, TID)).toBe(false);
    expect(hostIsAdmin({ ...b, acl: [...b.acl, noAccess("group", "other")] }, TID)).toBe(true);
    const added = withAcl(b, {
      path: "/",
      roles: ["NoAccess"],
      users: ["freelens@pve"],
      propagate: true,
      delete: false,
    });
    expect(hostIsAdmin(added, TID)).toBe(false);
  });
});
