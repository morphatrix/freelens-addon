import {
  hostIsAdmin,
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
  withAcl,
  withoutGroup,
  withoutRole,
  withoutUser,
  withRole,
  withToken,
  withUser,
} from "../common/admin/access";
import {
  checkOptions,
  checkRule,
  fwBase,
  isCidr,
  isDigest,
  isEntryCidr,
  isFwComment,
  isFwName,
  isNodeName,
  levelOf,
  parseAliases,
  parseFwGroups,
  parseFwOptions,
  parseIpsetEntries,
  parseIpsets,
  parseLog,
  parseMacros,
  parseRules,
  parseScope,
} from "../common/admin/firewall";
import {
  checkHaResource,
  checkHaRule,
  checkJournal,
  checkSyslog,
  isCephMissing,
  isHaSid,
  isPackageName,
  isPackageVersion,
  isRuleId,
  parseHaResources,
  parseHaRules,
  parseServices,
  parseUpdates,
  pemCertificates,
  pemKey,
  SERVICE_ACTIONS,
} from "../common/admin/node-admin";
import { IPC_ADMIN } from "../common/ipc-admin";
import { isTokenId } from "../common/validate";

import type {
  AclChange,
  AclEntry,
  AdminState,
  AuthDomain,
  CreatedToken,
  PveGroup,
  PveRole,
  PveToken,
  PveUser,
  TokenOptions,
  UserDraft,
} from "../common/admin/access";
import type {
  FwAlias,
  FwGroup,
  FwIpset,
  FwIpsetEntry,
  FwLogLine,
  FwMacro,
  FwOptions,
  FwRule,
  FwRuleDraft,
  FwScope,
} from "../common/admin/firewall";
import type { AptUpdate, HaResource, HaRule, NodeService } from "../common/admin/node-admin";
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
const CUT = "refuse : cette modification couperait l acces de cette connexion";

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
   * Refuses a change that takes the connection from admin to not admin. The state after the change
   * is simulated from freshly read data. Fail closed: a read error aborts the change.
   */
  const guard = async (hostId: string, mutate: (s: AdminState) => AdminState): Promise<void> => {
    const { tokenId, user } = self(hostId);
    if (!tokenId.includes("!")) return;
    const [acl, roles, users, tokens] = await Promise.all([
      req<unknown>(hostId, "GET", "/access/acl").then(parseAcl),
      readRoles(hostId),
      req<unknown>(hostId, "GET", "/access/users", { full: 1 }).then(parseUsers),
      req<unknown>(hostId, "GET", `/access/users/${user}/token`).then(parseTokens),
    ]);
    const state: AdminState = { users, tokens, roles, acl };
    if (hostIsAdmin(state, tokenId) && !hostIsAdmin(mutate(state), tokenId)) throw new Error(CUT);
  };
  const refuseSelf = (): never => {
    throw new Error(CUT);
  };
  const bool = (v: unknown): boolean => {
    if (typeof v !== "boolean") throw new Error("parametre invalide");
    return v;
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
    const enable = draft.enable === undefined ? undefined : bool(draft.enable);
    const isNewUser = bool(isNew);
    if (id === self(hostId as string).user && (enable === false || isExpired(draft.expire))) refuseSelf();
    if (!isNewUser) {
      const patch: Partial<PveUser> = {};
      if (enable !== undefined) patch.enable = enable;
      if (draft.expire !== undefined) patch.expire = draft.expire;
      if (groups !== undefined) patch.groups = groups;
      await guard(hostId as string, (st) => withUser(st, id, patch));
    }
    const params = compact({
      enable: enable === undefined ? undefined : enable ? 1 : 0,
      expire: draft.expire,
      firstname: draft.firstname,
      lastname: draft.lastname,
      email: draft.email,
      comment: draft.comment,
      groups: groups?.join(","),
    });
    if (isNewUser) await req(hostId as string, "POST", "/access/users", { userid: id, ...params });
    else await req(hostId as string, "PUT", `/access/users/${id}`, params);
  });

  on(IPC_ADMIN.accessUserDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const u = userId(id);
    if (u === self(hostId as string).user) refuseSelf();
    await guard(hostId as string, (st) => withoutUser(st, u));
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
      if (bool(isNew)) await req(hostId as string, "POST", "/access/groups", { groupid: g, ...params });
      else await req(hostId as string, "PUT", `/access/groups/${g}`, params);
    },
  );

  on(IPC_ADMIN.accessGroupDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const g = groupId(id);
    await guard(hostId as string, (st) => withoutGroup(st, g));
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
    await guard(hostId as string, (st) => withRole(st, r, privs as string[]));
    const joined = (privs as string[]).join(",");
    if (existing) await req(hostId as string, "PUT", `/access/roles/${r}`, { privs: joined });
    else await req(hostId as string, "POST", "/access/roles", { roleid: r, privs: joined });
  });

  on(IPC_ADMIN.accessRoleDelete, async (hostId: unknown, id: unknown): Promise<void> => {
    knownHost(hostId);
    const r = roleId(id);
    const existing = (await readRoles(hostId as string)).find((x) => x.roleid === r);
    if (existing?.special) throw new Error("role predefini en lecture seule");
    await guard(hostId as string, (st) => withoutRole(st, r));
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
    return compact({ comment: o.comment, expire: o.expire, privsep: bool(o.privsep) ? 1 : 0 });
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
      const full = `${u}!${t}`;
      const isSelf = full === self(hostId as string).tokenId;
      if (isSelf && isExpired(opts.expire)) refuseSelf();
      const patch: Partial<PveToken> = { privsep: opts.privsep };
      if (opts.expire !== undefined) patch.expire = opts.expire;
      await guard(hostId as string, (st) => withToken(st, full, patch, u));
      await req(hostId as string, "PUT", `/access/users/${u}/token/${t}`, params);
    },
  );

  on(IPC_ADMIN.accessTokenDelete, async (hostId: unknown, id: unknown, name: unknown): Promise<void> => {
    knownHost(hostId);
    const u = userId(id);
    const t = tokenName(name);
    const full = `${u}!${t}`;
    if (full === self(hostId as string).tokenId) refuseSelf();
    await guard(hostId as string, (st) => withToken(st, full, null, u));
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
    const del = bool(change.delete);
    const propagate = bool(change.propagate);
    await guard(hostId as string, (st) =>
      withAcl(st, { path: change.path, roles: change.roles, users, groups, tokens, propagate, delete: del }),
    );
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
        propagate: propagate ? 1 : 0,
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

  // Firewall: cluster, node and guest level.
  const fwScope = (v: unknown, allowGroup = true): FwScope => {
    const sc = parseScope(v);
    if (!allowGroup) levelOf(sc);
    return sc;
  };
  const objectScope = (v: unknown): FwScope => {
    const sc = fwScope(v, false);
    if (sc.kind === "node") throw new Error("alias et ipset absents au niveau noeud");
    return sc;
  };
  const digest = (v: unknown): string => {
    if (!isDigest(v)) throw new Error("digest invalide");
    return v;
  };
  const position = (v: unknown): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 10000) throw new Error("position invalide");
    return v;
  };
  const fwName = (label: string, v: unknown): string => {
    if (!isFwName(v)) throw new Error(`${label} invalide`);
    return v;
  };
  const optComment = (v: unknown): string | undefined => {
    if (v !== undefined && !isFwComment(v)) throw new Error("commentaire invalide");
    return v as string | undefined;
  };
  const macroNames = async (hostId: string): Promise<string[]> =>
    parseMacros(await req<unknown>(hostId, "GET", "/cluster/firewall/macros")).map((m) => m.macro);

  on(IPC_ADMIN.fwOptions, async (hostId: unknown, scope: unknown): Promise<{ options: FwOptions; digest?: string }> => {
    knownHost(hostId);
    const sc = fwScope(scope, false);
    return parseFwOptions(await req<unknown>(hostId as string, "GET", `${fwBase(sc)}/options`), levelOf(sc));
  });

  on(
    IPC_ADMIN.fwOptionsSet,
    async (
      hostId: unknown,
      scope: unknown,
      set: unknown,
      del: unknown,
      dig: unknown,
      confirmAccess: unknown,
    ): Promise<void> => {
      knownHost(hostId);
      const sc = fwScope(scope, false);
      const d = digest(dig);
      const checked = checkOptions(set as Record<string, unknown>, del as string[], sc);
      if (Object.keys(checked.params).length === 0 && checked.del.length === 0) throw new Error("aucune modification");
      if (sc.kind !== "guest" && confirmAccess !== true) {
        if (checked.params.enable === 1) throw new Error("confirmation d acces requise");
        const policy = checked.params.policy_in;
        const risky = policy === "DROP" || policy === "REJECT" || checked.del.includes("policy_in");
        if (risky && checked.params.enable === undefined) {
          const cur = parseFwOptions(await req<unknown>(hostId as string, "GET", `${fwBase(sc)}/options`), levelOf(sc));
          if (cur.options.enable === true) throw new Error("confirmation d acces requise");
        }
      }
      await req(
        hostId as string,
        "PUT",
        `${fwBase(sc)}/options`,
        compact({ ...checked.params, delete: checked.del.length ? checked.del.join(",") : undefined, digest: d }),
      );
    },
  );

  on(IPC_ADMIN.fwRules, async (hostId: unknown, scope: unknown): Promise<FwRule[]> => {
    knownHost(hostId);
    return parseRules(await req<unknown>(hostId as string, "GET", `${fwBase(fwScope(scope))}/rules`));
  });

  on(
    IPC_ADMIN.fwRuleSave,
    async (hostId: unknown, scope: unknown, rule: FwRuleDraft, pos: unknown, dig: unknown): Promise<void> => {
      knownHost(hostId);
      const sc = fwScope(scope);
      const d = digest(dig);
      const p = pos === undefined ? undefined : position(pos);
      const macros =
        typeof rule === "object" && rule !== null && rule.macro !== undefined ? await macroNames(hostId as string) : [];
      const checked = checkRule(rule, sc, macros);
      if (p === undefined) await req(hostId as string, "POST", `${fwBase(sc)}/rules`, { ...checked.params, digest: d });
      else
        await req(hostId as string, "PUT", `${fwBase(sc)}/rules/${p}`, {
          ...checked.params,
          ...(checked.cleared.length ? { delete: checked.cleared.join(",") } : {}),
          digest: d,
        });
    },
  );

  on(
    IPC_ADMIN.fwRuleMove,
    async (hostId: unknown, scope: unknown, pos: unknown, moveto: unknown, dig: unknown): Promise<void> => {
      knownHost(hostId);
      const sc = fwScope(scope);
      await req(hostId as string, "PUT", `${fwBase(sc)}/rules/${position(pos)}`, {
        moveto: position(moveto),
        digest: digest(dig),
      });
    },
  );

  on(IPC_ADMIN.fwRuleDelete, async (hostId: unknown, scope: unknown, pos: unknown, dig: unknown): Promise<void> => {
    knownHost(hostId);
    const sc = fwScope(scope);
    await req(hostId as string, "DELETE", `${fwBase(sc)}/rules/${position(pos)}`, { digest: digest(dig) });
  });

  on(IPC_ADMIN.fwAliases, async (hostId: unknown, scope: unknown): Promise<FwAlias[]> => {
    knownHost(hostId);
    return parseAliases(await req<unknown>(hostId as string, "GET", `${fwBase(objectScope(scope))}/aliases`));
  });

  on(
    IPC_ADMIN.fwAliasSave,
    async (hostId: unknown, scope: unknown, alias: FwAlias, isNew: unknown, dig: unknown): Promise<void> => {
      knownHost(hostId);
      const sc = objectScope(scope);
      if (typeof alias !== "object" || alias === null) throw new Error("alias invalide");
      const name = fwName("alias", alias.name);
      if (!isCidr(alias.cidr)) throw new Error("adresse invalide");
      const comment = optComment(alias.comment);
      if (bool(isNew)) {
        await req(hostId as string, "POST", `${fwBase(sc)}/aliases`, compact({ name, cidr: alias.cidr, comment }));
      } else {
        await req(
          hostId as string,
          "PUT",
          `${fwBase(sc)}/aliases/${name}`,
          compact({ cidr: alias.cidr, comment, digest: digest(dig) }),
        );
      }
    },
  );

  on(IPC_ADMIN.fwAliasDelete, async (hostId: unknown, scope: unknown, name: unknown, dig: unknown): Promise<void> => {
    knownHost(hostId);
    const sc = objectScope(scope);
    await req(hostId as string, "DELETE", `${fwBase(sc)}/aliases/${fwName("alias", name)}`, { digest: digest(dig) });
  });

  on(IPC_ADMIN.fwIpsets, async (hostId: unknown, scope: unknown): Promise<FwIpset[]> => {
    knownHost(hostId);
    return parseIpsets(await req<unknown>(hostId as string, "GET", `${fwBase(objectScope(scope))}/ipset`));
  });

  on(IPC_ADMIN.fwIpsetSave, async (hostId: unknown, scope: unknown, name: unknown, comment: unknown): Promise<void> => {
    knownHost(hostId);
    const sc = objectScope(scope);
    await req(
      hostId as string,
      "POST",
      `${fwBase(sc)}/ipset`,
      compact({ name: fwName("ipset", name), comment: optComment(comment) }),
    );
  });

  on(IPC_ADMIN.fwIpsetDelete, async (hostId: unknown, scope: unknown, name: unknown): Promise<void> => {
    knownHost(hostId);
    const sc = objectScope(scope);
    await req(hostId as string, "DELETE", `${fwBase(sc)}/ipset/${fwName("ipset", name)}`);
  });

  on(IPC_ADMIN.fwIpsetEntries, async (hostId: unknown, scope: unknown, name: unknown): Promise<FwIpsetEntry[]> => {
    knownHost(hostId);
    const sc = objectScope(scope);
    return parseIpsetEntries(
      await req<unknown>(hostId as string, "GET", `${fwBase(sc)}/ipset/${fwName("ipset", name)}`),
    );
  });

  on(
    IPC_ADMIN.fwIpsetEntryAdd,
    async (hostId: unknown, scope: unknown, name: unknown, entry: FwIpsetEntry): Promise<void> => {
      knownHost(hostId);
      const sc = objectScope(scope);
      const n = fwName("ipset", name);
      if (typeof entry !== "object" || entry === null || !isEntryCidr(entry.cidr)) throw new Error("adresse invalide");
      const comment = optComment(entry.comment);
      await req(
        hostId as string,
        "POST",
        `${fwBase(sc)}/ipset/${n}`,
        compact({ cidr: entry.cidr, comment, nomatch: bool(entry.nomatch) ? 1 : 0 }),
      );
    },
  );

  on(
    IPC_ADMIN.fwIpsetEntryDelete,
    async (hostId: unknown, scope: unknown, name: unknown, cidr: unknown, dig: unknown): Promise<void> => {
      knownHost(hostId);
      const sc = objectScope(scope);
      const n = fwName("ipset", name);
      if (!isCidr(cidr)) throw new Error("adresse invalide");
      await req(hostId as string, "DELETE", `${fwBase(sc)}/ipset/${n}/${encodeURIComponent(cidr)}`, {
        digest: digest(dig),
      });
    },
  );

  on(
    IPC_ADMIN.fwGroups,
    async (hostId: unknown): Promise<FwGroup[]> =>
      parseFwGroups(await req<unknown>(knownHost(hostId), "GET", "/cluster/firewall/groups")),
  );

  on(IPC_ADMIN.fwGroupSave, async (hostId: unknown, name: unknown, comment: unknown): Promise<void> => {
    knownHost(hostId);
    await req(
      hostId as string,
      "POST",
      "/cluster/firewall/groups",
      compact({ group: fwName("groupe", name), comment: optComment(comment) }),
    );
  });

  on(IPC_ADMIN.fwGroupDelete, async (hostId: unknown, name: unknown): Promise<void> => {
    knownHost(hostId);
    await req(hostId as string, "DELETE", `/cluster/firewall/groups/${fwName("groupe", name)}`);
  });

  on(
    IPC_ADMIN.fwMacros,
    async (hostId: unknown): Promise<FwMacro[]> =>
      parseMacros(await req<unknown>(knownHost(hostId), "GET", "/cluster/firewall/macros")),
  );

  on(IPC_ADMIN.fwLog, async (hostId: unknown, scope: unknown, limit: unknown, start: unknown): Promise<FwLogLine[]> => {
    knownHost(hostId);
    const sc = fwScope(scope, false);
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("limite invalide");
    if (typeof start !== "number" || !Number.isInteger(start) || start < 0) throw new Error("debut invalide");
    return parseLog(await req<unknown>(hostId as string, "GET", `${fwBase(sc)}/log`, { limit, start }));
  });
  const nodeName = (v: unknown): string => {
    if (!isNodeName(v)) throw new Error("noeud invalide");
    return v;
  };
  const objects = (raw: unknown): Record<string, unknown>[] =>
    Array.isArray(raw) ? raw.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];
  const object = (raw: unknown): Record<string, unknown> =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const readServices = async (hostId: string, node: string): Promise<NodeService[]> =>
    parseServices(await req<unknown>(hostId, "GET", `/nodes/${node}/services`));

  on(
    IPC_ADMIN.haStatus,
    async (hostId: unknown): Promise<Record<string, unknown>[]> =>
      objects(await req<unknown>(knownHost(hostId), "GET", "/cluster/ha/status/current")),
  );

  on(
    IPC_ADMIN.haResources,
    async (hostId: unknown): Promise<HaResource[]> =>
      parseHaResources(await req<unknown>(knownHost(hostId), "GET", "/cluster/ha/resources")),
  );

  on(IPC_ADMIN.haResourceSave, async (hostId: unknown, draft: unknown, isNew: unknown): Promise<void> => {
    knownHost(hostId);
    const c = checkHaResource(draft);
    const create = bool(isNew);
    if (create) await req(hostId as string, "POST", "/cluster/ha/resources", { sid: c.sid, ...c.params });
    else
      await req(
        hostId as string,
        "PUT",
        `/cluster/ha/resources/${c.sid}`,
        compact({ ...c.params, delete: c.cleared.length ? c.cleared.join(",") : undefined }),
      );
  });

  on(IPC_ADMIN.haResourceDelete, async (hostId: unknown, sid: unknown): Promise<void> => {
    knownHost(hostId);
    if (!isHaSid(sid)) throw new Error("ressource invalide");
    await req(hostId as string, "DELETE", `/cluster/ha/resources/${sid}`);
  });

  on(
    IPC_ADMIN.haRules,
    async (hostId: unknown): Promise<HaRule[]> =>
      parseHaRules(await req<unknown>(knownHost(hostId), "GET", "/cluster/ha/rules")),
  );

  on(IPC_ADMIN.haRuleSave, async (hostId: unknown, draft: unknown, isNew: unknown): Promise<void> => {
    knownHost(hostId);
    const c = checkHaRule(draft);
    if (bool(isNew))
      await req(hostId as string, "POST", "/cluster/ha/rules", { type: c.type, rule: c.rule, ...c.params });
    else
      await req(
        hostId as string,
        "PUT",
        `/cluster/ha/rules/${c.rule}`,
        compact({ type: c.type, ...c.params, delete: c.cleared.length ? c.cleared.join(",") : undefined }),
      );
  });

  on(IPC_ADMIN.haRuleDelete, async (hostId: unknown, rule: unknown): Promise<void> => {
    knownHost(hostId);
    if (!isRuleId(rule)) throw new Error("regle invalide");
    await req(hostId as string, "DELETE", `/cluster/ha/rules/${rule}`);
  });

  on(
    IPC_ADMIN.nodeStatus,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>> =>
      object(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/status`)),
  );
  on(
    IPC_ADMIN.nodeDns,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>> =>
      object(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/dns`)),
  );
  on(
    IPC_ADMIN.nodeTime,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>> =>
      object(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/time`)),
  );

  on(IPC_ADMIN.nodeServices, async (hostId: unknown, node: unknown): Promise<NodeService[]> => {
    knownHost(hostId);
    return readServices(hostId as string, nodeName(node));
  });

  on(
    IPC_ADMIN.nodeServiceAction,
    async (hostId: unknown, node: unknown, service: unknown, action: unknown): Promise<string> => {
      knownHost(hostId);
      const n = nodeName(node);
      if (!(SERVICE_ACTIONS as readonly unknown[]).includes(action)) throw new Error("action invalide");
      const known = await readServices(hostId as string, n);
      if (typeof service !== "string" || !known.some((s) => s.name === service)) throw new Error("service inconnu");
      return String(
        await req<unknown>(hostId as string, "POST", `/nodes/${n}/services/${service}/${action as string}`),
      );
    },
  );

  on(IPC_ADMIN.nodeJournal, async (hostId: unknown, node: unknown, opts: unknown): Promise<string[]> => {
    knownHost(hostId);
    const n = nodeName(node);
    const q = checkJournal(opts);
    const lines = await req<unknown>(hostId as string, "GET", `/nodes/${n}/journal`, q);
    return Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string") : [];
  });

  on(
    IPC_ADMIN.nodeSyslog,
    async (hostId: unknown, node: unknown, start: unknown, limit: unknown): Promise<FwLogLine[]> => {
      knownHost(hostId);
      const n = nodeName(node);
      const q = checkSyslog(start, limit);
      return parseLog(await req<unknown>(hostId as string, "GET", `/nodes/${n}/syslog`, q));
    },
  );

  on(
    IPC_ADMIN.aptUpdates,
    async (hostId: unknown, node: unknown): Promise<AptUpdate[]> =>
      parseUpdates(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/apt/update`)),
  );
  on(
    IPC_ADMIN.aptRefresh,
    async (hostId: unknown, node: unknown): Promise<string> =>
      String(await req<unknown>(knownHost(hostId), "POST", `/nodes/${nodeName(node)}/apt/update`)),
  );
  on(
    IPC_ADMIN.aptChangelog,
    async (hostId: unknown, node: unknown, name: unknown, version?: unknown): Promise<string> => {
      knownHost(hostId);
      const n = nodeName(node);
      if (!isPackageName(name)) throw new Error("paquet invalide");
      if (version !== undefined && !isPackageVersion(version)) throw new Error("version invalide");
      const out = await req<unknown>(
        hostId as string,
        "GET",
        `/nodes/${n}/apt/changelog`,
        compact({ name, version: version as string | undefined }),
      );
      return typeof out === "string" ? out : "";
    },
  );
  on(
    IPC_ADMIN.aptRepos,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>> =>
      object(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/apt/repositories`)),
  );
  on(
    IPC_ADMIN.aptVersions,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>[]> =>
      objects(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/apt/versions`)),
  );

  on(
    IPC_ADMIN.certInfo,
    async (hostId: unknown, node: unknown): Promise<Record<string, unknown>[]> =>
      objects(await req<unknown>(knownHost(hostId), "GET", `/nodes/${nodeName(node)}/certificates/info`)),
  );

  /**
   * The private key travels renderer -> main -> PVE in this one call: it is never logged, never put in an
   * error message and never returned. A custom certificate replaces the pveproxy one, so a pinned
   * fingerprint of the host stops matching: the caller tells the user, pinning is not touched here.
   */
  on(
    IPC_ADMIN.certUpload,
    async (hostId: unknown, node: unknown, draft: unknown): Promise<{ restartedProxy: true }> => {
      knownHost(hostId);
      const n = nodeName(node);
      if (typeof draft !== "object" || draft === null) throw new Error("certificat invalide");
      const d = draft as Record<string, unknown>;
      const certificates = pemCertificates(d.certificates);
      const key = d.key === undefined ? undefined : pemKey(d.key);
      const force = bool(d.force);
      await req(
        hostId as string,
        "POST",
        `/nodes/${n}/certificates/custom`,
        compact({ certificates, key, force: force ? 1 : 0, restart: 1 }),
      );
      return { restartedProxy: true };
    },
  );

  on(IPC_ADMIN.certDeleteCustom, async (hostId: unknown, node: unknown): Promise<void> => {
    knownHost(hostId);
    await req(hostId as string, "DELETE", `/nodes/${nodeName(node)}/certificates/custom`, { restart: 1 });
  });

  on(IPC_ADMIN.cephStatus, async (hostId: unknown, node: unknown): Promise<Record<string, unknown> | null> => {
    knownHost(hostId);
    const n = nodeName(node);
    try {
      return object(await req<unknown>(hostId as string, "GET", `/nodes/${n}/ceph/status`));
    } catch (e) {
      if (isCephMissing(e)) return null;
      throw e;
    }
  });
}
