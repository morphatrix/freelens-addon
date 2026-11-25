import type { ConfigEntry, DiskInfo, GuestConfig, NetInfo } from "./types";

type GuestType = "qemu" | "lxc";

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const truthy = (x: unknown): boolean => x === 1 || x === true || x === "1";
/** PVE pending delete flag: 1, or 2 for a forced delete. */
const isDelete = (x: unknown): boolean =>
  x === true || x === "1" || x === "2" || (typeof x === "number" && Number.isFinite(x) && x !== 0);

/** Parses a PVE property string (k=v,k2=v2). A first element without "=" goes under the key "". */
export function parsePropertyString(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (s === "") return out;
  s.split(",").forEach((part, i) => {
    const eq = part.indexOf("=");
    if (eq < 0) {
      if (i === 0) out[""] = part;
      else if (part !== "") out[part] = "";
      return;
    }
    out[part.slice(0, eq)] = part.slice(eq + 1);
  });
  return out;
}

/** Inverse of parsePropertyString: the "" key first, then the others in order. */
export function formatPropertyString(p: Record<string, string>): string {
  const parts: string[] = [];
  if (p[""] !== undefined) parts.push(p[""]);
  for (const [k, v] of Object.entries(p)) if (k !== "") parts.push(`${k}=${v}`);
  return parts.join(",");
}

/** Builds the config from GET config (digest, current values) and GET pending (per key value, pending, delete). */
export function parseConfig(rawConfig: unknown, rawPending: unknown): GuestConfig {
  const cfg = isObject(rawConfig) ? rawConfig : {};
  const digest = typeof cfg.digest === "string" ? cfg.digest : "";
  const entries: ConfigEntry[] = [];
  if (Array.isArray(rawPending) && rawPending.length > 0) {
    for (const e of rawPending) {
      if (!isObject(e) || typeof e.key !== "string" || e.key === "" || e.key === "digest") continue;
      const entry: ConfigEntry = { key: e.key, delete: isDelete(e.delete) };
      if (e.value !== undefined && e.value !== null) entry.value = String(e.value);
      if (e.pending !== undefined && e.pending !== null) entry.pending = String(e.pending);
      entries.push(entry);
    }
  } else {
    for (const [key, v] of Object.entries(cfg)) {
      if (key === "digest" || v === undefined || v === null) continue;
      entries.push({ key, value: String(v), delete: false });
    }
  }
  return { digest, entries };
}

/** The value that will apply: the pending one when present, undefined when the key is pending deletion or absent. */
export function effective(c: GuestConfig, key: string): string | undefined {
  const e = c.entries.find((x) => x.key === key);
  if (!e || e.delete) return undefined;
  return e.pending !== undefined ? e.pending : e.value;
}

const QEMU_DISK = /^((scsi|virtio|sata|ide)\d+|efidisk\d+|tpmstate\d+|unused\d+)$/;
const LXC_DISK = /^(rootfs|mp\d+|unused\d+)$/;

export function diskInfos(c: GuestConfig, type: GuestType): DiskInfo[] {
  const re = type === "qemu" ? QEMU_DISK : LXC_DISK;
  const out: DiskInfo[] = [];
  for (const e of c.entries) {
    if (!re.test(e.key)) continue;
    const v = effective(c, e.key);
    if (v === undefined) continue;
    const p = parsePropertyString(v);
    const first = p[""] ?? "";
    const colon = first.indexOf(":");
    const { "": _first, size, media, ...options } = p;
    const info: DiskInfo = {
      key: e.key,
      storage: colon < 0 ? "" : first.slice(0, colon),
      volume: colon < 0 ? first : first.slice(colon + 1),
      cdrom: media === "cdrom",
      options,
    };
    if (size !== undefined) info.size = size;
    if (media !== undefined) info.media = media;
    out.push(info);
  }
  return out;
}

const NET_KEY = /^net\d+$/;
const QEMU_NET_OPTS = new Set(["bridge", "tag", "firewall", "link_down", "rate", "mtu", "queues", "trunks", "macaddr"]);

export function netInfos(c: GuestConfig, type: GuestType): NetInfo[] {
  const out: NetInfo[] = [];
  for (const e of c.entries) {
    if (!NET_KEY.test(e.key)) continue;
    const v = effective(c, e.key);
    if (v === undefined) continue;
    const p = parsePropertyString(v);
    const info: NetInfo = { key: e.key, firewall: truthy(p.firewall), options: {} };
    const rest: Record<string, string> = { ...p };
    delete rest[""];
    if (type === "qemu") {
      const model = Object.keys(rest).find((k) => !QEMU_NET_OPTS.has(k));
      if (model !== undefined) {
        info.model = model;
        if (rest[model] !== "") info.mac = rest[model];
        delete rest[model];
      }
      if (rest.macaddr !== undefined && info.mac === undefined) info.mac = rest.macaddr;
      delete rest.macaddr;
    } else {
      if (rest.hwaddr !== undefined) info.mac = rest.hwaddr;
      delete rest.hwaddr;
    }
    if (rest.bridge !== undefined) info.bridge = rest.bridge;
    delete rest.bridge;
    if (rest.tag !== undefined) {
      const t = Number(rest.tag);
      if (Number.isInteger(t)) info.tag = t;
    }
    delete rest.tag;
    delete rest.firewall;
    info.options = rest;
    out.push(info);
  }
  return out;
}
