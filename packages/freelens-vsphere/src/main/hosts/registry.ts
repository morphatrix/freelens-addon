import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isAddress, isPort, isUsername } from "../../common/validate";
import { isFingerprint } from "../vim/tls";

import type { HostConfig } from "../../common/types";

const MAX_CA_BYTES = 64 * 1024;
const PEM_CERT = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g;

/** Only PEM CERTIFICATE blocks, at least one, no private key. */
function isExtraCa(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_CA_BYTES) return false;
  if (v.includes("PRIVATE KEY")) return false;
  return /^\s*$/.test(v.replace(PEM_CERT, "")) && v.includes("BEGIN CERTIFICATE");
}

/** Returns the whitelisted fields of a valid entry, or undefined. Nothing else is carried over. */
function parseHost(raw: unknown): HostConfig | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const h = raw as Record<string, unknown>;
  if (typeof h.id !== "string" || !h.id) return undefined;
  if (typeof h.name !== "string") return undefined;
  if (!isAddress(h.address)) return undefined;
  if (!isPort(h.port) || !isUsername(h.username)) return undefined;
  if (h.tlsFingerprint !== undefined && (typeof h.tlsFingerprint !== "string" || !isFingerprint(h.tlsFingerprint))) {
    return undefined;
  }
  if (h.extraCa !== undefined && !isExtraCa(h.extraCa)) return undefined;
  return pick({ ...h } as unknown as HostConfig);
}

/** Whitelist of the persisted fields. */
function pick(h: HostConfig): HostConfig {
  const { id, name, address, port, username, tlsFingerprint, extraCa } = h;
  return {
    id,
    name,
    address,
    port,
    username,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
    ...(extraCa ? { extraCa } : {}),
  };
}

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

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.hosts = [];
        return;
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("not an array");
    } catch (e) {
      throw new Error(`corrupt host registry ${this.file}: ${(e as Error).message}`);
    }
    const hosts: HostConfig[] = [];
    (parsed as unknown[]).forEach((entry, i) => {
      const h = parseHost(entry);
      if (h) hosts.push(h);
      else this.warn(`host registry: entry ${i} is invalid and was skipped`);
    });
    this.hosts = hosts;
  }

  list(): HostConfig[] {
    return [...this.hosts];
  }

  get(id: string): HostConfig | undefined {
    return this.hosts.find((h) => h.id === id);
  }

  save(h: HostConfig): Promise<void> {
    const host = pick(h);
    return this.change(() =>
      this.get(host.id) ? this.hosts.map((x) => (x.id === host.id ? host : x)) : [...this.hosts, host],
    );
  }

  delete(id: string): Promise<void> {
    return this.change(() => this.hosts.filter((h) => h.id !== id));
  }

  private change(compute: () => HostConfig[]): Promise<void> {
    const run = this.queue.then(async () => {
      const next = compute();
      await this.write(next);
      this.hosts = next;
    });
    this.queue = run.catch(() => undefined);
    return run;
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
