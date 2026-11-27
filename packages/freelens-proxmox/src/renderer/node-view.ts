import type { AptUpdate } from "../common/admin/node-admin";

/** Count of pending packages and of those coming from a security origin. */
export function updatesSummary(pkgs: AptUpdate[]): { count: number; security: number } {
  return {
    count: pkgs.length,
    security: pkgs.filter((p) => (p.origin ?? "").toLowerCase().includes("security")).length,
  };
}

/** Days left (rounded down, negative once expired) of each certificate file with a readable end date. */
export function certExpiry(info: Record<string, unknown>[], nowSec: number): { file: string; daysLeft: number }[] {
  const out: { file: string; daysLeft: number }[] = [];
  for (const c of info) {
    const file = typeof c.filename === "string" ? c.filename : undefined;
    const end = c.notafter;
    if (file === undefined || typeof end !== "number" || !Number.isFinite(end)) continue;
    out.push({ file, daysLeft: Math.floor((end - nowSec) / 86400) });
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
