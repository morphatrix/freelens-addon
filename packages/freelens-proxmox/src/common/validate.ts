import type { BackupCompress, BackupMode, GuestAction, PveResource, ResourceType, Retention } from "./types";

/** Largest terminal input accepted by main in one call, in UTF-8 bytes. */
export const MAX_INPUT_BYTES = 64 * 1024;
/** Largest binary frame exchanged with a console websocket, either way. */
export const MAX_FRAME_BYTES = 1024 * 1024;

const TOKEN_ID = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z][A-Za-z0-9._-]*$/;
const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
const UPID = /^UPID:[A-Za-z0-9.-]+:[0-9A-F]{8}:[0-9A-F]{8,}:[0-9A-F]{8}:[a-z0-9]+:[^:]*:[^:]+:$/;

const SNAPSHOT_NAME = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;
const NOTE_MAX_BYTES = 8192;
// Control characters other than newline.
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;

const STORAGE_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const BACKUP_VOLID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}:backup\/vzdump-(qemu|lxc)-\d+-[A-Za-z0-9_.-]+$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SCHEDULE = /^[A-Za-z0-9 :*,./~-]{1,64}$/;
const BACKUP_MODES: readonly string[] = ["snapshot", "suspend", "stop"];
const BACKUP_COMPRESS: readonly string[] = ["zstd", "lzo", "gzip", "0"];
export const RETENTION_KEYS = [
  "keep-last",
  "keep-hourly",
  "keep-daily",
  "keep-weekly",
  "keep-monthly",
  "keep-yearly",
] as const;

const GUEST_ACTIONS: readonly GuestAction[] = ["start", "shutdown", "stop", "reboot", "suspend", "resume"];

export const isTokenId = (s: unknown): s is string => typeof s === "string" && TOKEN_ID.test(s);
export const isNodeName = (s: unknown): s is string => typeof s === "string" && NODE_NAME.test(s);
export const isVmid = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 100 && (n as number) <= 999999999;
export const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;
export const isUpid = (s: unknown): s is string => typeof s === "string" && UPID.test(s);
export const isSnapshotName = (s: unknown): s is string =>
  typeof s === "string" && s !== "current" && SNAPSHOT_NAME.test(s);
export const isNoteText = (s: unknown): s is string =>
  typeof s === "string" && !CONTROL.test(s) && new TextEncoder().encode(s).length <= NOTE_MAX_BYTES;
/** Single-line job comment: a note without newline. */
export const isJobComment = (s: unknown): s is string => isNoteText(s) && !s.includes("\n");
/** Largest notes-template accepted by vzdump, in characters once escaped. */
const NOTES_TEMPLATE_MAX = 1024;
/** notes-template for vzdump: backslash and newline escaped, or null when invalid or over 1024 characters. */
export function notesTemplate(notes: unknown): string | null {
  if (!isNoteText(notes)) return null;
  const tpl = notes.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
  return tpl.length > NOTES_TEMPLATE_MAX ? null : tpl;
}
export const isStorageName = (s: unknown): s is string => typeof s === "string" && STORAGE_NAME.test(s);
export const isBackupVolid = (s: unknown): s is string => typeof s === "string" && BACKUP_VOLID.test(s);
export const isBackupMode = (s: unknown): s is BackupMode => typeof s === "string" && BACKUP_MODES.includes(s);
export const isBackupCompress = (s: unknown): s is BackupCompress =>
  typeof s === "string" && BACKUP_COMPRESS.includes(s);
export const isJobId = (s: unknown): s is string => typeof s === "string" && JOB_ID.test(s);
export const isSchedule = (s: unknown): s is string => typeof s === "string" && SCHEDULE.test(s);

/** Retention policy with known keys and integer values 0-1000, or null. */
export function parseRetention(raw: unknown): Retention | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: Retention = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(RETENTION_KEYS as readonly string[]).includes(k)) return null;
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 1000) return null;
    out[k as keyof Retention] = v as number;
  }
  return out;
}

export const isGuestAction = (s: unknown): s is GuestAction =>
  typeof s === "string" && (GUEST_ACTIONS as readonly string[]).includes(s);

/** Containers have no suspend/resume in the supported feature set; VMs accept every action. */
export function actionsFor(type: "qemu" | "lxc"): GuestAction[] {
  return type === "lxc" ? GUEST_ACTIONS.filter((a) => a !== "suspend" && a !== "resume") : [...GUEST_ACTIONS];
}

/** Actions offered for a guest in the given state; none for nodes, storages and templates. */
export function availableActions(r: PveResource): GuestAction[] {
  if ((r.type !== "qemu" && r.type !== "lxc") || r.template || r.vmid === undefined) return [];
  const allowed = actionsFor(r.type);
  const wanted: GuestAction[] =
    r.status === "stopped"
      ? ["start"]
      : r.status === "running"
        ? ["shutdown", "reboot", "suspend", "stop"]
        : r.status === "paused" || r.status === "suspended"
          ? ["resume", "stop"]
          : ["stop"];
  return wanted.filter((a) => allowed.includes(a));
}

const TYPES: readonly string[] = ["node", "qemu", "lxc", "storage"];
const NUMERIC = ["cpu", "maxcpu", "mem", "maxmem", "disk", "maxdisk", "uptime", "netin", "netout"] as const;

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function parseResources(raw: unknown): PveResource[] {
  if (!Array.isArray(raw)) return [];
  const out: PveResource[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    const id = str(r.id);
    const type = str(r.type);
    if (!id || !type || !TYPES.includes(type)) continue;
    const node = str(r.node);
    if (!node) continue;
    const storage = str(r.storage);
    const name = type === "node" ? node : type === "storage" ? storage : str(r.name);
    const res: PveResource = {
      id,
      type: type as ResourceType,
      node,
      name: name ?? id,
      status: str(r.status) ?? "unknown",
    };
    if (typeof r.vmid === "number") res.vmid = r.vmid;
    if (r.template !== undefined) res.template = r.template === 1 || r.template === true;
    for (const k of NUMERIC) {
      const v = r[k];
      if (typeof v === "number" && Number.isFinite(v)) res[k] = v;
    }
    const tags = str(r.tags);
    if (tags) res.tags = tags.split(";").filter(Boolean);
    if (storage) res.storage = storage;
    const content = str(r.content);
    if (content) res.content = content;
    out.push(res);
  }
  return out;
}

const ISO_VOLID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}:iso\/[A-Za-z0-9_.+-]+\.(iso|img)$/;
const TEMPLATE_VOLID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}:vztmpl\/[A-Za-z0-9_.+-]+\.tar\.(gz|xz|zst)$/;
const SSH_KEY_LINE =
  /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)|sk-[a-z0-9-]+@openssh\.com) [A-Za-z0-9+/=]+( .*)?$/;
const SSH_KEYS_MAX_BYTES = 16 * 1024;

const octets = (s: string): boolean => s.split(".").every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255);

export const isIsoVolid = (s: unknown): s is string => typeof s === "string" && ISO_VOLID.test(s);
export const isTemplateVolid = (s: unknown): s is string => typeof s === "string" && TEMPLATE_VOLID.test(s);
export const isIpv4 = (s: unknown): s is string =>
  typeof s === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && octets(s);
/** IPv4 address with a prefix length 0-32. */
export const isIpCidr = (s: unknown): s is string => {
  if (typeof s !== "string") return false;
  const [ip, len, ...rest] = s.split("/");
  return rest.length === 0 && isIpv4(ip) && /^(0|[1-9]\d?)$/.test(len ?? "") && Number(len) <= 32;
};
/** One public key per line, 16 KiB at most; one trailing newline tolerated. */
export const isSshPublicKeys = (s: unknown): s is string => {
  if (typeof s !== "string" || s === "" || new TextEncoder().encode(s).length > SSH_KEYS_MAX_BYTES) return false;
  return s
    .replace(/\n$/, "")
    .split("\n")
    .every((l) => SSH_KEY_LINE.test(l));
};
/** Root password of a new container: 5-64 characters, no control character. */
export const isCtPassword = (s: unknown): s is string =>
  typeof s === "string" && s.length >= 5 && s.length <= 64 && !/[\u0000-\u001F\u007F-\u009F]/.test(s);
/** Id of a new guest (creation, clone). */
export const isNewVmid = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 100 && (n as number) <= 999999999;
