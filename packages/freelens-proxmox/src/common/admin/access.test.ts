import { describe, expect, it } from "vitest";
import {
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
