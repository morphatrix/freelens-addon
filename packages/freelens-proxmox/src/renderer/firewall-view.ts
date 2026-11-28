import { isAddressList, isFwComment, isPortList } from "../common/admin/firewall";

import type { FwLevel, FwOptions, FwRule, FwRuleDraft } from "../common/admin/firewall";

/** One-line description of a rule, e.g. IN ACCEPT tcp → 8006. */
export function ruleSummary(r: FwRule | FwRuleDraft): string {
  const head = r.type === "group" ? `GROUP ${r.action}` : `${r.type.toUpperCase()} ${r.action}`;
  const parts = [head];
  if (r.macro !== undefined) parts.push(r.macro);
  if (r.proto !== undefined) parts.push(r.proto);
  if (r.dport !== undefined) parts.push(`→ ${r.dport}`);
  if (r.source !== undefined) parts.push(`depuis ${r.source}`);
  if (r.dest !== undefined) parts.push(`vers ${r.dest}`);
  if (r.iface !== undefined) parts.push(`(${r.iface})`);
  return parts.join(" ");
}

/** Ports whose reachability the access warning checks. */
export const ACCESS_PORTS = [8006, 22] as const;

/** PVE macros that map to one of the checked ports. No macro maps 8006: only dport counts there. */
const MACRO_PORTS: Record<string, number[]> = { SSH: [22] };

function inPortList(list: string, port: number): boolean {
  return list.split(",").some((item) => {
    const [a, b] = item.split(":").map(Number);
    if (a === undefined || Number.isNaN(a)) return false;
    return b === undefined ? a === port : b !== undefined && port >= Math.min(a, b) && port <= Math.max(a, b);
  });
}

/**
 * True when an enabled IN rule applies to every source for this port. Any restriction on the
 * source, destination or interface makes the rule not count: the warning errs on the side of
 * warning.
 */
function ruleTouches(r: FwRule | FwRuleDraft, port: number): boolean {
  if (r.type !== "in" || !r.enable) return false;
  if (r.source !== undefined || r.dest !== undefined || r.iface !== undefined) return false;
  if (r.proto !== undefined && r.proto !== "tcp") return false;
  if (r.dport !== undefined) return inPortList(r.dport, port);
  if (r.macro !== undefined) return (MACRO_PORTS[r.macro.toUpperCase()] ?? []).includes(port);
  return true;
}

/** Rules in evaluation order, security group rules expanded where the group is known. */
function expand(rules: FwRule[], groups: Record<string, FwRule[]>): (FwRule | FwRuleDraft)[] {
  const out: (FwRule | FwRuleDraft)[] = [];
  for (const r of rules) {
    if (r.type !== "group") out.push(r);
    else if (r.enable && r.iface === undefined) {
      const inner = groups[r.action];
      if (inner !== undefined) out.push(...inner);
    }
  }
  return out;
}

/** The policy applied when none is set: PVE drops inbound traffic by default. */
const isBlocking = (policyIn: string | undefined): boolean => policyIn === undefined || policyIn !== "ACCEPT";

/**
 * Message when the inbound policy blocks and no enabled IN ACCEPT rule, with no source
 * restriction, reaches 8006 (web interface) and 22 (SSH); null otherwise. The first rule that
 * covers a port decides, so an earlier DROP or REJECT cancels a later ACCEPT. Group rules count
 * only when the group's rules are in `groups`.
 */
export function accessWarning(
  rules: FwRule[],
  policyIn: string | undefined,
  groups: Record<string, FwRule[]> = {},
): string | null {
  if (!isBlocking(policyIn)) return null;
  const ordered = expand(rules, groups);
  const missing = ACCESS_PORTS.filter((port) => {
    const first = ordered.find((r) => ruleTouches(r, port));
    return first === undefined || first.action !== "ACCEPT";
  });
  if (missing.length === 0) return null;
  return `La politique entrante est ${policyIn ?? "DROP (défaut)"} et aucune règle IN ACCEPT active, sans restriction de source, ne couvre ${missing.join(" et ")}. L’accès à l’interface web (8006) ou en SSH (22) risque d'être coupé.`;
}

/** Names of the security groups that the rules reference, once each. */
export function referencedGroups(rules: FwRule[]): string[] {
  return [...new Set(rules.filter((r) => r.type === "group" && r.enable).map((r) => r.action))];
}

/** Mirrors the rule main applies: when confirmAccess must be sent with an options change. */
export function needsAccessConfirm(
  level: FwLevel,
  current: FwOptions,
  set: Record<string, boolean | string>,
  del: string[],
): boolean {
  if (level === "guest") return false;
  if (set.enable === true) return true;
  const risky = set.policy_in === "DROP" || set.policy_in === "REJECT" || del.includes("policy_in");
  return risky && set.enable === undefined && current.enable === true;
}

/** Options that differ from the current ones, as the set/del main expects. */
export function optionsDiff(
  current: FwOptions,
  draft: FwOptions,
): { set: Record<string, boolean | string>; del: string[] } {
  const set: Record<string, boolean | string> = {};
  const del: string[] = [];
  for (const [k, v] of Object.entries(draft)) {
    if (v === current[k]) continue;
    if (v === undefined || v === "") {
      if (current[k] !== undefined) del.push(k);
    } else set[k] = v;
  }
  return { set, del };
}

/** New position of a rule moved by one step, or null at the ends. */
export function moveTarget(pos: number, dir: "up" | "down", count: number): number | null {
  const to = dir === "up" ? pos - 1 : pos + 1;
  return to < 0 || to >= count ? null : to;
}

export interface RuleForm {
  type: "in" | "out" | "group";
  action: string;
  enable: boolean;
  macro: string;
  proto: string;
  source: string;
  dest: string;
  sport: string;
  dport: string;
  iface: string;
  comment: string;
  log: string;
}

export const emptyRuleForm = (): RuleForm => ({
  type: "in",
  action: "ACCEPT",
  enable: true,
  macro: "",
  proto: "",
  source: "",
  dest: "",
  sport: "",
  dport: "",
  iface: "",
  comment: "",
  log: "",
});

export function formFromRule(r: FwRule): RuleForm {
  return {
    type: r.type,
    action: r.action,
    enable: r.enable,
    macro: r.macro ?? "",
    proto: r.proto ?? "",
    source: r.source ?? "",
    dest: r.dest ?? "",
    sport: r.sport ?? "",
    dport: r.dport ?? "",
    iface: r.iface ?? "",
    comment: r.comment ?? "",
    log: r.log ?? "",
  };
}

/** Draft sent to main: empty fields are left out, and a group rule carries only its group. */
export function draftFromForm(f: RuleForm): FwRuleDraft {
  const d: FwRuleDraft = { type: f.type, action: f.action, enable: f.enable };
  const set = (k: "iface" | "comment", v: string) => {
    if (v.trim() !== "") d[k] = v.trim();
  };
  if (f.type !== "group") {
    for (const k of ["macro", "proto", "source", "dest", "sport", "dport", "log"] as const) {
      if (f[k].trim() !== "") d[k] = f[k].trim();
    }
  }
  set("iface", f.iface);
  set("comment", f.comment);
  return d;
}

/** First problem found in the form, or null. Main validates again. */
export function ruleFormProblem(f: RuleForm): string | null {
  if (f.action.trim() === "") return "Action requise.";
  if (f.type !== "group") {
    if (f.source.trim() !== "" && !isAddressList(f.source.trim())) return "Source invalide.";
    if (f.dest.trim() !== "" && !isAddressList(f.dest.trim())) return "Destination invalide.";
    if (f.sport.trim() !== "" && !isPortList(f.sport.trim())) return "Port source invalide.";
    if (f.dport.trim() !== "" && !isPortList(f.dport.trim())) return "Port destination invalide.";
  }
  if (f.comment !== "" && !isFwComment(f.comment)) return "Commentaire invalide.";
  return null;
}

/** Message of the confirmation before a change; on an active firewall it says so and carries the access warning. */
export function activeMessage(base: string, active: boolean, warning: string | null): string {
  if (!active) return base;
  return `${base} Le pare-feu est actif.${warning !== null ? ` ${warning}` : ""}`;
}

/** Problem shown while the active-firewall checkbox is required and not ticked; null when not required or ticked. */
export function activeGateProblem(active: boolean, confirmed: boolean): string | null {
  return active && !confirmed ? "Confirmer la modification d’un pare-feu actif." : null;
}

/** An empty select value means the PVE default: no value. */
export const blankToUndefined = (v: string | boolean | undefined): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

/**
 * Whether the firewall of a level is in effect. A node firewall runs when the datacenter one is on
 * and the node option is not explicitly off: PVE omits it, meaning on, when it is unset.
 */
export function fwEffectiveActive(level: FwLevel, own: FwOptions, cluster: FwOptions | undefined): boolean {
  if (level === "node") return cluster?.enable === true && own.enable !== false;
  return own.enable === true;
}
