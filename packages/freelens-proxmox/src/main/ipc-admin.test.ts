import { describe, expect, it, vi } from "vitest";
import { IPC_ADMIN } from "../common/ipc-admin";
import { registerAdminHandlers } from "./ipc-admin";

const SECRET = "11111111-2222-3333-4444-555555555555";
const SELF_TOKEN = "freelens@pve!app";

const ROLES = [
  { roleid: "Administrator", privs: "Permissions.Modify,Sys.Modify,Sys.Audit,VM.Audit", special: 1 },
  { roleid: "PVEAdmin", privs: "VM.Audit,Sys.Audit", special: 1 },
  { roleid: "PVEAuditor", privs: "VM.Audit,Sys.Audit", special: 1 },
  { roleid: "custom", privs: "VM.Audit", special: 0 },
  { roleid: "fullcustom", privs: "Permissions.Modify,Sys.Modify", special: 0 },
];
const ACL = [
  { path: "/", type: "user", ugid: "freelens@pve", roleid: "Administrator", propagate: 1 },
  { path: "/", type: "token", ugid: SELF_TOKEN, roleid: "Administrator", propagate: 1 },
  { path: "/vms", type: "user", ugid: "claude-mcp@pve", roleid: "PVEAuditor", propagate: 1 },
];
const USERS = [
  { userid: "freelens@pve", enable: 1, groups: "ops", tokens: [{ tokenid: "app" }] },
  { userid: "claude-mcp@pve", enable: 1 },
];

interface Opts {
  acl?: unknown[];
  privsep?: number;
  tokenId?: string;
  result?: (m: string, p: string, q?: Record<string, unknown>) => unknown;
}

function harness(opts: Opts = {}) {
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const requests: { m: string; p: string; q?: Record<string, unknown> }[] = [];
  const log = vi.fn();
  const hosts = new Map([["h1", { id: "h1", tokenId: opts.tokenId ?? SELF_TOKEN }]]);
  const transport = async () => ({
    request: async (m: string, p: string, q?: Record<string, unknown>) => {
      requests.push({ m, p, q });
      if (opts.result) {
        const r = opts.result(m, p, q);
        if (r !== undefined) return r;
      }
      if (m === "GET" && p === "/access/acl") return opts.acl ?? ACL;
      if (m === "GET" && p === "/access/users/freelens@pve/token")
        return [{ tokenid: "app", privsep: opts.privsep ?? 1 }];
      if (m === "GET" && p === "/access/roles") return ROLES;
      if (m === "GET" && p === "/access/users") return USERS;
      if (m === "GET" && p === "/access/groups") return [{ groupid: "ops", users: "freelens@pve" }];
      return null;
    },
  });
  registerAdminHandlers((ch, fn) => void handlers.set(ch, fn), {
    registry: { get: (id: string) => hosts.get(id) } as never,
    transport: transport as never,
    log,
  });
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!(...a);
  const writes = () => requests.filter((r) => r.m !== "GET");
  return { call, requests, writes, log };
}

describe("reads", () => {
  it("lists users with full=1 and parses them", async () => {
    const h = harness();
    const users = (await h.call(IPC_ADMIN.accessUsers, "h1")) as { userid: string; tokens?: string[] }[];
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/access/users", q: { full: 1 } });
    expect(users[0]).toMatchObject({ userid: "freelens@pve", tokens: ["app"], groups: ["ops"] });
  });
  it("lists ACL entries", async () => {
    const h = harness();
    expect(await h.call(IPC_ADMIN.accessAcl, "h1")).toHaveLength(3);
  });
  it("privileges are the union over roles", async () => {
    const h = harness();
    expect(await h.call(IPC_ADMIN.accessPrivileges, "h1")).toEqual([
      "Permissions.Modify",
      "Sys.Audit",
      "Sys.Modify",
      "VM.Audit",
    ]);
  });
  it("unknown host refused", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessUsers, "nope")).rejects.toThrow("hote inconnu");
  });
});

describe("lockout guard", () => {
  it("refuses userDelete of the host user, no request", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessUserDelete, "h1", "freelens@pve")).rejects.toThrow(
      /couperait l acces de cette connexion/,
    );
    expect(h.requests).toHaveLength(0);
  });
  it("deletes another user", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessUserDelete, "h1", "claude-mcp@pve");
    expect(h.writes()).toEqual([{ m: "DELETE", p: "/access/users/claude-mcp@pve", q: undefined }]);
  });
  it("refuses userSave enable=false or past expire for the host user", async () => {
    const h = harness();
    await expect(
      h.call(IPC_ADMIN.accessUserSave, "h1", { userid: "freelens@pve", enable: false }, false),
    ).rejects.toThrow(/couperait l acces de cette connexion/);
    await expect(
      h.call(IPC_ADMIN.accessUserSave, "h1", { userid: "freelens@pve", expire: 1000 }, false),
    ).rejects.toThrow(/couperait l acces de cette connexion/);
    expect(h.requests).toHaveLength(0);
  });
  it("accepts a future expire and a harmless edit", async () => {
    const h = harness();
    const future = Math.floor(Date.now() / 1000) + 86400;
    await h.call(IPC_ADMIN.accessUserSave, "h1", { userid: "freelens@pve", expire: future, comment: "x" }, false);
    expect(h.writes()[0]).toMatchObject({
      m: "PUT",
      p: "/access/users/freelens@pve",
      q: { expire: future, comment: "x" },
    });
  });
  it("refuses tokenDelete of the host token and expiring it", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessTokenDelete, "h1", "freelens@pve", "app")).rejects.toThrow(
      /couperait l acces de cette connexion/,
    );
    await expect(
      h.call(IPC_ADMIN.accessTokenUpdate, "h1", "freelens@pve", "app", { expire: 1000, privsep: false }),
    ).rejects.toThrow(/couperait l acces de cette connexion/);
    expect(h.requests).toHaveLength(0);
  });
  it("deletes another token of the same user", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessTokenDelete, "h1", "freelens@pve", "other");
    expect(h.writes()[0]).toMatchObject({ m: "DELETE", p: "/access/users/freelens@pve/token/other" });
  });
  it("refuses aclSet delete of the last Administrator on / for the host token", async () => {
    const h = harness();
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/",
        roles: ["Administrator"],
        tokens: [SELF_TOKEN],
        propagate: true,
        delete: true,
      }),
    ).rejects.toThrow(/couperait l acces/);
    expect(h.writes()).toHaveLength(0);
  });
  it("allows the delete when another equivalent entry remains (custom role, group)", async () => {
    const h = harness({
      acl: [...ACL, { path: "/", type: "group", ugid: "ops", roleid: "fullcustom", propagate: 1 }],
    });
    await h.call(IPC_ADMIN.accessAclSet, "h1", {
      path: "/",
      roles: ["Administrator"],
      users: ["freelens@pve"],
      propagate: true,
      delete: true,
    });
    expect(h.writes()).toHaveLength(1);
    expect(h.writes()[0]).toMatchObject({
      m: "PUT",
      p: "/access/acl",
      q: { path: "/", roles: "Administrator", users: "freelens@pve", propagate: 1, delete: 1 },
    });
  });
  it("I1: refuses switching the host token to privsep=1 without its own ACL, and deleting the user ACL under privsep=1", async () => {
    const h = harness({ privsep: 0, acl: [ACL[0]] });
    await expect(h.call(IPC_ADMIN.accessTokenUpdate, "h1", "freelens@pve", "app", { privsep: true })).rejects.toThrow(
      /couperait/,
    );
    expect(h.writes()).toHaveLength(0);
    const h2 = harness({ privsep: 1 });
    await expect(
      h2.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/",
        roles: ["Administrator"],
        users: ["freelens@pve"],
        propagate: true,
        delete: true,
      }),
    ).rejects.toThrow(/couperait/);
  });
  it("I2: refuses an aclSet that makes the / entry non propagating", async () => {
    const h = harness();
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/",
        roles: ["Administrator"],
        tokens: [SELF_TOKEN],
        propagate: false,
        delete: false,
      }),
    ).rejects.toThrow(/couperait/);
    expect(h.writes()).toHaveLength(0);
  });
  it("I3: refuses roleSave stripping Permissions.Modify from a role the host depends on", async () => {
    const h = harness({
      acl: [
        { path: "/", type: "user", ugid: "freelens@pve", roleid: "fullcustom", propagate: 1 },
        { path: "/", type: "token", ugid: SELF_TOKEN, roleid: "Administrator", propagate: 1 },
      ],
    });
    await expect(h.call(IPC_ADMIN.accessRoleSave, "h1", "fullcustom", ["Sys.Modify"])).rejects.toThrow(/couperait/);
    expect(h.writes()).toHaveLength(0);
  });
  it("I4: enable must be a boolean, enable 0 refused", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessUserSave, "h1", { userid: "freelens@pve", enable: 0 }, false)).rejects.toThrow(
      "parametre invalide",
    );
    await expect(
      h.call(IPC_ADMIN.accessUserSave, "h1", { userid: "claude-mcp@pve", enable: "0" }, false),
    ).rejects.toThrow("parametre invalide");
    expect(h.requests).toHaveLength(0);
  });
  it("a non propagating entry does not count", async () => {
    const h = harness({
      acl: [{ path: "/", type: "token", ugid: SELF_TOKEN, roleid: "Administrator", propagate: 0 }],
    });
    await h.call(IPC_ADMIN.accessAclSet, "h1", {
      path: "/",
      roles: ["Administrator"],
      tokens: [SELF_TOKEN],
      propagate: false,
      delete: true,
    });
    expect(h.writes()).toHaveLength(1);
  });
  it("deleting an unrelated ACL is allowed", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessAclSet, "h1", {
      path: "/vms",
      roles: ["PVEAuditor"],
      users: ["claude-mcp@pve"],
      propagate: true,
      delete: true,
    });
    expect(h.writes()).toHaveLength(1);
  });
  it("refuses group delete that removes the last admin via group", async () => {
    const h = harness({
      acl: [
        { path: "/", type: "group", ugid: "ops", roleid: "Administrator", propagate: 1 },
        { path: "/", type: "token", ugid: SELF_TOKEN, roleid: "Administrator", propagate: 1 },
      ],
    });
    await expect(h.call(IPC_ADMIN.accessGroupDelete, "h1", "ops")).rejects.toThrow(/couperait l acces/);
    expect(h.writes()).toHaveLength(0);
  });
});

describe("tokens", () => {
  const created = { "full-tokenid": "a@pve!t1", value: SECRET, info: { privsep: "1" } };
  it("tokenCreate returns the secret and logs nothing containing it", async () => {
    const h = harness({ result: (m) => (m === "POST" ? created : undefined) });
    const r = await h.call(IPC_ADMIN.accessTokenCreate, "h1", "a@pve", "t1", { comment: "c", privsep: true });
    expect(r).toEqual({ fullTokenid: "a@pve!t1", value: SECRET });
    expect(h.writes()[0]).toMatchObject({
      m: "POST",
      p: "/access/users/a@pve/token/t1",
      q: { comment: "c", privsep: 1 },
    });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(SECRET);
  });
  it("tokenCreate error never carries the secret", async () => {
    const h = harness({
      result: (m) => {
        if (m === "POST") throw new Error(`boom ${SECRET}`);
        return undefined;
      },
    });
    await expect(h.call(IPC_ADMIN.accessTokenCreate, "h1", "a@pve", "t1", { privsep: true })).rejects.toThrow(
      /^(?!.*11111111)/,
    );
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(SECRET);
  });
  it("refuses an unexpected create answer", async () => {
    const h = harness({ result: (m) => (m === "POST" ? { value: 3 } : undefined) });
    await expect(h.call(IPC_ADMIN.accessTokenCreate, "h1", "a@pve", "t1", { privsep: true })).rejects.toThrow(
      "reponse inattendue",
    );
  });
  it("validates ids", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessTokenCreate, "h1", "bad user", "t1", { privsep: true })).rejects.toThrow(
      "utilisateur invalide",
    );
    await expect(h.call(IPC_ADMIN.accessTokenCreate, "h1", "a@pve", "1t", { privsep: true })).rejects.toThrow(
      "jeton invalide",
    );
    expect(h.requests).toHaveLength(0);
  });
});

describe("roles and privileges", () => {
  it("refuses to modify or delete a special role", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessRoleSave, "h1", "PVEAdmin", ["VM.Audit"])).rejects.toThrow("role predefini");
    await expect(h.call(IPC_ADMIN.accessRoleDelete, "h1", "PVEAdmin")).rejects.toThrow("role predefini");
    expect(h.writes()).toHaveLength(0);
  });
  it("refuses an unknown privilege", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessRoleSave, "h1", "mine", ["Nope.Priv"])).rejects.toThrow("privilege inconnu");
    expect(h.writes()).toHaveLength(0);
  });
  it("creates a new role and updates a custom one", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessRoleSave, "h1", "mine", ["VM.Audit", "Sys.Audit"]);
    await h.call(IPC_ADMIN.accessRoleSave, "h1", "custom", ["Sys.Audit"]);
    expect(h.writes()[0]).toMatchObject({
      m: "POST",
      p: "/access/roles",
      q: { roleid: "mine", privs: "VM.Audit,Sys.Audit" },
    });
    expect(h.writes()[1]).toMatchObject({ m: "PUT", p: "/access/roles/custom", q: { privs: "Sys.Audit" } });
  });
  it("refuses a bad role id", async () => {
    const h = harness();
    await expect(h.call(IPC_ADMIN.accessRoleSave, "h1", "a/b", ["VM.Audit"])).rejects.toThrow("role invalide");
  });
});

describe("groups and acl validation", () => {
  it("saves and deletes a group", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessGroupSave, "h1", "g1", "hello", true);
    await h.call(IPC_ADMIN.accessGroupSave, "h1", "g1", "bye", false);
    expect(h.writes()[0]).toMatchObject({ m: "POST", p: "/access/groups", q: { groupid: "g1", comment: "hello" } });
    expect(h.writes()[1]).toMatchObject({ m: "PUT", p: "/access/groups/g1", q: { comment: "bye" } });
  });
  it("refuses a forged ACL path and principals", async () => {
    const h = harness();
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/a;b",
        roles: ["PVEAuditor"],
        users: ["a@pve"],
        propagate: true,
        delete: false,
      }),
    ).rejects.toThrow("chemin invalide");
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/",
        roles: ["PVEAuditor"],
        users: ["a b"],
        propagate: true,
        delete: false,
      }),
    ).rejects.toThrow("utilisateur invalide");
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", { path: "/", roles: [], users: ["a@pve"], propagate: true, delete: false }),
    ).rejects.toThrow("role invalide");
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", { path: "/", roles: ["PVEAuditor"], propagate: true, delete: false }),
    ).rejects.toThrow("beneficiaire requis");
    expect(h.writes()).toHaveLength(0);
  });
  it("creates an ACL with comma joined principals", async () => {
    const h = harness();
    await h.call(IPC_ADMIN.accessAclSet, "h1", {
      path: "/vms",
      roles: ["PVEAuditor", "custom"],
      users: ["a@pve", "b@pve"],
      groups: ["ops"],
      propagate: false,
      delete: false,
    });
    expect(h.writes()[0]).toMatchObject({
      m: "PUT",
      p: "/access/acl",
      q: { path: "/vms", roles: "PVEAuditor,custom", users: "a@pve,b@pve", groups: "ops", propagate: 0 },
    });
    expect(h.writes()[0]?.q).not.toHaveProperty("delete");
  });
});
