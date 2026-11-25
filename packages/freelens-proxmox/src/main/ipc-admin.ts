import {
  isAclPath,
  isGroupId,
  isRoleId,
  isTokenName,
  isUserId,
  parseAcl,
  parseDomains,
  parseGroups,
  parseRoles,
  parseTokens,
  parseUsers,
} from "../common/admin/access";
import { IPC_ADMIN } from "../common/ipc-admin";
import { isTokenId } from "../common/validate";

import type {
  AclChange,
  AclEntry,
  AuthDomain,
  CreatedToken,
  PveGroup,
  PveRole,
  PveToken,
  PveUser,
  TokenOptions,
  UserDraft,
} from "../common/admin/access";
import type { HostRegistry } from "./hosts/registry";
import type { PveTransport } from "./pve/client";

export interface AdminDeps {
  registry: Pick<HostRegistry, "get">;
  transport: (hostId: string) => Promise<PveTransport>;
  /** Diagnostic sink. Never receives a token secret. */
  log?: (message: string) => void;
}

type Params = Record<string, string | number | boolean>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ADMIN_PRIVS = ["Permissions.Modify", "Sys.Modify"];
const LOCKED = "anti-verrouillage";

const nowSec = (): number => Math.floor(Date.now() / 1000);
const isExpired = (expire: unknown): boolean => typeof expire === "number" && expire > 0 && expire < nowSec();
const checkExpire = (expire: unknown): void => {
  if (expire !== undefined && (!Number.isInteger(expire) || (expire as number) < 0))
    throw new Error("expiration invalide");
};
const checkText = (label: string, v: unknown): void => {
  if (v !== undefined && (typeof v !== "string" || v.length > 255 || /[\u0000-\u001F\u007F]/.test(v))) {
    throw new Error(`${label} invalide`);
  }
};
const compact = (o: Record<string, string | number | boolean | undefined>): Params =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Params;

export function registerAdminHandlers(on: (ch: string, fn: (...a: any[]) => unknown) => void, deps: AdminDeps): void {
  const { registry } = deps;
  const log = deps.log ?? (() => undefined);

  const knownHost = (id: unknown): string => {
    if (typeof id !== "string" || !registry.get(id)) throw new Error("hote inconnu");
    return id;
  };
  const req = async <T>(hostId: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, params?: Params) =>
    (await deps.transport(hostId)).request<T>(method, path, params);
  const userId = (v: unknown): string => {
    if (!isUserId(v)) throw new Error("utilisateur invalide");
    return v;
  };
  const groupId = (v: unknown): string => {
    if (!isGroupId(v)) throw new Error("groupe invalide");
    return v;
  };
  const roleId = (v: unknown): string => {
    if (!isRoleId(v)) throw new Error("role invalide");
    return v;
  };
  const tokenName = (v: unknown): string => {
    if (!isTokenName(v)) throw new Error("jeton invalide");
    return v;
  };
  const self = (hostId: string): { tokenId: string; user: string } => {
    const tokenId = registry.get(hostId)?.tokenId ?? "";
    return { tokenId, user: tokenId.split("!")[0] ?? "" };
  };

  const readRoles = async (hostId: string): Promise<PveRole[]> =>
    parseRoles(await req<unknown>(hostId, "GET", "/access/roles"));
  const privilegesOf = (roles: PveRole[]): string[] => [...new Set(roles.flatMap((r) => r.privs))].sort();

  /**
   * Entries that give the connection Administrator-equivalent rights on /: the host token, its user,
   * or a group of that user, with propagation, and a role that is Administrator or holds
   * Permissions.Modify and Sys.Modify.
   */
  const adminEntries = (acl: AclEntry[], roles: PveRole[], tokenId: string, user: string, groups: string[]) =>
    acl.filter((e) => {
      if (e.path !== "/" || !e.propagate) return false;
      const principal =
        (e.type === "token" && e.ugid === tokenId) ||
        (e.type === "user" && e.ugid === user) ||
        (e.type === "group" && groups.includes(e.ugid));
      if (!principal) return false;
      if (e.roleid === "Administrator") return true;
      const privs = roles.find((r) => r.roleid === e.roleid)?.privs ?? [];
      return ADMIN_PRIVS.every((p) => privs.includes(p));
    });

  /** Refuses a change when it removes the last administrator-equivalent entry of the connection. */
  const guardAcl = async (
    hostId: string,
    removed: (e: AclEntry) => boolean,
    groupsAfter?: (current: string[]) => string[],
  ): Promise<void> => {
    const { tokenId, user } = self(hostId);
    if (!tokenId) return;
    const [acl, roles, users] = await Promise.all([
      req<unknown>(hostId, "GET", "/access/acl").then(parseAcl),
      readRoles(hostId),
      req<unknown>(hostId, "GET", "/access/users", { full: 1 }).then(parseUsers),
    ]);
    const groups = users.find((u) => u.userid === user)?.groups ?? [];
    const before = adminEntries(acl, roles, tokenId, user, groups);
    if (before.length === 0) return;
    const after = adminEntries(
      acl.filter((e) => !removed(e)),
      roles,
      tokenId,
      user,
      groupsAfter ? groupsAfter(groups) : groups,
    );
    if (after.length === 0) {
      throw new Error(`${LOCKED}: cette modification retirerait a la connexion ses droits Administrator sur /`);
    }
  };
  const refuseSelf = (what: string): never => {
    throw new Error(`${LOCKED}: ${what} utilise par cette connexion`);
  };

  on(
    IPC_ADMIN.accessUsers,
    async (hostId: unknown): Promise<PveUser[]> =>
      parseUsers(await req<unknown>(knownHost(hostId), "GET", "/access/users", { full: 1 })),
  );

  on(IPC_ADMIN.accessUserSave, async (hostId: unknown, draft: UserDraft, isNew: unknown): Promise<void> => {
    knownHost(hostId);
    if (typeof draft !== "object" || draft === null) throw new Error("utilisateur invalide");
    const id = userId(draft.userid);
    checkExpire(draft.expire);
    for (const k of ["firstname", "lastname", "email", "comment"] as const) checkText(k, draft[k]);
    const groups = draft.groups;
    if (groups !== undefined) {
      if (!Array.isArray(groups)) throw new Error("groupe invalide");
      for (const g of groups) groupId(g);
    }
    if (id === self(hostId as string).user) {
      if (draft.enable === false || isExpired(draft.expire)) refuseSelf("utilisateur");
      if (groups !== undefined)
        await guardAcl(
          hostId as string,
          () => false,
          () => groups,
        );
    }
    const params = compact({
      enable: draft.enable === undefined ? undefined : draft.enable ? 1 : 0,
      expire: draft.expire,
      firstname: draft.firstname,
      lastname: draft.lastname,
      email: draft.email,
      comment: draft.comment,
      groups: groups?.join(","),
    });
    if (isNew === true) await req(hostId as string, "POST", "/access/users", { userid: id, ...params });
    else await req(hostId as string, "PUT", `/access/users/${id}`, params);
  });

  on(IPC_ADMIN.accessUserDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const u = userId(id);
    if (u === self(hostId as string).user) refuseSelf("utilisateur");
    await req(hostId as string, "DELETE", `/access/users/${u}`);
  });

  on(
    IPC_ADMIN.accessGroups,
    async (hostId: unknown): Promise<PveGroup[]> =>
      parseGroups(await req<unknown>(knownHost(hostId), "GET", "/access/groups")),
  );

  on(
    IPC_ADMIN.accessGroupSave,
    async (hostId: unknown, id: unknown, comment: unknown, isNew: unknown): Promise<void> => {
      knownHost(hostId);
      const g = groupId(id);
      checkText("commentaire", comment);
      const params = compact({ comment: comment as string | undefined });
      if (isNew === true) await req(hostId as string, "POST", "/access/groups", { groupid: g, ...params });
      else await req(hostId as string, "PUT", `/access/groups/${g}`, params);
    },
  );

  on(IPC_ADMIN.accessGroupDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const g = groupId(id);
    await guardAcl(hostId as string, (e) => e.type === "group" && e.ugid === g);
    await req(hostId as string, "DELETE", `/access/groups/${g}`);
  });

  on(IPC_ADMIN.accessRoles, async (hostId: unknown): Promise<PveRole[]> => readRoles(knownHost(hostId)));

  on(IPC_ADMIN.accessRoleSave, async (hostId: unknown, id: unknown, privs: unknown): Promise<void> => {
    knownHost(hostId);
    const r = roleId(id);
    if (!Array.isArray(privs)) throw new Error("privilege inconnu");
    const roles = await readRoles(hostId as string);
    const known = privilegesOf(roles);
    for (const p of privs) if (typeof p !== "string" || !known.includes(p)) throw new Error("privilege inconnu");
    const existing = roles.find((x) => x.roleid === r);
    if (existing?.special) throw new Error("role predefini en lecture seule");
    const joined = (privs as string[]).join(",");
    if (existing) await req(hostId as string, "PUT", `/access/roles/${r}`, { privs: joined });
    else await req(hostId as string, "POST", "/access/roles", { roleid: r, privs: joined });
  });

  on(IPC_ADMIN.accessRoleDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const r = roleId(id);
    const existing = (await readRoles(hostId as string)).find((x) => x.roleid === r);
    if (existing?.special) throw new Error("role predefini en lecture seule");
    await guardAcl(hostId as string, (e) => e.roleid === r);
    await req(hostId as string, "DELETE", `/access/roles/${r}`);
  });

  on(IPC_ADMIN.accessTokens, async (hostId: unknown, id: unknown): Promise<PveToken[]> => {
    knownHost(hostId);
    return parseTokens(await req<unknown>(hostId as string, "GET", `/access/users/${userId(id)}/token`));
  });

  const tokenParams = (o: TokenOptions): Params => {
    if (typeof o !== "object" || o === null) throw new Error("jeton invalide");
    checkExpire(o.expire);
    checkText("commentaire", o.comment);
    return compact({ comment: o.comment, expire: o.expire, privsep: o.privsep ? 1 : 0 });
  };

  on(
    IPC_ADMIN.accessTokenCreate,
    async (hostId: unknown, id: unknown, name: unknown, opts: TokenOptions): Promise<CreatedToken> => {
      knownHost(hostId);
      const u = userId(id);
      const t = tokenName(name);
      const params = tokenParams(opts);
      let res: unknown;
      try {
        res = await req<unknown>(hostId as string, "POST", `/access/users/${u}/token/${t}`, params);
      } catch (e) {
        // The secret exists only in a successful answer; scrub anything secret-shaped anyway.
        throw new Error((e instanceof Error ? e.message : String(e)).replace(UUID, "***"));
      }
      const r = (res ?? {}) as Record<string, unknown>;
      const full = r["full-tokenid"];
      if (typeof full !== "string" || !isTokenId(full) || typeof r.value !== "string" || r.value === "") {
        throw new Error("reponse inattendue de Proxmox");
      }
      log(`access: jeton cree ${full} sur ${hostId as string}`);
      return { fullTokenid: full, value: r.value };
    },
  );

  on(
    IPC_ADMIN.accessTokenUpdate,
    async (hostId: unknown, id: unknown, name: unknown, opts: TokenOptions): Promise<void> => {
      knownHost(hostId);
      const u = userId(id);
      const t = tokenName(name);
      const params = tokenParams(opts);
      if (`${u}!${t}` === self(hostId as string).tokenId && isExpired(opts.expire)) refuseSelf("jeton");
      await req(hostId as string, "PUT", `/access/users/${u}/token/${t}`, params);
    },
  );

  on(IPC_ADMIN.accessTokenDelete, async (hostId: unknown, id: unknown, name: unknown): Promise<void> => {
    knownHost(hostId);
    const u = userId(id);
    const t = tokenName(name);
    if (`${u}!${t}` === self(hostId as string).tokenId) refuseSelf("jeton");
    await req(hostId as string, "DELETE", `/access/users/${u}/token/${t}`);
  });

  on(
    IPC_ADMIN.accessAcl,
    async (hostId: unknown): Promise<AclEntry[]> =>
      parseAcl(await req<unknown>(knownHost(hostId), "GET", "/access/acl")),
  );

  on(IPC_ADMIN.accessAclSet, async (hostId: unknown, change: AclChange): Promise<void> => {
    knownHost(hostId);
    if (typeof change !== "object" || change === null) throw new Error("acl invalide");
    if (!isAclPath(change.path)) throw new Error("chemin invalide");
    if (!Array.isArray(change.roles) || change.roles.length === 0) throw new Error("role invalide");
    for (const r of change.roles) roleId(r);
    const principals = (v: unknown, check: (x: unknown) => unknown): string[] | undefined => {
      if (v === undefined) return undefined;
      if (!Array.isArray(v)) throw new Error("beneficiaire invalide");
      for (const x of v) check(x);
      return v as string[];
    };
    const users = principals(change.users, userId);
    const groups = principals(change.groups, groupId);
    const tokens = principals(change.tokens, (x) => {
      if (!isTokenId(x)) throw new Error("jeton invalide");
    });
    if (!users?.length && !groups?.length && !tokens?.length) throw new Error("beneficiaire requis");
    const del = change.delete === true;
    if (del) {
      await guardAcl(
        hostId as string,
        (e) =>
          e.path === change.path &&
          change.roles.includes(e.roleid) &&
          ((e.type === "user" && !!users?.includes(e.ugid)) ||
            (e.type === "group" && !!groups?.includes(e.ugid)) ||
            (e.type === "token" && !!tokens?.includes(e.ugid))),
      );
    }
    await req(
      hostId as string,
      "PUT",
      "/access/acl",
      compact({
        path: change.path,
        roles: change.roles.join(","),
        users: users?.length ? users.join(",") : undefined,
        groups: groups?.length ? groups.join(",") : undefined,
        tokens: tokens?.length ? tokens.join(",") : undefined,
        propagate: change.propagate ? 1 : 0,
        delete: del ? 1 : undefined,
      }),
    );
  });

  on(
    IPC_ADMIN.accessPrivileges,
    async (hostId: unknown): Promise<string[]> => privilegesOf(await readRoles(knownHost(hostId))),
  );

  on(
    IPC_ADMIN.accessDomains,
    async (hostId: unknown): Promise<AuthDomain[]> =>
      parseDomains(await req<unknown>(knownHost(hostId), "GET", "/access/domains")),
  );
}
