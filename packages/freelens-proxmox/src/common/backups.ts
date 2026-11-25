import { isBackupCompress, isBackupMode, RETENTION_KEYS } from "./validate";

import type { BackupEntry, BackupJob, BackupJobDraft, BackupMode, Retention } from "./types";

const KIND = /vzdump-(qemu|lxc)-(\d+)-/;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const flag = (v: unknown): boolean => v === 1 || v === true || v === "1";

/** Backup volumes of a storage listing, newest first. */
export function parseBackups(raw: unknown, storage: string): BackupEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: BackupEntry[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (r.content !== "backup" || typeof r.volid !== "string" || r.volid === "") continue;
    const fromVolid = KIND.exec(r.volid);
    const fromId = fromVolid?.[1];
    const kind = r.subtype === "qemu" || r.subtype === "lxc" ? r.subtype : fromId;
    const b: BackupEntry = { volid: r.volid, storage, protected: flag(r.protected) };
    // Some storages omit the vmid field: the volid carries it.
    const vmid = num(r.vmid) ?? (fromVolid?.[2] !== undefined ? Number(fromVolid[2]) : undefined);
    if (vmid !== undefined) b.vmid = vmid;
    if (kind === "qemu" || kind === "lxc") b.kind = kind;
    const ctime = num(r.ctime);
    if (ctime !== undefined) b.ctime = ctime;
    const size = num(r.size);
    if (size !== undefined) b.size = size;
    if (typeof r.notes === "string" && r.notes !== "") b.notes = r.notes;
    out.push(b);
  }
  return out.sort((a, b) => (b.ctime ?? 0) - (a.ctime ?? 0));
}

interface ParsedRetention {
  retention: Retention;
  keepAll: boolean;
  /** Keys or values that cannot be edited without being lost. */
  unknown: string[];
}

function retentionOf(raw: unknown): ParsedRetention {
  const pairs: [string, unknown][] =
    typeof raw === "string"
      ? raw
          .split(",")
          .filter((p) => p !== "")
          .map((p) => p.split("=") as [string, string])
          .map(([k, v]) => [k, v === undefined || v === "" ? Number.NaN : Number(v)])
      : typeof raw === "object" && raw !== null
        ? Object.entries(raw)
        : [];
  const out: ParsedRetention = { retention: {}, keepAll: false, unknown: [] };
  for (const [k, v] of pairs) {
    if (k === "keep-all") {
      if (flag(v)) out.keepAll = true;
      else if (v !== 0 && v !== false && v !== "0") out.unknown.push(k);
    } else if ((RETENTION_KEYS as readonly string[]).includes(k) && Number.isInteger(v)) {
      out.retention[k as keyof Retention] = v as number;
    } else out.unknown.push(k);
  }
  return out;
}

function idsOf(v: unknown): number[] {
  if (typeof v === "number") return [v];
  if (typeof v !== "string") return [];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number);
}

/** Scheduled backup jobs of /cluster/backup. */
export function parseJobs(raw: unknown): BackupJob[] {
  if (!Array.isArray(raw)) return [];
  const out: BackupJob[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id === "") continue;
    const ids = idsOf(r.vmid);
    const ret = retentionOf(r["prune-backups"]);
    const j: BackupJob = {
      id: r.id,
      enabled: r.enabled === undefined ? true : flag(r.enabled),
      schedule: typeof r.schedule === "string" ? r.schedule : "",
      storage: typeof r.storage === "string" ? r.storage : "",
      all: flag(r.all),
      vmids: ids,
      mode: isBackupMode(r.mode) ? r.mode : ("snapshot" as BackupMode),
      retention: ret.retention,
    };
    // PVE accepts 1 as an alias of lzo.
    const compress = r.compress === 1 || r.compress === "1" ? "lzo" : r.compress;
    if (isBackupCompress(compress)) j.compress = compress;
    if (ret.keepAll) j.keepAll = true;
    const exclude = idsOf(r.exclude);
    if (exclude.length > 0) j.exclude = exclude;
    // Saving such a job would rewrite a setting the form cannot show: keep it read-only.
    if (ret.keepAll || ret.unknown.length > 0)
      j.unsupported = `Rétention non prise en charge (${[...(ret.keepAll ? ["keep-all"] : []), ...ret.unknown].join(", ")})`;
    else if (j.compress === undefined) j.unsupported = "Compression non prise en charge";
    if (typeof r.comment === "string" && r.comment !== "") j.comment = r.comment;
    const next = num(r["next-run"]);
    if (next !== undefined) j.nextRun = next;
    out.push(j);
  }
  return out;
}

/** Form parameters PVE expects for a job: the inverse of parseJobs. */
export function jobParams(d: BackupJobDraft): Record<string, string | number> {
  const p: Record<string, string | number> = {
    schedule: d.schedule,
    storage: d.storage,
    mode: d.mode,
    compress: d.compress,
    enabled: d.enabled ? 1 : 0,
  };
  if (d.all) p.all = 1;
  else p.vmid = d.vmids.join(",");
  const keep = RETENTION_KEYS.filter((k) => d.retention[k] !== undefined).map((k) => `${k}=${d.retention[k]}`);
  if (keep.length > 0) p["prune-backups"] = keep.join(",");
  if (d.comment) p.comment = d.comment;
  return p;
}

/** Warning shown before a backup that interrupts a running guest, or null. */
export function modeWarning(mode: BackupMode, name: string, running: boolean): string | null {
  if (!running) return null;
  if (mode === "stop") return `${name} sera arrêté pendant la sauvegarde.`;
  if (mode === "suspend") return `${name} sera suspendu pendant la sauvegarde.`;
  return null;
}
