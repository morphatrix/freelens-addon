import { effective, formatPropertyString, parsePropertyString } from "../common/config";
import { errorMessage } from "./format";

import type { ConfigEntry, GuestConfig, NetInfo } from "../common/types";

export interface ConfigDelta {
  set: Record<string, string>;
  del: string[];
}

const empty = (): ConfigDelta => ({ set: {}, del: [] });

/** Sets key to value when it differs from the effective one (absent counts as fallback). */
function setIfChanged(d: ConfigDelta, c: GuestConfig, key: string, value: string, fallback?: string): void {
  const cur = effective(c, key) ?? fallback;
  if (cur !== value) d.set[key] = value;
}

/** Removes key when it is present, or leaves it alone. */
function delIfPresent(d: ConfigDelta, c: GuestConfig, key: string): void {
  if (effective(c, key) !== undefined) d.del.push(key);
}

export interface CpuForm {
  /** Absent for a container. */
  sockets?: number;
  cores: number;
  /** Empty removes the key. Ignored for a container. */
  cpu?: string;
}

/** Only what changes: sockets and cores are compared to their PVE default (1). */
export function cpuChange(c: GuestConfig, form: CpuForm): ConfigDelta {
  const d = empty();
  if (form.sockets !== undefined) setIfChanged(d, c, "sockets", String(form.sockets), "1");
  setIfChanged(d, c, "cores", String(form.cores), "1");
  if (form.cpu !== undefined) {
    if (form.cpu === "") delIfPresent(d, c, "cpu");
    else setIfChanged(d, c, "cpu", form.cpu);
  }
  return d;
}

/** Sorted CPU models of the node, plus the current value when the node does not list it. Empty stays empty. */
export function cpuModelList(models: string[], current: string): string[] {
  if (models.length === 0) return [];
  const set = new Set(models);
  if (current !== "") set.add(current);
  return [...set].sort((a, b) => a.localeCompare(b));
}

export interface MemoryForm {
  memory: number;
  /** "0" disables ballooning, empty removes the key. Absent for a container. */
  balloon?: string;
  /** Container only. */
  swap?: number;
}

export function memoryChange(c: GuestConfig, form: MemoryForm): ConfigDelta {
  const d = empty();
  setIfChanged(d, c, "memory", String(form.memory));
  if (form.balloon !== undefined) {
    if (form.balloon === "") delIfPresent(d, c, "balloon");
    else setIfChanged(d, c, "balloon", form.balloon);
  }
  if (form.swap !== undefined) setIfChanged(d, c, "swap", String(form.swap));
  return d;
}

export interface NetForm {
  /** Qemu only. */
  model?: string;
  bridge: string;
  tag?: number | undefined;
  firewall: boolean;
  /** Container only: interface name and address. */
  name?: string;
  ip?: string;
}

/** The net line: the existing MAC and the options that the form does not edit are kept. */
export function netChange(type: "qemu" | "lxc", existing: NetInfo | undefined, form: NetForm): string {
  const p: Record<string, string> = {};
  const rest = { ...(existing?.options ?? {}) };
  if (type === "qemu") {
    const model = form.model ?? existing?.model ?? "virtio";
    if (existing?.mac !== undefined) p[model] = existing.mac;
    else p[""] = model;
    p.bridge = form.bridge;
  } else {
    const name = form.name ?? rest.name;
    if (name !== undefined) p.name = name;
    p.bridge = form.bridge;
    if (existing?.mac !== undefined) p.hwaddr = existing.mac;
    const ip = form.ip ?? rest.ip;
    if (ip !== undefined && ip !== "") p.ip = ip;
    delete rest.name;
    delete rest.ip;
  }
  if (form.tag !== undefined) p.tag = String(form.tag);
  if (form.firewall) p.firewall = "1";
  for (const [k, v] of Object.entries(rest)) if (!(k in p)) p[k] = v;
  return formatPropertyString(p);
}

const MAX_INDEX = { scsi: 30, virtio: 15, sata: 5, net: 31, mp: 255, unused: 255 } as const;

/** The lowest free key of the family, null when it is full. A key pending deletion is still taken. */
export function nextFreeKey(c: GuestConfig, prefix: keyof typeof MAX_INDEX): string | null {
  const taken = new Set(c.entries.map((e) => e.key));
  for (let i = 0; i <= MAX_INDEX[prefix]; i++) if (!taken.has(`${prefix}${i}`)) return `${prefix}${i}`;
  return null;
}

/** The QEMU agent is on for "1", "enabled=1" or a bare "1" followed by sub-options. */
export function agentIsOn(v: string | undefined): boolean {
  if (v === undefined) return false;
  const p = parsePropertyString(v);
  return p[""] === "1" || p.enabled === "1";
}

/** The agent value that turns it on while keeping the sub-options (fstrim_cloned_disks, type...). */
export function agentEnabledValue(current: string | undefined): string {
  if (current === undefined) return "1";
  const { "": _first, enabled: _enabled, ...rest } = parsePropertyString(current);
  if (Object.keys(rest).length === 0) return "1";
  return formatPropertyString({ enabled: "1", ...rest });
}

export const RESTART_LABEL = "redémarrage requis";

export function pendingLabel(e: ConfigEntry): string | null {
  return e.pending !== undefined || e.delete ? RESTART_LABEL : null;
}

export interface DisplayRow {
  /** The running value. */
  current?: string;
  /** The value that applies after a restart, "supprimé" for a pending deletion. */
  next?: string;
  label: string | null;
}

export function displayRow(e: ConfigEntry): DisplayRow {
  const row: DisplayRow = { label: pendingLabel(e) };
  if (e.value !== undefined) row.current = e.value;
  if (e.delete) row.next = "supprimé";
  else if (e.pending !== undefined) row.next = e.pending;
  return row;
}

/** The configuration as it runs: pending values and deletions are ignored, new keys are absent. */
export function runningConfig(c: GuestConfig): GuestConfig {
  return {
    digest: c.digest,
    entries: c.entries.filter((e) => e.value !== undefined).map((e) => ({ key: e.key, value: e.value, delete: false })),
  };
}

export const STALE_MESSAGE = "La configuration a changé entre-temps, elle a été rechargée.";

/** True for the error applyChange throws after it showed the stale-digest Notification itself. */
export const alreadyNotified = (e: unknown): boolean => e instanceof Error && e.message === STALE_MESSAGE;

/** PVE refuses a stale digest with an error that mentions the digest or a modified file. */
export function isStaleDigest(e: unknown): boolean {
  return /digest|modified/i.test(errorMessage(e));
}
