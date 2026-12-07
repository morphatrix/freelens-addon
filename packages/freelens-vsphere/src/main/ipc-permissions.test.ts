import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerAdminHandlers } from "./ipc-admin";
import { VimFault } from "./vim/soap";

const role = (id: number, name: string, privs: string[]) =>
  `<AuthorizationRole><roleId>${id}</roleId><name>${name}</name><info><label>${name}</label><summary>s</summary></info>${privs.map((p) => `<privilege>${p}</privilege>`).join("")}</AuthorizationRole>`;
const perm = (type: string, entity: string, principal: string, group: boolean, roleId: number, propagate = true) =>
  `<returnval><entity type="${type}">${entity}</entity><principal>${principal}</principal><group>${group}</group><roleId>${roleId}</roleId><propagate>${propagate}</propagate></returnval>`;

const ROLES =
  role(-1, "Admin", ["System.Read"]) +
  role(-2, "ReadOnly", ["System.Read"]) +
  role(12, "PermAdmin", ["Authorization.ModifyPermissions"]) +
  role(13, "Basic", ["Alarm.Create"]);
const ALL =
  perm("Folder", "group-d1", "CORP\\jdoe", false, 12) +
  perm("Folder", "group-d1", "VSPHERE.LOCAL\\vpxd-87dee64f-9b2d-4cec-a817-c5268a254e68", false, -1) +
  perm("VirtualMachine", "vm-5", "CORP\\team", true, -2);

function setup(
  opts: { username?: string; setFault?: VimFault; rootGroup?: boolean; sessionUser?: string; badName?: string } = {},
) {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  let key = "k";
  const answer = (b: string): string => {
    if (b.includes("<pathSet>currentSession</pathSet>"))
      return `<R><returnval><objects><obj type="SessionManager">sm</obj><propSet><name>currentSession</name><val><userName>${opts.sessionUser ?? ""}</userName></val></propSet></objects></returnval></R>`;
    if (b.includes("<pathSet>roleList</pathSet>"))
      return `<R><returnval><objects><obj type="AuthorizationManager">am</obj><propSet><name>roleList</name><val>${ROLES}</val></propSet></objects></returnval></R>`;
    if (b.includes("<pathSet>name</pathSet>"))
      return `<R><returnval>${b.includes(">group-d1<") ? `<objects><obj type="Folder">group-d1</obj><propSet><name>name</name><val>Datacenters</val></propSet></objects>` : ""}${b.includes(">vm-5<") ? `<objects><obj type="VirtualMachine">vm-5</obj><propSet><name>name</name><val>web</val></propSet></objects>` : ""}</returnval></R>`;
    if (b.startsWith("<RetrieveAllPermissions>")) return `<R>${ALL}</R>`;
    if (b.startsWith("<RetrieveEntityPermissions>"))
      return b.includes('type="VirtualMachine"')
        ? `<R>${perm("VirtualMachine", "vm-5", "CORP\\team", true, -2)}${perm("Folder", "group-d1", "CORP\\jdoe", false, 12)}</R>`
        : `<R>${perm("Folder", "group-d1", "CORP\\jdoe", false, 12)}${opts.rootGroup ? perm("Folder", "group-d1", "CORP\\admins", true, -1) : ""}</R>`;
    return "<R/>";
  };
  registerAdminHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    hostUsername: () => opts.username,
    sessions: {
      get: async () =>
        ({
          serviceContent: async () => ({
            propertyCollector: "pc",
            authorizationManager: "am",
            rootFolder: "group-d1",
            sessionManager: "sm",
          }),
          sessionKey: () => key,
          call: async (b: string) => {
            bodies.push(b);
            if (opts.badName && b.includes("<pathSet>name</pathSet>") && b.includes(opts.badName)) {
              if ((b.match(/<objectSet>/g) ?? []).length > 1 || b.includes(`>${opts.badName}<`)) {
                throw new VimFault("ManagedObjectNotFound");
              }
            }
            if (opts.setFault && /^<(Set|Remove)EntityPermission/.test(b)) throw opts.setFault;
            return parseXml(answer(b));
          },
        }) as never,
    },
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  const writes = () => bodies.filter((b) => /^<(Set|Remove)EntityPermission/.test(b));
  return { call, writes, bodies, relogin: () => (key = "k2") };
}

describe("permissions handlers", () => {
  it("lists every permission with the names of the objects", async () => {
    const t = setup();
    const list = (await t.call(IPC.permissionsAll, "h1")) as {
      entity: string;
      entityName: string;
      principal: string;
      roleId: number;
    }[];
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      entity: "group-d1",
      entityName: "Datacenters",
      principal: "CORP\\jdoe",
      group: false,
      roleId: 12,
      propagate: true,
    });
    expect(list[2]).toMatchObject({ entityName: "web", group: true });
  });

  it("marks the permissions of the parents as inherited", async () => {
    const t = setup();
    const list = (await t.call(IPC.permissionsOf, "h1", "vm-5")) as { inherited?: boolean; entity: string }[];
    expect(t.bodies.find((b) => b.startsWith("<RetrieveEntityPermissions>"))).toContain("<inherited>true</inherited>");
    expect(list.find((p) => p.entity === "vm-5")?.inherited).toBeUndefined();
    expect(list.find((p) => p.entity === "group-d1")?.inherited).toBe(true);
    await expect(t.call(IPC.permissionsOf, "h1", "../x")).rejects.toThrow("identifiant d objet invalide");
  });

  it("sets a permission with the element order of the schema, and validates its input", async () => {
    const t = setup({ username: "admin@corp.local" });
    await t.call(IPC.permissionSet, "h1", "vm-5", "CORP\\bob", false, 13, false);
    expect(t.writes()[0]).toContain(
      '<entity type="VirtualMachine">vm-5</entity><permission><principal>CORP\\bob</principal><group>false</group><roleId>13</roleId><propagate>false</propagate></permission>',
    );
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "", false, 13, true)).rejects.toThrow("invalide");
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "a\nb", false, 13, true)).rejects.toThrow("invalide");
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "x".repeat(257), false, 13, true)).rejects.toThrow("invalide");
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "bob@corp", false, 99, true)).rejects.toThrow(
      "role introuvable",
    );
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "bob@corp", "no", 13, true)).rejects.toThrow(
      "parametre invalide",
    );
    expect(t.writes()).toHaveLength(1);
  });

  it("guards the real session account when it differs from the configured login, read once per session", async () => {
    const t = setup({ username: "jdupont@corp.example.com", sessionUser: "CORP\\jdoe" });
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\jdoe", false)).rejects.toThrow(
      "perte d acces possible",
    );
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\jdoe", false)).rejects.toThrow(
      "perte d acces possible",
    );
    const reads = () => t.bodies.filter((b) => b.includes("<pathSet>currentSession</pathSet>")).length;
    expect(reads()).toBe(1);
    t.relogin();
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\jdoe", false)).rejects.toThrow(
      "perte d acces possible",
    );
    expect(reads()).toBe(2);
    expect(t.writes()).toHaveLength(0);
  });

  it("loses only the name of a deleted object, not those of its batch", async () => {
    const t = setup({ badName: "vm-5" });
    const list = (await t.call(IPC.permissionsAll, "h1")) as { entity: string; entityName: string }[];
    expect(list.find((p) => p.entity === "group-d1")?.entityName).toBe("Datacenters");
    expect(list.find((p) => p.entity === "vm-5")?.entityName).toBe("vm-5");
  });

  it("removes with user and isGroup", async () => {
    const t = setup();
    await t.call(IPC.permissionRemove, "h1", "vm-5", "CORP\\team", true);
    expect(t.writes()[0]).toContain("<user>CORP\\team</user><isGroup>true</isGroup>");
  });

  it("refuses to remove or downgrade the own permission unless confirmed, in either notation", async () => {
    const t = setup({ username: "jdoe@corp.local" });
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\jdoe", false)).rejects.toThrow(
      "perte d acces possible",
    );
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "JDOE@corp.local", false)).rejects.toThrow(
      "perte d acces possible",
    );
    await expect(t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\jdoe", false, 13, true)).rejects.toThrow(
      "perte d acces possible",
    );
    expect(t.writes()).toHaveLength(0);
    await t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\jdoe", false, 13, true, true);
    await t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\jdoe", false, true);
    expect(t.writes()).toHaveLength(2);
  });

  it("lets through a change that keeps the right or concerns another account", async () => {
    const t = setup({ username: "jdoe@corp.local" });
    await t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\jdoe", false, -1, true);
    await t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\other", false, 13, true);
    await t.call(IPC.permissionRemove, "h1", "vm-5", "CORP\\team", true);
    expect(t.writes()).toHaveLength(3);
  });

  it("fails closed without a direct permission, with a differently written domain, or without username", async () => {
    const t = setup({ username: "jdoe@example.com" });
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "CORP\\jdoe", false, -2, true)).rejects.toThrow(
      "perte d acces possible",
    );
    await expect(t.call(IPC.permissionSet, "h1", "group-d1", "jdoe@example.com", false, -2, true)).rejects.toThrow(
      "perte d acces possible",
    );
    expect(t.writes()).toHaveLength(0);
    const u = setup();
    await expect(u.call(IPC.permissionSet, "h1", "vm-5", "CORP\\bob", false, -2, true)).rejects.toThrow(
      "perte d acces possible",
    );
    expect(u.writes()).toHaveLength(0);
  });

  it("refuses to stop the propagation of the own permission on the root", async () => {
    const t = setup({ username: "jdoe@corp.local" });
    await expect(t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\jdoe", false, 12, false)).rejects.toThrow(
      "perte d acces possible",
    );
    await t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\jdoe", false, 12, false, true);
    expect(t.writes()).toHaveLength(1);
  });

  it("asks confirmation to remove or downgrade a group holding the right on the root", async () => {
    const t = setup({ username: "jdoe@corp.local", rootGroup: true });
    await expect(t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\admins", true)).rejects.toThrow(
      "perte d acces possible",
    );
    await expect(t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\admins", true, -2, true)).rejects.toThrow(
      "perte d acces possible",
    );
    await t.call(IPC.permissionSet, "h1", "group-d1", "CORP\\admins", true, -1, true);
    await t.call(IPC.permissionRemove, "h1", "group-d1", "CORP\\admins", true, true);
    expect(t.writes()).toHaveLength(2);
  });

  it("shows the vCenter refusal of an unknown principal and changes nothing else", async () => {
    const t = setup({
      username: "admin@corp.local",
      setFault: new VimFault("UserNotFound", "faute vCenter UserNotFound: inconnu"),
    });
    await expect(t.call(IPC.permissionSet, "h1", "vm-5", "CORP\\nobody", false, 13, true)).rejects.toThrow(
      "UserNotFound",
    );
    expect(t.writes()).toHaveLength(1);
  });
});
