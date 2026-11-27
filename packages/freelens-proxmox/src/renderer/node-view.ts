import type { AptUpdate } from "../common/admin/node-admin";

/** Count of pending packages and of those coming from a security origin. */
export function updatesSummary(pkgs: AptUpdate[]): { count: number; security: number } {
  return {
    count: pkgs.length,
    security: pkgs.filter((p) => (p.origin ?? "").toLowerCase().includes("security")).length,
  };
}

/** Whole days left, rounded toward zero (0 within a day of the end, negative past a day after it) of each certificate file with a readable end date. */
export function certExpiry(info: Record<string, unknown>[], nowSec: number): { file: string; daysLeft: number }[] {
  const out: { file: string; daysLeft: number }[] = [];
  for (const c of info) {
    const file = typeof c.filename === "string" ? c.filename : undefined;
    const end = c.notafter;
    if (file === undefined || typeof end !== "number" || !Number.isFinite(end)) continue;
    out.push({ file, daysLeft: Math.trunc((end - nowSec) / 86400) + 0 });
  }
  return out;
}

/** Services whose stop or restart can cut the access to the host or the cluster. */
const CRITICAL_SERVICES = ["pveproxy", "sshd", "ssh", "pvedaemon", "pve-cluster", "corosync"];

export const isCriticalService = (name: string): boolean => CRITICAL_SERVICES.includes(name);

/** Journal lines containing the text, case-insensitive; an empty filter keeps everything. */
export function filterLines(lines: string[], text: string): string[] {
  const t = text.trim().toLowerCase();
  return t === "" ? lines : lines.filter((l) => l.toLowerCase().includes(t));
}

/** Label of the time left: absolute days once expired, "< 1 j" within the last day. */
export function expiryLabel(daysLeft: number, notAfter: number, nowSec: number): string {
  if (notAfter < nowSec) return daysLeft === 0 ? "expiré" : `expiré depuis ${Math.abs(daysLeft)} j`;
  return daysLeft === 0 ? "< 1 j" : `${daysLeft} j`;
}
