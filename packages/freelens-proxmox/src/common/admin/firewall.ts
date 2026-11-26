export type FwScope =
  | { kind: "cluster" }
  | { kind: "node"; node: string }
  | { kind: "guest"; node: string; type: "qemu" | "lxc"; vmid: number }
  /** Rules of a cluster security group: only the rules, aliases and ipsets live elsewhere. */
  | { kind: "group"; group: string };

export interface FwRuleDraft {
  type: "in" | "out" | "group";
  /** ACCEPT, DROP or REJECT; the group name for type group. */
  action: string;
  enable: boolean;
  macro?: string;
  proto?: string;
  source?: string;
  dest?: string;
  sport?: string;
  dport?: string;
  iface?: string;
  comment?: string;
  log?: string;
}

export interface FwRule extends FwRuleDraft {
  pos: number;
  digest?: string;
}

export interface FwAlias {
  name: string;
  cidr: string;
  comment?: string;
  digest?: string;
}

export interface FwIpset {
  name: string;
  comment?: string;
  digest?: string;
}

export interface FwIpsetEntry {
  cidr: string;
  comment?: string;
  nomatch: boolean;
  digest?: string;
}

export interface FwGroup {
  group: string;
  comment?: string;
  digest?: string;
}

export interface FwMacro {
  macro: string;
  descr?: string;
}

export interface FwLogLine {
  n: number;
  t: string;
}

export type FwLevel = "cluster" | "node" | "guest";
export type FwOptions = Partial<Record<string, boolean | string>>;

export const FW_PROTOS = ["tcp", "udp", "icmp", "icmpv6", "esp", "ah", "gre", "sctp"] as const;
export const FW_ACTIONS = ["ACCEPT", "DROP", "REJECT"] as const;
export const FW_LOG_LEVELS = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug", "nolog"] as const;

const NAME = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;
const DIGEST = /^[0-9a-f]{40}$/;
const NODE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;
const PORTS = /^\d{1,5}(:\d{1,5})?(,\d{1,5}(:\d{1,5})?)*$/;
const GUEST_IFACE = /^net\d+$/;
const NODE_IFACE = /^[A-Za-z0-9_.:-]{1,20}$/;
const RATELIMIT = /^enable=[01],rate=\d+\/(second|minute|hour|day),burst=\d+$/;
const CONTROL = /[\u0000-\u001F\u007F]/;

export const isFwName = (s: unknown): s is string => typeof s === "string" && NAME.test(s);
export const isDigest = (s: unknown): s is string => typeof s === "string" && DIGEST.test(s);
export const isNodeName = (s: unknown): s is string => typeof s === "string" && NODE.test(s);

export const isPortList = (s: unknown): s is string => {
  if (typeof s !== "string" || !PORTS.test(s)) return false;
  return s.split(/[,:]/).every((n) => Number(n) <= 65535);
};

const isIPv4 = (s: string): boolean => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split(".").every((o) => Number(o) <= 255);

const isIPv6 = (s: string): boolean => {
  if (!/^[0-9A-Fa-f:.]+$/.test(s) || !s.includes(":") || s.includes(":::")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h === "" ? [] : h.split(":")));
  let count = 0;
  for (const [i, g] of groups.entries()) {
    if (g.includes(".")) {
      if (i !== groups.length - 1 || !isIPv4(g)) return false;
      count += 2;
    } else if (/^[0-9A-Fa-f]{1,4}$/.test(g)) count += 1;
    else return false;
  }
  return halves.length === 2 ? count < 8 : count === 8;
};

const isIp = (s: string): boolean => isIPv4(s) || isIPv6(s);

/** IPv4 or IPv6 address, or CIDR. */
export const isCidr = (s: unknown): s is string => {
  if (typeof s !== "string") return false;
  const [ip, len, ...rest] = s.split("/");
  if (rest.length > 0 || ip === undefined) return false;
  if (len === undefined) return isIp(ip);
  if (!/^\d{1,3}$/.test(len)) return false;
  if (isIPv4(ip)) return Number(len) <= 32;
  return isIPv6(ip) && Number(len) <= 128;
};

/** Optional leading ! then an address or CIDR. */
export const isEntryCidr = (s: unknown): s is string =>
  typeof s === "string" && isCidr(s.startsWith("!") ? s.slice(1) : s);

const isRef = (s: string): boolean => {
  const m = /^(?:(dc|guest)\/)?(.+)$/.exec(s);
  return m !== null && isFwName(m[2]);
};

const isAddressItem = (s: string): boolean => {
  if (s.startsWith("+")) return isRef(s.slice(1));
  if (isCidr(s as unknown)) return true;
  const range = s.split("-");
  if (range.length === 2 && range[0] !== undefined && range[1] !== undefined && isIp(range[0]) && isIp(range[1]))
    return true;
  return isRef(s);
};

/** Comma separated IPs, CIDRs, ranges, aliases (optional dc/ or guest/) and +ipsets. */
export const isAddressList = (s: unknown): s is string =>
  typeof s === "string" && s !== "" && s.split(",").every(isAddressItem);

const isComment = (s: unknown): s is string =>
  typeof s === "string" && !CONTROL.test(s) && new TextEncoder().encode(s).length <= 1024;
export const isFwComment = isComment;

export function parseScope(v: unknown): FwScope {
  const bad = (): never => {
    throw new Error("niveau invalide");
  };
  if (typeof v !== "object" || v === null) return bad();
  const s = v as Record<string, unknown>;
  if (s.kind === "cluster") return { kind: "cluster" };
  if (s.kind === "node") return isNodeName(s.node) ? { kind: "node", node: s.node } : bad();
  if (s.kind === "group") return isFwName(s.group) ? { kind: "group", group: s.group } : bad();
  if (s.kind === "guest") {
    const ok =
      isNodeName(s.node) &&
      (s.type === "qemu" || s.type === "lxc") &&
      typeof s.vmid === "number" &&
      Number.isInteger(s.vmid) &&
      s.vmid >= 100 &&
      s.vmid <= 999999999;
    return ok
      ? { kind: "guest", node: s.node as string, type: s.type as "qemu" | "lxc", vmid: s.vmid as number }
      : bad();
  }
  return bad();
}

export function fwBase(s: FwScope): string {
  switch (s.kind) {
    case "cluster":
      return "/cluster/firewall";
    case "node":
      return `/nodes/${s.node}/firewall`;
    case "guest":
      return `/nodes/${s.node}/${s.type}/${s.vmid}/firewall`;
    case "group":
      return `/cluster/firewall/groups/${s.group}`;
  }
}

export const levelOf = (s: FwScope): FwLevel => {
  if (s.kind === "group") throw new Error("niveau invalide");
  return s.kind;
};

type OptKind = "bool" | "policy" | "loglevel" | "ratelimit";
const OPTION_KEYS: Record<FwLevel, Record<string, OptKind>> = {
  cluster: { enable: "bool", policy_in: "policy", policy_out: "policy", log_ratelimit: "ratelimit", ebtables: "bool" },
  node: {
    enable: "bool",
    log_level_in: "loglevel",
    log_level_out: "loglevel",
    nosmurfs: "bool",
    tcpflags: "bool",
    ndp: "bool",
  },
  guest: {
    enable: "bool",
    dhcp: "bool",
    ipfilter: "bool",
    macfilter: "bool",
    ndp: "bool",
    radv: "bool",
    policy_in: "policy",
    policy_out: "policy",
    log_level_in: "loglevel",
    log_level_out: "loglevel",
  },
};

const flag = (v: unknown): boolean => v === 1 || v === true || v === "1";
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const rows = (raw: unknown): Record<string, unknown>[] =>
  Array.isArray(raw) ? raw.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];
const withDigest = (r: Record<string, unknown>): { digest?: string } => {
  const digest = str(r.digest);
  return digest === undefined ? {} : { digest };
};
const withComment = (r: Record<string, unknown>): { comment?: string } => {
  const comment = str(r.comment);
  return comment === undefined ? {} : { comment };
};

const RULE_TEXT = ["macro", "proto", "source", "dest", "sport", "dport", "iface", "comment", "log"] as const;

export function parseRules(raw: unknown): FwRule[] {
  const out: FwRule[] = [];
  for (const r of rows(raw)) {
    if (typeof r.pos !== "number" || typeof r.action !== "string") continue;
    if (r.type !== "in" && r.type !== "out" && r.type !== "group") continue;
    const rule: FwRule = { pos: r.pos, type: r.type, action: r.action, enable: flag(r.enable), ...withDigest(r) };
    for (const k of RULE_TEXT) {
      const v = str(r[k]);
      if (v !== undefined) rule[k] = v;
    }
    out.push(rule);
  }
  return out;
}

export function parseFwOptions(raw: unknown, level: FwLevel): { options: FwOptions; digest?: string } {
  const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const options: FwOptions = {};
  for (const [k, kind] of Object.entries(OPTION_KEYS[level])) {
    const v = r[k];
    if (v === undefined || v === null) continue;
    if (kind === "bool") options[k] = flag(v);
    else if (typeof v === "string") options[k] = v;
  }
  return { options, ...withDigest(r) };
}

export function parseAliases(raw: unknown): FwAlias[] {
  const out: FwAlias[] = [];
  for (const r of rows(raw)) {
    if (typeof r.name !== "string" || typeof r.cidr !== "string") continue;
    out.push({ name: r.name, cidr: r.cidr, ...withComment(r), ...withDigest(r) });
  }
  return out;
}

export function parseIpsets(raw: unknown): FwIpset[] {
  const out: FwIpset[] = [];
  for (const r of rows(raw)) {
    if (typeof r.name !== "string") continue;
    out.push({ name: r.name, ...withComment(r), ...withDigest(r) });
  }
  return out;
}

export function parseIpsetEntries(raw: unknown): FwIpsetEntry[] {
  const out: FwIpsetEntry[] = [];
  for (const r of rows(raw)) {
    if (typeof r.cidr !== "string") continue;
    out.push({ cidr: r.cidr, nomatch: flag(r.nomatch), ...withComment(r), ...withDigest(r) });
  }
  return out;
}

export function parseFwGroups(raw: unknown): FwGroup[] {
  const out: FwGroup[] = [];
  for (const r of rows(raw)) {
    if (typeof r.group !== "string") continue;
    out.push({ group: r.group, ...withComment(r), ...withDigest(r) });
  }
  return out;
}

export function parseMacros(raw: unknown): FwMacro[] {
  const out: FwMacro[] = [];
  for (const r of rows(raw)) {
    if (typeof r.macro !== "string" || r.macro === "") continue;
    const descr = str(r.descr);
    out.push({ macro: r.macro, ...(descr !== undefined ? { descr } : {}) });
  }
  return out;
}

export function parseLog(raw: unknown): FwLogLine[] {
  const out: FwLogLine[] = [];
  for (const r of rows(raw)) {
    if (typeof r.n === "number" && typeof r.t === "string") out.push({ n: r.n, t: r.t });
  }
  return out;
}

export interface CheckedRule {
  params: Record<string, string | number>;
  /** Optional fields left empty: sent as delete on an update. */
  cleared: string[];
}

/**
 * Validates a rule draft against the level and the macro list read from PVE, and returns the
 * PVE parameters. Nothing here depends on what the renderer claims.
 */
export function checkRule(d: FwRuleDraft, scope: FwScope, macros: string[]): CheckedRule {
  if (typeof d !== "object" || d === null) throw new Error("regle invalide");
  if (d.type !== "in" && d.type !== "out" && d.type !== "group") throw new Error("type invalide");
  if (d.type === "group" && scope.kind === "group") throw new Error("type invalide");
  if (typeof d.enable !== "boolean") throw new Error("parametre invalide");
  const params: Record<string, string | number> = { type: d.type, enable: d.enable ? 1 : 0 };
  if (d.type === "group") {
    if (!isFwName(d.action)) throw new Error("action invalide");
    for (const k of ["macro", "proto", "source", "dest", "sport", "dport", "log"] as const)
      if (d[k] !== undefined) throw new Error("regle de groupe invalide");
    params.action = d.action;
  } else {
    if (!(FW_ACTIONS as readonly unknown[]).includes(d.action)) throw new Error("action invalide");
    params.action = d.action;
    if (d.macro !== undefined) {
      if (typeof d.macro !== "string" || !macros.includes(d.macro)) throw new Error("macro inconnue");
      params.macro = d.macro;
    }
    if (d.proto !== undefined) {
      if (!(FW_PROTOS as readonly unknown[]).includes(d.proto)) throw new Error("protocole invalide");
      params.proto = d.proto;
    }
    if (d.source !== undefined) {
      if (!isAddressList(d.source)) throw new Error("source invalide");
      params.source = d.source;
    }
    if (d.dest !== undefined) {
      if (!isAddressList(d.dest)) throw new Error("destination invalide");
      params.dest = d.dest;
    }
    if (d.sport !== undefined) {
      if (!isPortList(d.sport)) throw new Error("port invalide");
      params.sport = d.sport;
    }
    if (d.dport !== undefined) {
      if (!isPortList(d.dport)) throw new Error("port invalide");
      params.dport = d.dport;
    }
    if (d.log !== undefined) {
      if (!(FW_LOG_LEVELS as readonly unknown[]).includes(d.log)) throw new Error("niveau de journal invalide");
      params.log = d.log;
    }
  }
  if (d.iface !== undefined) {
    const re = scope.kind === "guest" ? GUEST_IFACE : NODE_IFACE;
    if (typeof d.iface !== "string" || !re.test(d.iface)) throw new Error("interface invalide");
    params.iface = d.iface;
  }
  if (d.comment !== undefined) {
    if (!isComment(d.comment)) throw new Error("commentaire invalide");
    params.comment = d.comment;
  }
  const cleared = ["macro", "proto", "source", "dest", "sport", "dport", "iface", "comment", "log"].filter(
    (k) => !(k in params),
  );
  return { params, cleared };
}

/**
 * Validates an options change for the level. Booleans become 0/1; unknown keys, bad values and
 * keys of another level are refused.
 */
export function checkOptions(
  set: Record<string, unknown>,
  del: string[],
  scope: FwScope,
): { params: Record<string, string | number>; del: string[] } {
  const keys = OPTION_KEYS[levelOf(scope)];
  if (typeof set !== "object" || set === null || !Array.isArray(del)) throw new Error("option invalide");
  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(set)) {
    if (!Object.hasOwn(keys, k)) throw new Error("option inconnue");
    const kind = keys[k] as OptKind;
    const bad = (): never => {
      throw new Error("option invalide");
    };
    if (kind === "bool") params[k] = typeof v === "boolean" ? (v ? 1 : 0) : bad();
    else if (kind === "policy") params[k] = (FW_ACTIONS as readonly unknown[]).includes(v) ? (v as string) : bad();
    else if (kind === "loglevel") params[k] = (FW_LOG_LEVELS as readonly unknown[]).includes(v) ? (v as string) : bad();
    else params[k] = typeof v === "string" && RATELIMIT.test(v) ? v : bad();
  }
  for (const k of del) if (typeof k !== "string" || !Object.hasOwn(keys, k)) throw new Error("option inconnue");
  return { params, del };
}
