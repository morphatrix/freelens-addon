import { isBackupCompress, isBackupMode, RETENTION_KEYS } from "./validate";

import type { BackupCompress, BackupEntry, BackupJob, BackupJobDraft, BackupMode, Retention } from "./types";

const KIND = /vzdump-(qemu|lxc)-/;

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
    const fromId = KIND.exec(r.volid)?.[1];
    const kind = r.subtype === "qemu" || r.subtype === "lxc" ? r.subtype : fromId;
    const b: BackupEntry = { volid: r.volid, storage, protected: flag(r.protected) };
    const vmid = num(r.vmid);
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

function retentionOf(raw: unknown): Retention {
  const pairs: [string, unknown][] =
    typeof raw === "string"
      ? raw
          .split(",")
          .map((p) => p.split("=") as [string, string])
          .map(([k, v]) => [k, v === undefined || v === "" ? Number.NaN : Number(v)])
      : typeof raw === "object" && raw !== null
        ? Object.entries(raw)
        : [];
  const out: Retention = {};
  for (const [k, v] of pairs) {
    if ((RETENTION_KEYS as readonly string[]).includes(k) && Number.isInteger(v))
      out[k as keyof Retention] = v as number;
  }
  return out;
}

/** Scheduled backup jobs of /cluster/backup. */
export function parseJobs(raw: unknown): BackupJob[] {
  if (!Array.isArray(raw)) return [];
  const out: BackupJob[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id === "") continue;
    const ids =
      typeof r.vmid === "number"
        ? [r.vmid]
        : typeof r.vmid === "string"
          ? r.vmid
              .split(",")
              .map((s) => s.trim())
              .filter((s) => /^\d+$/.test(s))
              .map(Number)
          : [];
    const j: BackupJob = {
      id: r.id,
      enabled: r.enabled === undefined ? true : flag(r.enabled),
      schedule: typeof r.schedule === "string" ? r.schedule : "",
      storage: typeof r.storage === "string" ? r.storage : "",
      all: flag(r.all),
      vmids: ids,
      mode: isBackupMode(r.mode) ? r.mode : ("snapshot" as BackupMode),
      compress: isBackupCompress(r.compress) ? r.compress : ("zstd" as BackupCompress),
      retention: retentionOf(r["prune-backups"]),
    };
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
