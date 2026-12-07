import { IPC } from "../common/types";
import { child } from "../common/xml";
import {
  addRoleBody,
  checkPrivIds,
  checkRoleName,
  readPrivilegeCatalog,
  readRoles,
  removeRoleBody,
  updateRoleBody,
} from "./vim/admin";
import { VimFault } from "./vim/soap";

import type { VsPrivilege, VsRole } from "../common/types";
import type { VimCaller } from "./vim/inventory";

export interface AdminDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
}

const roleIdOf = (id: unknown): number => {
  if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("identifiant de role invalide");
  return id;
};

/** vCenter refuses with these faults a role that permissions still use. */
const IN_USE = new Set(["RemoveFailed", "AuthMinimumAdminPermission"]);

/** Roles and privilege catalog of a vCenter; the role is read again before each change. */
export function registerAdminHandlers(deps: AdminDeps): void {
  const { on, knownHost, sessions } = deps;

  on(IPC.adminRoot, async (hostId: string): Promise<string> => {
    knownHost(hostId);
    return (await (await sessions.get(hostId)).serviceContent()).rootFolder;
  });

  on(IPC.rolesList, async (hostId: string): Promise<VsRole[]> => {
    knownHost(hostId);
    return readRoles(await sessions.get(hostId));
  });

  on(IPC.privilegeCatalog, async (hostId: string): Promise<VsPrivilege[]> => {
    knownHost(hostId);
    return readPrivilegeCatalog(await sessions.get(hostId));
  });

  on(IPC.roleCreate, async (hostId: string, name: unknown, privIds: unknown): Promise<number> => {
    knownHost(hostId);
    const n = checkRoleName(name);
    const s = await sessions.get(hostId);
    const ids = checkPrivIds(privIds, await readPrivilegeCatalog(s));
    if ((await readRoles(s)).some((r) => r.name.toLowerCase() === n.toLowerCase())) {
      throw new Error("un role porte deja ce nom");
    }
    const am = (await s.serviceContent()).authorizationManager;
    const resp = await s.call(addRoleBody(am, n, ids));
    const id = Number(child(resp, "returnval")?.text.trim());
    if (!Number.isInteger(id)) throw new Error("reponse inattendue du vCenter");
    return id;
  });

  on(IPC.roleUpdate, async (hostId: string, roleId: unknown, name: unknown, privIds: unknown): Promise<void> => {
    knownHost(hostId);
    const rid = roleIdOf(roleId);
    const n = checkRoleName(name);
    const s = await sessions.get(hostId);
    const ids = checkPrivIds(privIds, await readPrivilegeCatalog(s));
    const roles = await readRoles(s);
    const cur = roles.find((r) => r.id === rid);
    if (!cur) throw new Error("role introuvable");
    if (cur.system) throw new Error("role systeme en lecture seule");
    if (roles.some((r) => r.id !== rid && r.name.toLowerCase() === n.toLowerCase())) {
      throw new Error("un role porte deja ce nom");
    }
    await s.call(updateRoleBody((await s.serviceContent()).authorizationManager, rid, n, ids));
  });

  on(IPC.roleRemove, async (hostId: string, roleId: unknown): Promise<void> => {
    knownHost(hostId);
    const rid = roleIdOf(roleId);
    const s = await sessions.get(hostId);
    const cur = (await readRoles(s)).find((r) => r.id === rid);
    if (!cur) throw new Error("role introuvable");
    if (cur.system) throw new Error("role systeme en lecture seule");
    try {
      await s.call(removeRoleBody((await s.serviceContent()).authorizationManager, rid));
    } catch (e) {
      if (e instanceof VimFault && IN_USE.has(e.fault)) {
        throw new Error("retrait refuse : role utilise par des permissions");
      }
      throw e;
    }
  });
}
