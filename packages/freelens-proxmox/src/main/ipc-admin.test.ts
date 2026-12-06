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

describe("firewall", () => {
  const D = "a".repeat(40);
  const cluster = { kind: "cluster" };
  const node = { kind: "node", node: "pve1" };
  const guest = { kind: "guest", node: "pve1", type: "lxc", vmid: 200 };
  const fw = () =>
    harness({
      result: (m, p) => {
        if (m === "GET" && p === "/cluster/firewall/macros") return [{ macro: "SSH", descr: "Secure Shell" }];
        if (m === "GET" && p === "/cluster/firewall/rules")
          return [{ pos: 0, type: "in", action: "ACCEPT", enable: 1, dport: "8006", digest: D }];
        if (m === "GET" && p === "/cluster/firewall/options") return { enable: 0, policy_in: "DROP", digest: D };
        return undefined;
      },
    });

  it("lists rules and options, parsed", async () => {
    const h = fw();
    expect(await h.call(IPC_ADMIN.fwRules, "h1", cluster)).toMatchObject([{ pos: 0, enable: true, dport: "8006" }]);
    expect(await h.call(IPC_ADMIN.fwOptions, "h1", cluster)).toEqual({
      options: { enable: false, policy_in: "DROP" },
      digest: D,
    });
    expect(h.requests.map((r) => r.p)).toEqual(["/cluster/firewall/rules", "/cluster/firewall/options"]);
  });
  it("uses the base path of each level", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwRules, "h1", node);
    await h.call(IPC_ADMIN.fwRules, "h1", guest);
    expect(h.requests.map((r) => r.p)).toEqual(["/nodes/pve1/firewall/rules", "/nodes/pve1/lxc/200/firewall/rules"]);
  });
  it("refuses an unknown host and a bad scope, no request", async () => {
    const h = fw();
    await expect(h.call(IPC_ADMIN.fwRules, "nope", cluster)).rejects.toThrow("hote inconnu");
    await expect(h.call(IPC_ADMIN.fwRules, "h1", { kind: "node", node: "a/../b" })).rejects.toThrow("niveau invalide");
    expect(h.requests).toHaveLength(0);
  });

  it("rule-save POST with a valid rule", async () => {
    const h = fw();
    const rule = { type: "in", action: "ACCEPT", enable: true, proto: "tcp", dport: "8006" };
    await h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, rule, undefined, D);
    expect(h.writes()).toEqual([
      {
        m: "POST",
        p: "/cluster/firewall/rules",
        q: { type: "in", action: "ACCEPT", enable: 1, proto: "tcp", dport: "8006", digest: D },
      },
    ]);
  });
  it("rule-save PUT carries pos, digest and delete of emptied fields", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, { type: "in", action: "DROP", enable: false }, 3, D);
    const w = h.writes()[0]!;
    expect(w).toMatchObject({ m: "PUT", p: "/cluster/firewall/rules/3" });
    expect(w.q).toMatchObject({ action: "DROP", enable: 0, digest: D });
    expect(String(w.q?.delete).split(",")).toEqual(expect.arrayContaining(["macro", "dport", "comment"]));
  });
  it("rule-save refuses injected port, source, unknown macro and missing digest, nothing sent", async () => {
    const h = fw();
    const base = { type: "in", action: "ACCEPT", enable: true, proto: "tcp" };
    await expect(
      h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, { ...base, dport: "22;rm" }, undefined, D),
    ).rejects.toThrow("port invalide");
    await expect(
      h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, { ...base, source: "0.0.0.0/0 -j" }, undefined, D),
    ).rejects.toThrow("source invalide");
    await expect(h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, { ...base, macro: "Evil" }, undefined, D)).rejects.toThrow(
      "macro inconnue",
    );
    await expect(h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, base, undefined, undefined)).rejects.toThrow(
      "digest invalide",
    );
    await expect(h.call(IPC_ADMIN.fwRuleSave, "h1", cluster, base, -1, D)).rejects.toThrow("position invalide");
    expect(h.writes()).toHaveLength(0);
  });
  it("rule-save accepts a macro read from PVE", async () => {
    const h = fw();
    await h.call(
      IPC_ADMIN.fwRuleSave,
      "h1",
      node,
      { type: "in", action: "ACCEPT", enable: true, macro: "SSH" },
      undefined,
      D,
    );
    expect(h.writes()[0]?.q).toMatchObject({ macro: "SSH" });
  });
  it("rule-move and rule-delete", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwRuleMove, "h1", guest, 2, 0, D);
    await h.call(IPC_ADMIN.fwRuleDelete, "h1", guest, 2, D);
    expect(h.writes()).toEqual([
      { m: "PUT", p: "/nodes/pve1/lxc/200/firewall/rules/2", q: { moveto: 0, digest: D } },
      { m: "DELETE", p: "/nodes/pve1/lxc/200/firewall/rules/2", q: { digest: D } },
    ]);
    await expect(h.call(IPC_ADMIN.fwRuleDelete, "h1", guest, 2, "")).rejects.toThrow("digest invalide");
    await expect(h.call(IPC_ADMIN.fwRuleMove, "h1", guest, 2, "x", D)).rejects.toThrow("position invalide");
  });

  it("options-set enable=1 at cluster or node needs confirmAccess === true", async () => {
    const h = fw();
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: true }, [], D, false)).rejects.toThrow(
      "confirmation d acces requise",
    );
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", node, { enable: true }, [], D, undefined)).rejects.toThrow(
      "confirmation d acces requise",
    );
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: true }, [], D, "true")).rejects.toThrow(
      "confirmation d acces requise",
    );
    expect(h.writes()).toHaveLength(0);
    await h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: true }, [], D, true);
    expect(h.writes()).toEqual([{ m: "PUT", p: "/cluster/firewall/options", q: { enable: 1, digest: D } }]);
  });
  it("options-set: risky policy_in change while enabled needs confirmAccess", async () => {
    const on = (enable: number, policy_in = "ACCEPT") =>
      harness({
        result: (m, p) =>
          m === "GET" && p === "/cluster/firewall/options" ? { enable, policy_in, digest: D } : undefined,
      });
    const h = on(1);
    for (const v of ["DROP", "REJECT"])
      await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { policy_in: v }, [], D, false)).rejects.toThrow(
        "confirmation d acces requise",
      );
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, {}, ["policy_in"], D, undefined)).rejects.toThrow(
      "confirmation d acces requise",
    );
    expect(h.writes()).toHaveLength(0);
    await h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { policy_in: "ACCEPT" }, [], D, false);
    await h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { policy_in: "DROP" }, [], D, true);
    expect(h.writes()).toHaveLength(2);
    const off = on(0);
    await off.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { policy_in: "DROP" }, [], D, false);
    expect(off.writes()).toHaveLength(1);
    const node1 = on(1);
    await node1.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: false, policy_in: "DROP" }, [], D, false);
    expect(node1.writes()).toHaveLength(1);
  });
  it("options-set refuses prototype keys", async () => {
    const h = fw();
    for (const k of ["constructor", "__proto__", "toString"]) {
      await expect(
        h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, JSON.parse(`{"${k}": "x"}`), [], D, false),
      ).rejects.toThrow("option inconnue");
      await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: true }, [k], D, true)).rejects.toThrow(
        "option inconnue",
      );
    }
    expect(h.writes()).toHaveLength(0);
  });
  it("options-set: guest and enable=0 need no confirmation; digest and keys checked", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwOptionsSet, "h1", guest, { enable: true, policy_in: "DROP" }, ["radv"], D, false);
    await h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { enable: false }, [], D, false);
    expect(h.writes()[0]).toMatchObject({
      p: "/nodes/pve1/lxc/200/firewall/options",
      q: { enable: 1, policy_in: "DROP", delete: "radv", digest: D },
    });
    expect(h.writes()[1]?.q).toEqual({ enable: 0, digest: D });
    await expect(
      h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { policy_in: "DROP" }, [], undefined, false),
    ).rejects.toThrow("digest invalide");
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, { dhcp: true }, [], D, false)).rejects.toThrow(
      "option inconnue",
    );
    await expect(h.call(IPC_ADMIN.fwOptionsSet, "h1", cluster, {}, [], D, false)).rejects.toThrow(
      "aucune modification",
    );
  });

  it("aliases: create, update with digest, delete with digest", async () => {
    const h = fw();
    await h.call(
      IPC_ADMIN.fwAliasSave,
      "h1",
      cluster,
      { name: "lan", cidr: "10.0.0.0/24", comment: "x" },
      true,
      undefined,
    );
    await h.call(IPC_ADMIN.fwAliasSave, "h1", cluster, { name: "lan", cidr: "10.0.1.0/24" }, false, D);
    await h.call(IPC_ADMIN.fwAliasDelete, "h1", cluster, "lan", D);
    expect(h.writes()).toEqual([
      { m: "POST", p: "/cluster/firewall/aliases", q: { name: "lan", cidr: "10.0.0.0/24", comment: "x" } },
      { m: "PUT", p: "/cluster/firewall/aliases/lan", q: { cidr: "10.0.1.0/24", digest: D } },
      { m: "DELETE", p: "/cluster/firewall/aliases/lan", q: { digest: D } },
    ]);
    await expect(
      h.call(IPC_ADMIN.fwAliasSave, "h1", cluster, { name: "lan", cidr: "10.0.1.0/24" }, false, undefined),
    ).rejects.toThrow("digest invalide");
    await expect(
      h.call(IPC_ADMIN.fwAliasSave, "h1", cluster, { name: "1x", cidr: "10.0.0.1" }, true, undefined),
    ).rejects.toThrow("alias invalide");
    await expect(
      h.call(IPC_ADMIN.fwAliasSave, "h1", cluster, { name: "lan", cidr: "10.0.0.1/99" }, true, undefined),
    ).rejects.toThrow("adresse invalide");
  });

  it("ipsets: create, entries add and delete (cidr encoded), delete", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwIpsetSave, "h1", guest, "admins", "ops");
    await h.call(IPC_ADMIN.fwIpsetEntryAdd, "h1", guest, "admins", { cidr: "!10.0.0.0/24", nomatch: false });
    await h.call(IPC_ADMIN.fwIpsetEntryDelete, "h1", guest, "admins", "10.0.0.0/24", D);
    await h.call(IPC_ADMIN.fwIpsetDelete, "h1", guest, "admins");
    expect(h.writes()).toEqual([
      { m: "POST", p: "/nodes/pve1/lxc/200/firewall/ipset", q: { name: "admins", comment: "ops" } },
      { m: "POST", p: "/nodes/pve1/lxc/200/firewall/ipset/admins", q: { cidr: "!10.0.0.0/24", nomatch: 0 } },
      { m: "DELETE", p: "/nodes/pve1/lxc/200/firewall/ipset/admins/10.0.0.0%2F24", q: { digest: D } },
      { m: "DELETE", p: "/nodes/pve1/lxc/200/firewall/ipset/admins", q: undefined },
    ]);
    await expect(
      h.call(IPC_ADMIN.fwIpsetEntryAdd, "h1", guest, "admins", { cidr: "a b", nomatch: false }),
    ).rejects.toThrow("adresse invalide");
    await expect(h.call(IPC_ADMIN.fwIpsetEntryDelete, "h1", guest, "admins", "10.0.0.0/24", "")).rejects.toThrow(
      "digest invalide",
    );
    await expect(h.call(IPC_ADMIN.fwIpsetSave, "h1", { kind: "group", group: "web" }, "x1", undefined)).rejects.toThrow(
      "niveau invalide",
    );
  });

  it("aliases and ipsets are refused at node level, where PVE has none", async () => {
    const h = fw();
    const calls: [string, unknown[]][] = [
      [IPC_ADMIN.fwAliases, []],
      [IPC_ADMIN.fwAliasSave, [{ name: "lan", cidr: "10.0.0.0/24" }, true, undefined]],
      [IPC_ADMIN.fwAliasDelete, ["lan", D]],
      [IPC_ADMIN.fwIpsets, []],
      [IPC_ADMIN.fwIpsetSave, ["admins", undefined]],
      [IPC_ADMIN.fwIpsetDelete, ["admins"]],
      [IPC_ADMIN.fwIpsetEntries, ["admins"]],
      [IPC_ADMIN.fwIpsetEntryAdd, ["admins", { cidr: "10.0.0.1", nomatch: false }]],
      [IPC_ADMIN.fwIpsetEntryDelete, ["admins", "10.0.0.1", D]],
    ];
    for (const [ch, args] of calls) {
      await expect(h.call(ch, "h1", node, ...args)).rejects.toThrow("absents au niveau noeud");
    }
    expect(h.writes()).toEqual([]);
  });

  it("security groups: cluster only, rules through the group scope", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwGroupSave, "h1", "web", "front");
    await h.call(
      IPC_ADMIN.fwRuleSave,
      "h1",
      { kind: "group", group: "web" },
      { type: "in", action: "ACCEPT", enable: true },
      undefined,
      D,
    );
    await h.call(IPC_ADMIN.fwGroupDelete, "h1", "web");
    expect(h.writes().map((w) => `${w.m} ${w.p}`)).toEqual([
      "POST /cluster/firewall/groups",
      "POST /cluster/firewall/groups/web/rules",
      "DELETE /cluster/firewall/groups/web",
    ]);
    await expect(h.call(IPC_ADMIN.fwGroupSave, "h1", "bad name", undefined)).rejects.toThrow("groupe invalide");
  });
  it("guest rule may reference a security group", async () => {
    const h = fw();
    await h.call(IPC_ADMIN.fwRuleSave, "h1", guest, { type: "group", action: "web", enable: true }, undefined, D);
    expect(h.writes()[0]?.q).toMatchObject({ type: "group", action: "web" });
  });

  it("macros and log", async () => {
    const h = fw();
    expect(await h.call(IPC_ADMIN.fwMacros, "h1")).toEqual([{ macro: "SSH", descr: "Secure Shell" }]);
    await h.call(IPC_ADMIN.fwLog, "h1", guest, 100, 20);
    expect(h.requests.at(-1)).toEqual({
      m: "GET",
      p: "/nodes/pve1/lxc/200/firewall/log",
      q: { limit: 100, start: 20 },
    });
    await expect(h.call(IPC_ADMIN.fwLog, "h1", cluster, 0, 0)).rejects.toThrow("limite invalide");
    await expect(h.call(IPC_ADMIN.fwLog, "h1", cluster, 1001, 0)).rejects.toThrow("limite invalide");
    await expect(h.call(IPC_ADMIN.fwLog, "h1", cluster, 10, -1)).rejects.toThrow("debut invalide");
  });
});

describe("NoAccess for the host principal", () => {
  it("refuses an ACL that adds NoAccess for the host user on /", async () => {
    const h = harness();
    await expect(
      h.call(IPC_ADMIN.accessAclSet, "h1", {
        path: "/",
        roles: ["NoAccess"],
        users: ["freelens@pve"],
        propagate: true,
        delete: false,
      }),
    ).rejects.toThrow(/couperait l acces de cette connexion/);
    expect(h.writes()).toHaveLength(0);
  });
});

describe("node administration", () => {
  const KEY_BODY = "TOPSECRETKEYBODY";
  const CERT = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const KEY = `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\n-----END PRIVATE KEY-----\n`;
  const UPID = "UPID:jarvis:0001:0002:0003:aptupdate::root@pam:";
  const nodeH = (extra?: Opts["result"]) =>
    harness({
      result: (m, p, q) => {
        const r = extra?.(m, p, q);
        if (r !== undefined) return r;
        if (m === "GET" && p === "/nodes/jarvis/services")
          return [
            { service: "chrony", name: "chrony", state: "running" },
            { service: "corosync", name: "corosync", state: "stopped" },
          ];
        if (m === "POST" && p === "/nodes/jarvis/apt/update") return UPID;
        if (m === "POST" && p.startsWith("/nodes/jarvis/services/")) return UPID;
        return undefined;
      },
    });

  it("there is no ha groups channel on PVE 9", () => {
    expect(Object.values(IPC_ADMIN)).not.toContain("ha:groups");
    expect(Object.values(IPC_ADMIN).filter((c) => c.startsWith("ha:"))).toHaveLength(7);
  });

  it("ha resources: list, create, update, delete", async () => {
    const h = nodeH((m, p) =>
      m === "GET" && p === "/cluster/ha/resources" ? [{ sid: "vm:100", state: "started" }] : undefined,
    );
    expect(await h.call(IPC_ADMIN.haResources, "h1")).toEqual([{ sid: "vm:100", state: "started" }]);
    await h.call(IPC_ADMIN.haResourceSave, "h1", { sid: "vm:100", state: "started", max_restart: 2 }, true);
    await h.call(IPC_ADMIN.haResourceSave, "h1", { sid: "ct:101", state: "stopped", comment: "" }, false);
    await h.call(IPC_ADMIN.haResourceDelete, "h1", "vm:100");
    expect(h.writes()).toEqual([
      { m: "POST", p: "/cluster/ha/resources", q: { sid: "vm:100", state: "started", max_restart: 2 } },
      { m: "PUT", p: "/cluster/ha/resources/ct:101", q: { state: "stopped", delete: "comment" } },
      { m: "DELETE", p: "/cluster/ha/resources/vm:100", q: undefined },
    ]);
    await expect(h.call(IPC_ADMIN.haResourceDelete, "h1", "vm:100/../x")).rejects.toThrow("ressource invalide");
    await expect(h.call(IPC_ADMIN.haResourceSave, "h1", { sid: "vm:100" }, "yes")).rejects.toThrow(
      "parametre invalide",
    );
  });

  it("ha rules: create, update with type, delete", async () => {
    const h = nodeH();
    const rule = { rule: "pref-a", type: "node-affinity", resources: ["vm:100"], nodes: ["jarvis:1"], strict: false };
    await h.call(IPC_ADMIN.haRuleSave, "h1", rule, true);
    await h.call(IPC_ADMIN.haRuleSave, "h1", rule, false);
    await h.call(IPC_ADMIN.haRuleDelete, "h1", "pref-a");
    expect(h.writes()).toEqual([
      {
        m: "POST",
        p: "/cluster/ha/rules",
        q: { type: "node-affinity", rule: "pref-a", resources: "vm:100", nodes: "jarvis:1", strict: 0 },
      },
      {
        m: "PUT",
        p: "/cluster/ha/rules/pref-a",
        q: { type: "node-affinity", resources: "vm:100", nodes: "jarvis:1", strict: 0 },
      },
      { m: "DELETE", p: "/cluster/ha/rules/pref-a", q: undefined },
    ]);
    await expect(h.call(IPC_ADMIN.haRuleDelete, "h1", "../x")).rejects.toThrow("regle invalide");
    await expect(h.call(IPC_ADMIN.haRuleSave, "h1", { ...rule, nodes: ["a b"] }, true)).rejects.toThrow(
      "noeud invalide",
    );
    expect(h.writes()).toHaveLength(3);
  });

  it("ha status is read as is", async () => {
    const h = nodeH((m, p) =>
      m === "GET" && p === "/cluster/ha/status/current" ? [{ id: "quorum", type: "quorum", quorate: 1 }] : undefined,
    );
    expect(await h.call(IPC_ADMIN.haStatus, "h1")).toEqual([{ id: "quorum", type: "quorum", quorate: 1 }]);
  });

  it("ceph:status returns null on the measured error, rethrows others", async () => {
    const missing = nodeH((m, p) => {
      if (p === "/nodes/jarvis/ceph/status") throw new Error("binary not installed: /usr/bin/ceph-mon");
    });
    expect(await missing.call(IPC_ADMIN.cephStatus, "h1", "jarvis")).toBeNull();
    const down = nodeH((m, p) => {
      if (p === "/nodes/jarvis/ceph/status") throw new Error("timeout apres 10000 ms");
    });
    await expect(down.call(IPC_ADMIN.cephStatus, "h1", "jarvis")).rejects.toThrow("timeout");
    const ok = nodeH((m, p) => (p === "/nodes/jarvis/ceph/status" ? { health: { status: "HEALTH_OK" } } : undefined));
    expect(await ok.call(IPC_ADMIN.cephStatus, "h1", "jarvis")).toEqual({ health: { status: "HEALTH_OK" } });
  });

  it("node name is validated everywhere", async () => {
    const h = nodeH();
    await expect(h.call(IPC_ADMIN.nodeServices, "h1", "../x")).rejects.toThrow("noeud invalide");
    await expect(h.call(IPC_ADMIN.nodeStatus, "h1", undefined)).rejects.toThrow("noeud invalide");
    expect(h.requests).toHaveLength(0);
  });

  it("journal: 6000 refused, bounds forwarded, array of lines", async () => {
    const h = nodeH((m, p) => (p === "/nodes/jarvis/journal" ? ["a", "b", 3] : undefined));
    await expect(h.call(IPC_ADMIN.nodeJournal, "h1", "jarvis", { lastentries: 6000 })).rejects.toThrow("invalide");
    expect(h.requests).toHaveLength(0);
    expect(await h.call(IPC_ADMIN.nodeJournal, "h1", "jarvis", { lastentries: 500 })).toEqual(["a", "b"]);
    await h.call(IPC_ADMIN.nodeJournal, "h1", "jarvis", { since: 100, until: 200 });
    expect(h.requests.map((r) => r.q)).toEqual([{ lastentries: 500 }, { since: 100, until: 200 }]);
  });

  it("syslog: start and limit bounded", async () => {
    const h = nodeH((m, p) => (p === "/nodes/jarvis/syslog" ? [{ n: 1, t: "line" }] : undefined));
    expect(await h.call(IPC_ADMIN.nodeSyslog, "h1", "jarvis", 0, 500)).toEqual([{ n: 1, t: "line" }]);
    expect(h.requests[0]?.q).toEqual({ start: 0, limit: 500 });
    await expect(h.call(IPC_ADMIN.nodeSyslog, "h1", "jarvis", 0, 501)).rejects.toThrow("limite invalide");
    await expect(h.call(IPC_ADMIN.nodeSyslog, "h1", "jarvis", undefined, 10)).rejects.toThrow("debut invalide");
  });

  it("service-action: only listed services and the four actions", async () => {
    const h = nodeH();
    expect(await h.call(IPC_ADMIN.nodeServiceAction, "h1", "jarvis", "chrony", "restart")).toBe(UPID);
    expect(h.writes()).toEqual([{ m: "POST", p: "/nodes/jarvis/services/chrony/restart", q: undefined }]);
    await expect(h.call(IPC_ADMIN.nodeServiceAction, "h1", "jarvis", "sshd", "restart")).rejects.toThrow(
      "service inconnu",
    );
    await expect(h.call(IPC_ADMIN.nodeServiceAction, "h1", "jarvis", "chrony", "enable")).rejects.toThrow(
      "action invalide",
    );
    await expect(h.call(IPC_ADMIN.nodeServiceAction, "h1", "jarvis", "../x", "start")).rejects.toThrow(
      "service inconnu",
    );
    expect(h.writes()).toHaveLength(1);
  });

  it("apt: refresh returns the UPID, changelog validates the package name", async () => {
    const h = nodeH((m, p) => (p === "/nodes/jarvis/apt/changelog" ? "changelog text" : undefined));
    expect(await h.call(IPC_ADMIN.aptRefresh, "h1", "jarvis")).toBe(UPID);
    expect(await h.call(IPC_ADMIN.aptChangelog, "h1", "jarvis", "cifs-utils", "2:7.0-1")).toBe("changelog text");
    expect(h.requests.at(-1)?.q).toEqual({ name: "cifs-utils", version: "2:7.0-1" });
    for (const n of ["-x", "a;b", "A", "a b", "../x", undefined])
      await expect(h.call(IPC_ADMIN.aptChangelog, "h1", "jarvis", n)).rejects.toThrow("paquet invalide");
    await expect(h.call(IPC_ADMIN.aptChangelog, "h1", "jarvis", "ok-pkg", "1 2")).rejects.toThrow("version invalide");
  });

  it("apt: updates parsed, repos and versions read", async () => {
    const h = nodeH((m, p) => {
      if (p === "/nodes/jarvis/apt/update") return m === "GET" ? [{ Package: "cifs-utils", Version: "2" }] : undefined;
      if (p === "/nodes/jarvis/apt/repositories") return { files: [], digest: "d" };
      if (p === "/nodes/jarvis/apt/versions") return [{ Package: "pve-manager", Version: "9.1.1" }];
      return undefined;
    });
    expect(await h.call(IPC_ADMIN.aptUpdates, "h1", "jarvis")).toEqual([{ name: "cifs-utils", version: "2" }]);
    expect(await h.call(IPC_ADMIN.aptRepos, "h1", "jarvis")).toEqual({ files: [], digest: "d" });
    expect(await h.call(IPC_ADMIN.aptVersions, "h1", "jarvis")).toEqual([{ Package: "pve-manager", Version: "9.1.1" }]);
  });

  it("cert:upload sends the key once, logs nothing, returns only restartedProxy", async () => {
    const h = nodeH();
    const res = await h.call(IPC_ADMIN.certUpload, "h1", "jarvis", { certificates: CERT, key: KEY, force: true });
    expect(res).toEqual({ restartedProxy: true });
    expect(h.writes()).toEqual([
      {
        m: "POST",
        p: "/nodes/jarvis/certificates/custom",
        q: { certificates: CERT, key: KEY, force: 1, restart: 1 },
      },
    ]);
    expect(JSON.stringify(res)).not.toContain(KEY_BODY);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(KEY_BODY);
  });

  it("cert:upload without key, and refusals never echo the key", async () => {
    const h = nodeH();
    await h.call(IPC_ADMIN.certUpload, "h1", "jarvis", { certificates: CERT, force: false });
    expect(h.writes()[0]?.q).toEqual({ certificates: CERT, force: 0, restart: 1 });
    let err: unknown;
    try {
      await h.call(IPC_ADMIN.certUpload, "h1", "jarvis", {
        certificates: CERT,
        key: `${KEY_BODY} not pem`,
        force: false,
      });
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toBe("cle invalide");
    expect(String(err)).not.toContain(KEY_BODY);
    await expect(h.call(IPC_ADMIN.certUpload, "h1", "jarvis", { certificates: "nope", force: false })).rejects.toThrow(
      "certificat invalide",
    );
    await expect(h.call(IPC_ADMIN.certUpload, "h1", "jarvis", { certificates: CERT, force: "1" })).rejects.toThrow(
      "parametre invalide",
    );
    expect(h.writes()).toHaveLength(1);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(KEY_BODY);
  });

  it("cert:upload does not leak the key through a PVE error", async () => {
    const h = nodeH((m, p) => {
      if (m === "POST" && p.endsWith("/certificates/custom")) throw new Error("pem invalide");
    });
    await expect(
      h.call(IPC_ADMIN.certUpload, "h1", "jarvis", { certificates: CERT, key: KEY, force: false }),
    ).rejects.toThrow("pem invalide");
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(KEY_BODY);
  });

  it("cert:delete-custom restarts the proxy", async () => {
    const h = nodeH();
    await h.call(IPC_ADMIN.certDeleteCustom, "h1", "jarvis");
    expect(h.writes()).toEqual([{ m: "DELETE", p: "/nodes/jarvis/certificates/custom", q: { restart: 1 } }]);
  });

  it("dns, time, status and cert info are read-only passthroughs", async () => {
    const h = nodeH((m, p) => {
      if (p === "/nodes/jarvis/dns") return { dns1: "10.0.0.1", search: "home.lan" };
      if (p === "/nodes/jarvis/time") return { timezone: "UTC", time: 1 };
      if (p === "/nodes/jarvis/status") return { uptime: 5 };
      if (p === "/nodes/jarvis/certificates/info") return [{ filename: "pve-root-ca.pem" }, 3];
      return undefined;
    });
    expect(await h.call(IPC_ADMIN.nodeDns, "h1", "jarvis")).toEqual({ dns1: "10.0.0.1", search: "home.lan" });
    expect(await h.call(IPC_ADMIN.nodeTime, "h1", "jarvis")).toEqual({ timezone: "UTC", time: 1 });
    expect(await h.call(IPC_ADMIN.nodeStatus, "h1", "jarvis")).toEqual({ uptime: 5 });
    expect(await h.call(IPC_ADMIN.certInfo, "h1", "jarvis")).toEqual([{ filename: "pve-root-ca.pem" }]);
    expect(h.writes()).toHaveLength(0);
  });
});
