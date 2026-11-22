import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_DOCKER_COMMAND, isDockerCommandAllowed } from "../../common/types";

import type { HostConfig, HostDraft, HostId, HostMethod } from "../../common/types";

const isMethod = (m: unknown): m is HostMethod => m === "direct" || m === "agent" || m === "key";

export function validateDraft(d: HostDraft): string[] {
  const errors: string[] = [];
  if (!d.name?.trim()) errors.push("name is required");
  if (!d.address?.trim()) errors.push("address is required");
  if (!Number.isInteger(d.port) || d.port < 1 || d.port > 65535) errors.push("port must be between 1 and 65535");
  if (!d.username?.trim()) errors.push("username is required");
  if (d.auth !== "key" && d.auth !== "password") errors.push("auth must be key or password");
  if (d.method !== undefined && !isMethod(d.method)) errors.push("method must be direct, agent or key");
  if (typeof d.dockerCommand !== "string" || !isDockerCommandAllowed(d.dockerCommand)) {
    errors.push("docker command is not allowed");
  } else if ((d.method === "direct" || d.method === "agent") && d.dockerCommand !== DEFAULT_DOCKER_COMMAND) {
    // Only legacy hosts may use sudo or another path.
    errors.push("docker command is not allowed");
  }
  return errors;
}

/**
 * Hosts saved before 0.1.5 have neither field: they used the key and plain dial-stdio. A value
 * outside the allowlist (hand-edited or tampered file) is reset too, since the docker command is
 * executed on the host; the warning names the host only.
 */
function migrate(h: HostConfig, warn: (message: string) => void): HostConfig {
  let { auth, dockerCommand } = h;
  if (auth === undefined) auth = "key";
  else if (auth !== "key" && auth !== "password") {
    warn(`host ${h.id}: invalid auth in the host registry, key auth used`);
    auth = "key";
  }
  if (dockerCommand === undefined) dockerCommand = DEFAULT_DOCKER_COMMAND;
  else if (typeof dockerCommand !== "string" || !isDockerCommandAllowed(dockerCommand)) {
    warn(`host ${h.id}: docker command not allowed in the host registry, default used`);
    dockerCommand = DEFAULT_DOCKER_COMMAND;
  }
  const { method: stored, ...rest } = h;
  let method: HostMethod | undefined = stored;
  if (stored !== undefined && !isMethod(stored)) {
    warn(`host ${h.id}: invalid method in the host registry, legacy key method used`);
    method = undefined;
  }
  if ((method === "direct" || method === "agent") && dockerCommand !== DEFAULT_DOCKER_COMMAND) {
    warn(`host ${h.id}: docker command not allowed for its method in the host registry, default used`);
    dockerCommand = DEFAULT_DOCKER_COMMAND;
  }
  return { ...rest, auth, dockerCommand, ...(method !== undefined ? { method } : {}) };
}

const MAX_ID_LENGTH = 64;

const trimDashes = (s: string) => s.replace(/^-+|-+$/g, "");

const slugify = (name: string, max = MAX_ID_LENGTH) =>
  trimDashes(trimDashes(name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, max)) || "host";

/**
 * Hosts persisted in one JSON file. A change is written first and applied in memory only once the
 * file holds it; changes are written one at a time, in call order.
 */
export class HostRegistry {
  private hosts: HostConfig[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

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
      this.hosts = (parsed as HostConfig[]).map((h) => migrate(h, this.warn));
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

  upsert(draft: HostDraft, fingerprint: string): Promise<HostConfig> {
    return this.change(() => {
      const existing = draft.id ? this.get(draft.id) : undefined;
      // Field by field: nothing else the draft carries (a secret, say) reaches the file.
      const { name, transport, address, port, username, auth, method, dockerCommand } = draft;
      const host: HostConfig = {
        id: existing?.id ?? this.freeId(draft.name),
        name,
        transport,
        address,
        port,
        username,
        auth,
        ...(method !== undefined ? { method } : {}),
        dockerCommand,
        hostKeyFingerprint: fingerprint,
      };
      const next = existing ? this.hosts.map((h) => (h.id === host.id ? host : h)) : [...this.hosts, host];
      return { next, result: host };
    });
  }

  remove(id: HostId): Promise<void> {
    return this.change(() => ({ next: this.hosts.filter((h) => h.id !== id), result: undefined }));
  }

  /** Queues a change: computed from the list as the previous changes left it, written, then applied. */
  private change<T>(compute: () => { next: HostConfig[]; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const { next, result } = compute();
      await this.write(next);
      this.hosts = next;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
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

  private async write(hosts: HostConfig[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(hosts, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }
}
