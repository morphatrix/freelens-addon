export interface HaResource {
  sid: string;
  state?: string;
  max_restart?: number;
  max_relocate?: number;
  comment?: string;
}

export interface HaRule {
  rule: string;
  type: "node-affinity" | "resource-affinity";
  resources: string[];
  nodes?: string[];
  strict?: boolean;
  affinity?: "positive" | "negative";
  comment?: string;
}

export interface NodeService {
  name: string;
  desc?: string;
  state?: string;
}

export interface AptUpdate {
  name: string;
  title?: string;
  version?: string;
  oldVersion?: string;
  origin?: string;
  priority?: string;
}

export const HA_STATES = ["started", "stopped", "disabled", "ignored"] as const;
export const SERVICE_ACTIONS = ["start", "stop", "restart", "reload"] as const;

const HA_SID = /^(vm|ct):[1-9]\d{2,8}$/;
const RULE_ID = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;
const HA_NODE = /^([A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)(:(\d{1,4}))?$/;
const PACKAGE = /^[a-z0-9][a-z0-9.+-]+$/;
const VERSION = /^[A-Za-z0-9.+~:-]{1,100}$/;
const CONTROL = /[\u0000-\u001F\u007F]/;
const PEM_MAX = 64 * 1024;

export const isHaSid = (s: unknown): s is string => typeof s === "string" && HA_SID.test(s);
export const isRuleId = (s: unknown): s is string => typeof s === "string" && RULE_ID.test(s);
export const isPackageName = (s: unknown): s is string => typeof s === "string" && PACKAGE.test(s);
export const isPackageVersion = (s: unknown): s is string => typeof s === "string" && VERSION.test(s);

const rows = (raw: unknown): Record<string, unknown>[] =>
  Array.isArray(raw) ? raw.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const list = (v: unknown): string[] =>
  typeof v === "string"
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
    : [];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const bad = (msg: string): never => {
  throw new Error(msg);
};

const comment = (v: unknown): { set?: string; clear: boolean } => {
  if (v === undefined) return { clear: false };
  if (typeof v !== "string" || v.length > 255 || CONTROL.test(v)) return bad("commentaire invalide");
  return v === "" ? { clear: true } : { set: v, clear: false };
};

const intIn = (label: string, v: unknown, min: number, max: number): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return bad(`${label} invalide`);
  return v;
};

export function checkHaResource(d: unknown): {
  sid: string;
  params: Record<string, string | number>;
  cleared: string[];
} {
  if (!isObj(d) || !isHaSid(d.sid)) return bad("ressource invalide");
  const params: Record<string, string | number> = {};
  const cleared: string[] = [];
  if (d.state !== undefined) {
    if (!(HA_STATES as readonly unknown[]).includes(d.state)) bad("etat invalide");
    params.state = d.state as string;
  }
  if (d.max_restart !== undefined) params.max_restart = intIn("max_restart", d.max_restart, 0, 10);
  if (d.max_relocate !== undefined) params.max_relocate = intIn("max_relocate", d.max_relocate, 0, 10);
  const c = comment(d.comment);
  if (c.set !== undefined) params.comment = c.set;
  if (c.clear) cleared.push("comment");
  return { sid: d.sid as string, params, cleared };
}

export function checkHaRule(d: unknown): {
  rule: string;
  type: HaRule["type"];
  params: Record<string, string | number>;
  cleared: string[];
} {
  if (!isObj(d)) return bad("regle invalide");
  if (!isRuleId(d.rule)) bad("regle invalide");
  if (d.type !== "node-affinity" && d.type !== "resource-affinity") bad("type de regle invalide");
  const type = d.type as HaRule["type"];
  const res = d.resources;
  if (!Array.isArray(res) || res.length === 0 || res.length > 64 || !res.every(isHaSid)) bad("ressource invalide");
  const params: Record<string, string | number> = { resources: (res as string[]).join(",") };
  if (type === "node-affinity") {
    if (d.affinity !== undefined) bad("parametre invalide");
    const nodes = d.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0 || nodes.length > 64) bad("noeud invalide");
    for (const n of nodes as unknown[]) {
      const m = typeof n === "string" ? HA_NODE.exec(n) : null;
      if (!m || (m[4] !== undefined && Number(m[4]) > 1000)) bad("noeud invalide");
    }
    params.nodes = (nodes as string[]).join(",");
    if (d.strict !== undefined) {
      if (typeof d.strict !== "boolean") bad("parametre invalide");
      params.strict = d.strict ? 1 : 0;
    }
  } else {
    if (d.nodes !== undefined || d.strict !== undefined) bad("parametre invalide");
    if (d.affinity !== "positive" && d.affinity !== "negative") bad("affinite invalide");
    params.affinity = d.affinity as string;
  }
  const c = comment(d.comment);
  if (c.set !== undefined) params.comment = c.set;
  return { rule: d.rule as string, type, params, cleared: c.clear ? ["comment"] : [] };
}

export function parseHaResources(raw: unknown): HaResource[] {
  const out: HaResource[] = [];
  for (const r of rows(raw)) {
    if (!isHaSid(r.sid)) continue;
    const o: HaResource = { sid: r.sid };
    const state = str(r.state);
    if (state !== undefined) o.state = state;
    const mr = num(r.max_restart);
    if (mr !== undefined) o.max_restart = mr;
    const ml = num(r.max_relocate);
    if (ml !== undefined) o.max_relocate = ml;
    const c = str(r.comment);
    if (c !== undefined) o.comment = c;
    out.push(o);
  }
  return out;
}

export function parseHaRules(raw: unknown): HaRule[] {
  const out: HaRule[] = [];
  for (const r of rows(raw)) {
    if (typeof r.rule !== "string") continue;
    if (r.type !== "node-affinity" && r.type !== "resource-affinity") continue;
    const o: HaRule = { rule: r.rule, type: r.type, resources: list(r.resources) };
    if (r.type === "node-affinity") {
      o.nodes = list(r.nodes);
      if (r.strict !== undefined) o.strict = r.strict === 1 || r.strict === true || r.strict === "1";
    } else if (r.affinity === "positive" || r.affinity === "negative") o.affinity = r.affinity;
    const c = str(r.comment);
    if (c !== undefined) o.comment = c;
    out.push(o);
  }
  return out;
}

export function parseServices(raw: unknown): NodeService[] {
  const out: NodeService[] = [];
  for (const r of rows(raw)) {
    const name = str(r.service) ?? str(r.name);
    if (name === undefined) continue;
    const o: NodeService = { name };
    const desc = str(r.desc);
    if (desc !== undefined) o.desc = desc;
    const state = str(r.state);
    if (state !== undefined) o.state = state;
    out.push(o);
  }
  return out;
}

export function parseUpdates(raw: unknown): AptUpdate[] {
  const out: AptUpdate[] = [];
  for (const r of rows(raw)) {
    const name = str(r.Package);
    if (name === undefined) continue;
    const o: AptUpdate = { name };
    const map: [keyof AptUpdate, string][] = [
      ["title", "Title"],
      ["version", "Version"],
      ["oldVersion", "OldVersion"],
      ["origin", "Origin"],
      ["priority", "Priority"],
    ];
    for (const [k, src] of map) {
      const v = str(r[src]);
      if (v !== undefined) o[k] = v;
    }
    out.push(o);
  }
  return out;
}

export function checkJournal(o: unknown): { lastentries?: number; since?: number; until?: number } {
  if (!isObj(o)) return bad("parametres invalides");
  const { lastentries, since, until } = o;
  if (lastentries !== undefined) {
    if (since !== undefined || until !== undefined) bad("parametres invalides");
    return { lastentries: intIn("nombre de lignes", lastentries, 1, 5000) };
  }
  if (since === undefined && until === undefined) return bad("parametres invalides");
  const out: { since?: number; until?: number } = {};
  if (since !== undefined) out.since = intIn("debut", since, 0, Number.MAX_SAFE_INTEGER);
  if (until !== undefined) out.until = intIn("fin", until, 0, Number.MAX_SAFE_INTEGER);
  if (out.since !== undefined && out.until !== undefined && out.since >= out.until) bad("periode invalide");
  return out;
}

export function checkSyslog(start: unknown, limit: unknown): { start: number; limit: number } {
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0) return bad("debut invalide");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) return bad("limite invalide");
  return { start, limit };
}

/** Matches the measured PVE answer of a node without the ceph binary. */
export const isCephMissing = (e: unknown): boolean => e instanceof Error && e.message.includes("binary not installed");

const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;
const KEY_BLOCK = /-----BEGIN (RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC )?PRIVATE KEY-----/;

/** Errors carry no part of the input: a key must never reach a message. */
export function pemCertificates(v: unknown): string {
  if (typeof v !== "string" || v.length > PEM_MAX || !CERT_BLOCK.test(v)) return bad("certificat invalide");
  return v;
}

export function pemKey(v: unknown): string {
  if (typeof v !== "string" || v.length > PEM_MAX || !KEY_BLOCK.test(v)) return bad("cle invalide");
  return v;
}
