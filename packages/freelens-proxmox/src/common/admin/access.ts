export interface PveUser {
  userid: string;
  enable: boolean;
  expire?: number;
  firstname?: string;
  lastname?: string;
  email?: string;
  comment?: string;
  groups: string[];
  tokens?: string[];
}

export interface PveGroup {
  groupid: string;
  comment?: string;
  members: string[];
}

export interface PveRole {
  roleid: string;
  privs: string[];
  special: boolean;
}

export interface PveToken {
  tokenid: string;
  comment?: string;
  expire?: number;
  privsep: boolean;
}

export interface AclEntry {
  path: string;
  type: "user" | "group" | "token";
  ugid: string;
  roleid: string;
  propagate: boolean;
}

export interface UserDraft {
  userid: string;
  enable?: boolean;
  expire?: number;
  firstname?: string;
  lastname?: string;
  email?: string;
  comment?: string;
  groups?: string[];
}

export interface TokenOptions {
  comment?: string;
  expire?: number;
  privsep: boolean;
}

export interface AclChange {
  path: string;
  roles: string[];
  users?: string[];
  groups?: string[];
  tokens?: string[];
  propagate: boolean;
  delete: boolean;
}

export interface CreatedToken {
  fullTokenid: string;
  value: string;
}

export interface AuthDomain {
  realm: string;
  type: string;
  comment?: string;
}

const USER_ID = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/;
const GROUP_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const TOKEN_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const ACL_PATH = /^\/[A-Za-z0-9/._-]{0,255}$/;

export const isUserId = (s: unknown): s is string => typeof s === "string" && USER_ID.test(s);
export const isGroupId = (s: unknown): s is string => typeof s === "string" && GROUP_ID.test(s);
export const isRoleId = isGroupId;
export const isTokenName = (s: unknown): s is string => typeof s === "string" && TOKEN_NAME.test(s);
export const isAclPath = (s: unknown): s is string => typeof s === "string" && ACL_PATH.test(s);

const flag = (v: unknown): boolean => v === 1 || v === true || v === "1";
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const list = (v: unknown): string[] =>
  typeof v === "string"
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
    : [];
const rows = (raw: unknown): Record<string, unknown>[] =>
  Array.isArray(raw) ? raw.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];

/** Expire 0 or absent means never: only a positive epoch is kept. */
const expireOf = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

export function parseUsers(raw: unknown): PveUser[] {
  const out: PveUser[] = [];
  for (const r of rows(raw)) {
    if (typeof r.userid !== "string" || r.userid === "") continue;
    const u: PveUser = {
      userid: r.userid,
      enable: r.enable === undefined ? true : flag(r.enable),
      groups: list(r.groups),
    };
    const expire = expireOf(r.expire);
    if (expire !== undefined) u.expire = expire;
    for (const k of ["firstname", "lastname", "email", "comment"] as const) {
      const v = str(r[k]);
      if (v !== undefined) u[k] = v;
    }
    if (Array.isArray(r.tokens)) {
      u.tokens = r.tokens
        .map((t) => (typeof t === "object" && t !== null ? (t as Record<string, unknown>).tokenid : t))
        .filter((t): t is string => typeof t === "string" && t !== "");
    }
    out.push(u);
  }
  return out;
}

export function parseGroups(raw: unknown): PveGroup[] {
  const out: PveGroup[] = [];
  for (const r of rows(raw)) {
    if (typeof r.groupid !== "string" || r.groupid === "") continue;
    const comment = str(r.comment);
    out.push({ groupid: r.groupid, ...(comment !== undefined ? { comment } : {}), members: list(r.users) });
  }
  return out;
}

export function parseRoles(raw: unknown): PveRole[] {
  const out: PveRole[] = [];
  for (const r of rows(raw)) {
    if (typeof r.roleid !== "string" || r.roleid === "") continue;
    out.push({ roleid: r.roleid, privs: list(r.privs), special: flag(r.special) });
  }
  return out;
}

export function parseTokens(raw: unknown): PveToken[] {
  const out: PveToken[] = [];
  for (const r of rows(raw)) {
    if (typeof r.tokenid !== "string" || r.tokenid === "") continue;
    const comment = str(r.comment);
    const expire = expireOf(r.expire);
    out.push({
      tokenid: r.tokenid,
      ...(comment !== undefined ? { comment } : {}),
      ...(expire !== undefined ? { expire } : {}),
      privsep: flag(r.privsep),
    });
  }
  return out;
}

export function parseAcl(raw: unknown): AclEntry[] {
  const out: AclEntry[] = [];
  for (const r of rows(raw)) {
    if (r.type !== "user" && r.type !== "group" && r.type !== "token") continue;
    if (typeof r.path !== "string" || typeof r.ugid !== "string" || typeof r.roleid !== "string") continue;
    out.push({ path: r.path, type: r.type, ugid: r.ugid, roleid: r.roleid, propagate: flag(r.propagate) });
  }
  return out;
}

export function parseDomains(raw: unknown): AuthDomain[] {
  const out: AuthDomain[] = [];
  for (const r of rows(raw)) {
    if (typeof r.realm !== "string" || typeof r.type !== "string") continue;
    const comment = str(r.comment);
    out.push({ realm: r.realm, type: r.type, ...(comment !== undefined ? { comment } : {}) });
  }
  return out;
}

export interface AdminState {
  users: PveUser[];
  /** Tokens of the host user only. */
  tokens: PveToken[];
  roles: PveRole[];
  acl: AclEntry[];
}

const ADMIN_PRIVS = ["Permissions.Modify", "Sys.Modify"];
const isExpiredAt = (expire: number | undefined, now: number): boolean =>
  expire !== undefined && expire > 0 && expire < now;

/**
 * Whether the connection (user@realm!name) keeps Administrator-equivalent rights on /.
 * The user must be enabled and not expired, the token present and not expired. privsep=0: a
 * propagating admin ACL on / for the user or one of its groups. privsep=1: the same AND an admin
 * ACL for the token itself (PVE takes the intersection).
 */
export function hostIsAdmin(state: AdminState, tokenId: string, now: number = Math.floor(Date.now() / 1000)): boolean {
  const [userid, name] = tokenId.split("!");
  if (!userid || !name) return false;
  const user = state.users.find((u) => u.userid === userid);
  if (!user || !user.enable || isExpiredAt(user.expire, now)) return false;
  const token = state.tokens.find((t) => t.tokenid === name);
  if (!token || isExpiredAt(token.expire, now)) return false;
  const adminRole = (roleid: string): boolean =>
    roleid === "Administrator" ||
    ADMIN_PRIVS.every((p) => state.roles.find((r) => r.roleid === roleid)?.privs.includes(p));
  const denied = state.acl.some(
    (e) =>
      e.path === "/" &&
      e.roleid === "NoAccess" &&
      ((e.type === "user" && e.ugid === userid) ||
        (e.type === "group" && user.groups.includes(e.ugid)) ||
        (e.type === "token" && e.ugid === tokenId)),
  );
  if (denied) return false;
  const adminAcl = state.acl.filter((e) => e.path === "/" && e.propagate && adminRole(e.roleid));
  const userAdmin = adminAcl.some(
    (e) => (e.type === "user" && e.ugid === userid) || (e.type === "group" && user.groups.includes(e.ugid)),
  );
  if (!userAdmin) return false;
  return token.privsep ? adminAcl.some((e) => e.type === "token" && e.ugid === tokenId) : true;
}

export const withUser = (s: AdminState, userid: string, patch: Partial<PveUser>): AdminState => ({
  ...s,
  users: s.users.map((u) => {
    if (u.userid !== userid) return u;
    const next = { ...u, ...patch };
    // Expire 0 means never.
    if (patch.expire === 0 || (patch.expire === undefined && "expire" in patch)) delete next.expire;
    return next;
  }),
});

export const withoutUser = (s: AdminState, userid: string): AdminState => ({
  ...s,
  users: s.users.filter((u) => u.userid !== userid),
  acl: s.acl.filter(
    (e) => !(e.type === "user" && e.ugid === userid) && !(e.type === "token" && e.ugid.startsWith(`${userid}!`)),
  ),
});

export const withoutGroup = (s: AdminState, groupid: string): AdminState => ({
  ...s,
  users: s.users.map((u) => ({ ...u, groups: u.groups.filter((g) => g !== groupid) })),
  acl: s.acl.filter((e) => !(e.type === "group" && e.ugid === groupid)),
});

export const withRole = (s: AdminState, roleid: string, privs: string[]): AdminState => ({
  ...s,
  roles: s.roles.some((r) => r.roleid === roleid)
    ? s.roles.map((r) => (r.roleid === roleid ? { ...r, privs } : r))
    : [...s.roles, { roleid, privs, special: false }],
});

export const withoutRole = (s: AdminState, roleid: string): AdminState => ({
  ...s,
  roles: s.roles.filter((r) => r.roleid !== roleid),
  acl: s.acl.filter((e) => e.roleid !== roleid),
});

/** Update (patch) or delete (patch null) a token of the host user, by full token id. */
export const withToken = (
  s: AdminState,
  fullTokenid: string,
  patch: Partial<PveToken> | null,
  hostUser: string,
): AdminState => {
  const [userid, name] = fullTokenid.split("!");
  if (userid !== hostUser) return s;
  if (patch === null) {
    return {
      ...s,
      tokens: s.tokens.filter((t) => t.tokenid !== name),
      acl: s.acl.filter((e) => !(e.type === "token" && e.ugid === fullTokenid)),
    };
  }
  return {
    ...s,
    tokens: s.tokens.map((t) => {
      if (t.tokenid !== name) return t;
      const next = { ...t, ...patch };
      if (patch.expire === 0 || (patch.expire === undefined && "expire" in patch)) delete next.expire;
      return next;
    }),
  };
};

/** ACL change: delete removes the matching entries, otherwise entries are added or overwritten. */
export function withAcl(s: AdminState, c: AclChange): AdminState {
  const targets: { type: AclEntry["type"]; ugid: string }[] = [
    ...(c.users ?? []).map((ugid) => ({ type: "user" as const, ugid })),
    ...(c.groups ?? []).map((ugid) => ({ type: "group" as const, ugid })),
    ...(c.tokens ?? []).map((ugid) => ({ type: "token" as const, ugid })),
  ];
  const same = (e: AclEntry, t: { type: string; ugid: string }, roleid: string): boolean =>
    e.path === c.path && e.type === t.type && e.ugid === t.ugid && e.roleid === roleid;
  const kept = s.acl.filter((e) => !targets.some((t) => c.roles.some((r) => same(e, t, r))));
  if (c.delete) return { ...s, acl: kept };
  const added = targets.flatMap((t) =>
    c.roles.map((roleid) => ({ path: c.path, type: t.type, ugid: t.ugid, roleid, propagate: c.propagate })),
  );
  return { ...s, acl: [...kept, ...added] };
}
