import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerAdminHandlers } from "./ipc-admin";
import { VimFault } from "./vim/soap";

const RP = (name: string, val: string) =>
  `<RetrievePropertiesExResponse><returnval><objects><obj type="AuthorizationManager">AuthorizationManager</obj><propSet><name>${name}</name><val>${val}</val></propSet></objects></returnval></RetrievePropertiesExResponse>`;
const role = (id: number, name: string, privs: string[], system?: boolean) =>
  `<AuthorizationRole><roleId>${id}</roleId>${system === undefined ? "" : `<system>${system}</system>`}<name>${name}</name><info><label>${name}</label><summary>sum ${name}</summary></info>${privs.map((p) => `<privilege>${p}</privilege>`).join("")}</AuthorizationRole>`;
const priv = (id: string, group?: string) =>
  `<AuthorizationPrivilege><privId>${id}</privId><onParent>false</onParent><name>${id.split(".").pop()}</name>${group ? `<privGroupName>${group}</privGroupName>` : ""}</AuthorizationPrivilege>`;

function setup(removeFault?: VimFault) {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const answer = (b: string): string => {
    if (b.includes("<pathSet>roleList</pathSet>")) {
      return RP(
        "roleList",
        role(-1, "Admin", ["System.Read"], true) +
          role(-9, "Weird", [], undefined) +
          role(12, "Custom", ["Alarm.Create", "System.Read", "Legacy.Gone"]) +
          role(14, "Admins", ["Authorization.ModifyPermissions", "Authorization.ModifyRoles", "Alarm.Create"]) +
          role(13, "Flagged", [], true),
      );
    }
    if (b.includes("<pathSet>privilegeList</pathSet>")) {
      return RP(
        "privilegeList",
        priv("Alarm.Create", "Alarm") +
          priv("Alarm.Delete", "Alarm") +
          priv("Authorization.ModifyPermissions", "Authorization") +
          priv("Authorization.ModifyRoles", "Authorization") +
          priv("Folder.Create") +
          priv("System.Read", "System") +
          priv("System.View", "System") +
          priv("System.Anonymous", "System"),
      );
    }
    if (b.startsWith("<AddAuthorizationRole>"))
      return "<AddAuthorizationRoleResponse><returnval>77</returnval></AddAuthorizationRoleResponse>";
    return "<R/>";
  };
  registerAdminHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: {
      get: async () =>
        ({
          serviceContent: async () => ({
            propertyCollector: "pc",
            authorizationManager: "AuthorizationManager",
            rootFolder: "group-d1",
          }),
          sessionKey: () => "k",
          call: async (b: string) => {
            bodies.push(b);
            if (removeFault && b.startsWith("<RemoveAuthorizationRole>")) throw removeFault;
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
  const writes = () => bodies.filter((b) => /^<(Add|Update|Remove)AuthorizationRole>/.test(b));
  return { call, writes };
}

describe("admin handlers", () => {
  it("returns the root folder", async () => {
    expect(await setup().call(IPC.adminRoot, "h1")).toBe("group-d1");
    await expect(setup().call(IPC.adminRoot, "x")).rejects.toThrow("hote inconnu");
  });

  it("lists roles, flagging negative ids and system=true as system", async () => {
    const roles = (await setup().call(IPC.rolesList, "h1")) as { id: number; system: boolean; summary: string }[];
    expect(roles.map((r) => [r.id, r.system])).toEqual([
      [-1, true],
      [-9, true],
      [12, false],
      [14, false],
      [13, true],
    ]);
    expect(roles[2]).toEqual({
      id: 12,
      name: "Custom",
      summary: "sum Custom",
      system: false,
      privileges: ["Alarm.Create", "System.Read", "Legacy.Gone"],
    });
  });

  it("reads the privilege catalog with group, falling back on the prefix", async () => {
    const cat = (await setup().call(IPC.privilegeCatalog, "h1")) as { id: string; group: string }[];
    expect(cat.find((p) => p.id === "Folder.Create")?.group).toBe("Folder");
    expect(cat.find((p) => p.id === "Alarm.Delete")?.group).toBe("Alarm");
  });

  it("creates a role with the always-included privileges, once per distinct id", async () => {
    const t = setup();
    expect(await t.call(IPC.roleCreate, "h1", "  Nouveau ", ["Alarm.Create", "Alarm.Create"])).toBe(77);
    const w = t.writes()[0] ?? "";
    expect(w).toContain("<name>Nouveau</name>");
    expect(w.match(/<privIds>/g)).toHaveLength(4);
    for (const p of ["System.Anonymous", "System.Read", "System.View", "Alarm.Create"]) {
      expect(w).toContain(`<privIds>${p}</privIds>`);
    }
  });

  it("refuses bad names, unknown privileges and duplicate names without writing", async () => {
    const t = setup();
    await expect(t.call(IPC.roleCreate, "h1", "", [])).rejects.toThrow("nom de role invalide");
    await expect(t.call(IPC.roleCreate, "h1", "a\nb", [])).rejects.toThrow("nom de role invalide");
    await expect(t.call(IPC.roleCreate, "h1", "N", ["Nope.X"])).rejects.toThrow("privilege inconnu");
    await expect(t.call(IPC.roleCreate, "h1", "N", ["<x>"])).rejects.toThrow("privilege invalide");
    await expect(t.call(IPC.roleCreate, "h1", "N", "x")).rejects.toThrow("liste de privileges invalide");
    await expect(t.call(IPC.roleCreate, "h1", "custom", [])).rejects.toThrow("deja ce nom");
    expect(t.writes()).toHaveLength(0);
  });

  it("updates a custom role and refuses system roles and unknown ids", async () => {
    const t = setup();
    await t.call(IPC.roleUpdate, "h1", 12, "Custom2", ["Folder.Create"]);
    expect(t.writes()[0]).toContain("<roleId>12</roleId><newName>Custom2</newName>");
    await expect(t.call(IPC.roleUpdate, "h1", -1, "X", [])).rejects.toThrow("role systeme");
    await expect(t.call(IPC.roleUpdate, "h1", 13, "X", [])).rejects.toThrow("role systeme");
    await expect(t.call(IPC.roleUpdate, "h1", 99, "X", [])).rejects.toThrow("role introuvable");
    await expect(t.call(IPC.roleUpdate, "h1", "12", "X", [])).rejects.toThrow("identifiant de role invalide");
    await expect(t.call(IPC.roleUpdate, "h1", 12, "admin", [])).rejects.toThrow("deja ce nom");
    expect(t.writes()).toHaveLength(1);
  });

  it("keeps a privilege the role already holds even when the catalog lacks it, and refuses other unknown ones", async () => {
    const t = setup();
    await t.call(IPC.roleUpdate, "h1", 12, "Custom", ["Legacy.Gone", "Folder.Create"]);
    expect(t.writes()[0]).toContain("<privIds>Legacy.Gone</privIds>");
    await expect(t.call(IPC.roleUpdate, "h1", 12, "Custom", ["Other.Gone"])).rejects.toThrow("privilege inconnu");
  });

  it("refuses a role edit that drops an admin privilege unless confirmed", async () => {
    const t = setup();
    await expect(t.call(IPC.roleUpdate, "h1", 14, "Admins", ["Alarm.Create"])).rejects.toThrow("perte d acces");
    await expect(
      t.call(IPC.roleUpdate, "h1", 14, "Admins", ["Authorization.ModifyPermissions", "Alarm.Create"]),
    ).rejects.toThrow("perte d acces");
    expect(t.writes()).toHaveLength(0);
    await t.call(IPC.roleUpdate, "h1", 14, "Admins", ["Alarm.Create"], true);
    await t.call(IPC.roleUpdate, "h1", 14, "Admins", ["Authorization.ModifyPermissions", "Authorization.ModifyRoles"]);
    expect(t.writes()).toHaveLength(2);
  });

  it("removes with failIfUsed, refuses system roles", async () => {
    const t = setup();
    await t.call(IPC.roleRemove, "h1", 12);
    expect(t.writes()[0]).toContain("<roleId>12</roleId><failIfUsed>true</failIfUsed>");
    await expect(t.call(IPC.roleRemove, "h1", -1)).rejects.toThrow("role systeme");
    await expect(t.call(IPC.roleRemove, "h1", 99)).rejects.toThrow("role introuvable");
    expect(t.writes()).toHaveLength(1);
  });

  it("translates the vCenter refusal of a used role", async () => {
    const t = setup(new VimFault("RemoveFailed", "faute vCenter RemoveFailed: x"));
    await expect(t.call(IPC.roleRemove, "h1", 12)).rejects.toThrow("role utilise par des permissions");
  });
});
