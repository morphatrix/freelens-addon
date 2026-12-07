import { lockoutRisk, roleLosesAdmin, sameAccount } from "../common/permissions";
import { IPC } from "../common/types";
import { child, text } from "../common/xml";
import {
  acknowledgeAlarmBody,
  addRoleBody,
  checkAlarmRef,
  checkEntity,
  checkPrincipal,
  checkPrivIds,
  checkRoleName,
  readAllPermissions,
  readEntityPermissions,
  readLicenses,
  readPrivilegeCatalog,
  readRoles,
  readRootStatus,
  readTriggeredAlarms,
  removePermissionBody,
  removeRoleBody,
  resetAlarmBody,
  setPermissionBody,
  updateRoleBody,
} from "./vim/admin";
import { fetchPropNodes } from "./vim/props";
import { VimFault } from "./vim/soap";

import type { VsAlarm, VsLicenses, VsPermission, VsPrivilege, VsRole } from "../common/types";
import type { VimCaller } from "./vim/inventory";

export interface AdminDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  /** Username configured for the host (the connected user); never the password. */
  hostUsername?: (hostId: string) => string | undefined;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
}

const roleIdOf = (id: unknown): number => {
  if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("identifiant de role invalide");
  return id;
};

/** Refusal of a change that takes the connected user their right to change permissions, unless confirmed. */
const LOCKOUT = "perte d acces possible : confirmation requise";

/** vCenter refuses with these faults a role that permissions still use. */
const IN_USE = new Set(["RemoveFailed", "AuthMinimumAdminPermission"]);

/** Roles and privilege catalog of a vCenter; the role is read again before each change. */
export function registerAdminHandlers(deps: AdminDeps): void {
  const { on, knownHost, sessions, hostUsername } = deps;

  /** Real account of the session (DOMAIN\\name), read once per vCenter session: a relogin changes sessionKey. */
  const sessionUser = new Map<string, { key: string; user: string | undefined }>();
  const sessionAccount = async (hostId: string, s: VimCaller): Promise<string | undefined> => {
    const key = s.sessionKey();
    const hit = sessionUser.get(hostId);
    if (hit && key !== "" && hit.key === key) return hit.user;
    let user: string | undefined;
    try {
      const sm = (await s.serviceContent()).sessionManager;
      const cur = (await fetchPropNodes(s, "SessionManager", sm, ["currentSession"])).get("currentSession");
      user = (cur && text(cur, "userName")?.trim()) || undefined;
    } catch {
      // The configured login stays the only candidate.
    }
    if (key !== "") sessionUser.set(hostId, { key, user });
    return user;
  };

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

  on(
    IPC.roleUpdate,
    async (hostId: string, roleId: unknown, name: unknown, privIds: unknown, confirmSelf?: unknown): Promise<void> => {
      knownHost(hostId);
      const rid = roleIdOf(roleId);
      const n = checkRoleName(name);
      const s = await sessions.get(hostId);
      const roles = await readRoles(s);
      const cur = roles.find((r) => r.id === rid);
      if (!cur) throw new Error("role introuvable");
      if (cur.system) throw new Error("role systeme en lecture seule");
      const ids = checkPrivIds(privIds, await readPrivilegeCatalog(s), cur.privileges);
      if (roles.some((r) => r.id !== rid && r.name.toLowerCase() === n.toLowerCase())) {
        throw new Error("un role porte deja ce nom");
      }
      // Fails closed: the role may be the one that gives the connected user their administration rights.
      if (confirmSelf !== true && roleLosesAdmin(cur, ids)) throw new Error(LOCKOUT);
      await s.call(updateRoleBody((await s.serviceContent()).authorizationManager, rid, n, ids));
    },
  );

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

  on(IPC.permissionsAll, async (hostId: string): Promise<VsPermission[]> => {
    knownHost(hostId);
    return readAllPermissions(await sessions.get(hostId));
  });

  on(IPC.permissionsOf, async (hostId: string, entity: unknown): Promise<VsPermission[]> => {
    knownHost(hostId);
    return readEntityPermissions(await sessions.get(hostId), checkEntity(entity), true);
  });

  // Lockout guard, fails closed: see lockoutRisk. The connected user is the configured login and the real session account; group
  // membership cannot be known, so group permissions carrying the right on the root or a datacenter need confirmation.
  const guardSelf = async (
    s: VimCaller,
    hostId: string,
    entity: { id: string; type: string },
    principal: string,
    group: boolean,
    next: VsRole | undefined,
    nextPropagate: boolean | undefined,
    confirmSelf: unknown,
  ): Promise<void> => {
    if (confirmSelf === true) return;
    const direct = (await readEntityPermissions(s, entity, false)).find(
      (p) => p.entity === entity.id && p.group === group && sameAccount(p.principal, principal),
    );
    const roles = await readRoles(s);
    const risk = lockoutRisk({
      self: [hostUsername?.(hostId), await sessionAccount(hostId, s)],
      principal,
      group,
      entity: entity.id,
      root: (await s.serviceContent()).rootFolder,
      current: direct && { propagate: direct.propagate, role: roles.find((r) => r.id === direct.roleId) },
      next,
      ...(nextPropagate === undefined ? {} : { nextPropagate }),
    });
    if (risk !== undefined) throw new Error(LOCKOUT);
  };

  on(
    IPC.permissionSet,
    async (
      hostId: string,
      entity: unknown,
      principal: unknown,
      group: unknown,
      roleId: unknown,
      propagate: unknown,
      confirmSelf?: unknown,
    ): Promise<void> => {
      knownHost(hostId);
      const ent = checkEntity(entity);
      const who = checkPrincipal(principal);
      if (typeof group !== "boolean" || typeof propagate !== "boolean") throw new Error("parametre invalide");
      const rid = roleIdOf(roleId);
      const s = await sessions.get(hostId);
      const role = (await readRoles(s)).find((r) => r.id === rid);
      if (!role) throw new Error("role introuvable");
      await guardSelf(s, hostId, ent, who, group, role, propagate, confirmSelf);
      await s.call(setPermissionBody((await s.serviceContent()).authorizationManager, ent, who, group, rid, propagate));
    },
  );

  on(
    IPC.permissionRemove,
    async (
      hostId: string,
      entity: unknown,
      principal: unknown,
      group: unknown,
      confirmSelf?: unknown,
    ): Promise<void> => {
      knownHost(hostId);
      const ent = checkEntity(entity);
      const who = checkPrincipal(principal);
      if (typeof group !== "boolean") throw new Error("parametre invalide");
      const s = await sessions.get(hostId);
      await guardSelf(s, hostId, ent, who, group, undefined, undefined, confirmSelf);
      await s.call(removePermissionBody((await s.serviceContent()).authorizationManager, ent, who, group));
    },
  );

  on(IPC.healthRoot, async (hostId: string): Promise<string> => {
    knownHost(hostId);
    return readRootStatus(await sessions.get(hostId));
  });

  on(IPC.alarmsTriggered, async (hostId: string): Promise<VsAlarm[]> => {
    knownHost(hostId);
    return readTriggeredAlarms(await sessions.get(hostId));
  });

  const alarmCall = async (
    hostId: string,
    alarm: unknown,
    entity: unknown,
    body: (am: string, a: string, e: { id: string; type: string }) => string,
  ): Promise<void> => {
    knownHost(hostId);
    const ref = checkAlarmRef(alarm, entity);
    const s = await sessions.get(hostId);
    const am = (await s.serviceContent()).alarmManager;
    if (!am) throw new Error("gestionnaire d alarmes indisponible");
    await s.call(body(am, ref.alarm, ref.entity));
  };

  on(
    IPC.alarmAcknowledge,
    (hostId: string, alarm: unknown, entity: unknown): Promise<void> =>
      alarmCall(hostId, alarm, entity, acknowledgeAlarmBody),
  );

  on(
    IPC.alarmReset,
    (hostId: string, alarm: unknown, entity: unknown): Promise<void> =>
      alarmCall(hostId, alarm, entity, resetAlarmBody),
  );

  on(IPC.licensesList, async (hostId: string): Promise<VsLicenses> => {
    knownHost(hostId);
    return readLicenses(await sessions.get(hostId));
  });
}
