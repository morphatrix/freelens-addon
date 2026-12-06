export interface StorageItem {
  volid: string;
  content: string;
  format?: string;
  size?: number;
  ctime?: number;
  vmid?: number;
  notes?: string;
  protected: boolean;
  /** iso and vztmpl only: vmids of the guests that reference the volume. */
  usedBy?: number[];
  /** iso and vztmpl only: the guest configurations could not be read, so the usage is unknown. */
  usedUnknown?: boolean;
}

export interface AplEntry {
  template: string;
  package: string;
  os: string;
  version: string;
  headline: string;
  description: string;
  section: string;
  type: string;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const flag = (v: unknown): boolean => v === 1 || v === true || v === "1";
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/** Volumes of a storage listing, sorted by content then volid. */
export function parseContent(raw: unknown): StorageItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StorageItem[] = [];
  for (const r of raw) {
    if (!isRecord(r) || typeof r.volid !== "string" || r.volid === "" || typeof r.content !== "string") continue;
    const item: StorageItem = { volid: r.volid, content: r.content, protected: flag(r.protected) };
    if (typeof r.format === "string" && r.format !== "") item.format = r.format;
    const size = num(r.size);
    if (size !== undefined) item.size = size;
    const ctime = num(r.ctime);
    if (ctime !== undefined) item.ctime = ctime;
    const vmid = num(r.vmid);
    if (vmid !== undefined) item.vmid = vmid;
    if (typeof r.notes === "string" && r.notes !== "") item.notes = r.notes;
    out.push(item);
  }
  return out.sort((a, b) => a.content.localeCompare(b.content) || a.volid.localeCompare(b.volid));
}

/** Appliance templates of a node, sorted by template name. */
export function parseAplinfo(raw: unknown): AplEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AplEntry[] = [];
  for (const r of raw) {
    if (!isRecord(r) || typeof r.template !== "string" || r.template === "") continue;
    out.push({
      template: r.template,
      package: str(r.package),
      os: str(r.os),
      version: str(r.version),
      headline: str(r.headline),
      description: str(r.description),
      section: str(r.section),
      type: str(r.type),
    });
  }
  return out.sort((a, b) => a.template.localeCompare(b.template));
}

/** True when the config value references the volume: its first comma field is the volid. */
export function configReferences(config: unknown, volid: string): boolean {
  if (typeof config !== "object" || config === null) return false;
  return Object.values(config).some((v) => typeof v === "string" && v.split(",", 1)[0] === volid);
}
