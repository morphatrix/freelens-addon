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
