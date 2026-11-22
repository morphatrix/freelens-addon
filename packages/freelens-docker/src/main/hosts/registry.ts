import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { HostConfig, HostDraft, HostId } from "../../common/types";

export function validateDraft(d: HostDraft): string[] {
  const errors: string[] = [];
  if (!d.name?.trim()) errors.push("name is required");
  if (!d.address?.trim()) errors.push("address is required");
  if (!Number.isInteger(d.port) || d.port < 1 || d.port > 65535) errors.push("port must be between 1 and 65535");
  if (!d.username?.trim()) errors.push("username is required");
  return errors;
}

const MAX_ID_LENGTH = 64;

const trimDashes = (s: string) => s.replace(/^-+|-+$/g, "");

const slugify = (name: string, max = MAX_ID_LENGTH) =>
  trimDashes(trimDashes(name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, max)) || "host";

export class HostRegistry {
  private hosts: HostConfig[] = [];

  constructor(private readonly file: string) {}

  async load(): Promise<HostConfig[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.hosts = [];
        return [];
      }
      throw e;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("not an array");
      this.hosts = parsed as HostConfig[];
    } catch (e) {
      throw new Error(`corrupt host registry ${this.file}: ${(e as Error).message}`);
    }
    return this.list();
  }

  list(): HostConfig[] {
    return [...this.hosts];
  }

  get(id: HostId): HostConfig | undefined {
    return this.hosts.find((h) => h.id === id);
  }

  async upsert(draft: HostDraft, fingerprint: string): Promise<HostConfig> {
    const existing = draft.id ? this.get(draft.id) : undefined;
    const { id: _id, ...fields } = draft;
    const host: HostConfig = {
      ...fields,
      id: existing?.id ?? this.freeId(draft.name),
      hostKeyFingerprint: fingerprint,
    };
    this.hosts = existing ? this.hosts.map((h) => (h.id === host.id ? host : h)) : [...this.hosts, host];
    await this.save();
    return host;
  }

  async remove(id: HostId): Promise<void> {
    this.hosts = this.hosts.filter((h) => h.id !== id);
    await this.save();
  }

  private freeId(name: string): HostId {
    const base = slugify(name);
    let id = base;
    for (let n = 2; this.get(id); n++) {
      const suffix = `-${n}`;
      id = `${slugify(name, MAX_ID_LENGTH - suffix.length)}${suffix}`;
    }
    return id;
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.hosts, null, 2)}\n`, "utf8");
    await rename(tmp, this.file);
  }
}
