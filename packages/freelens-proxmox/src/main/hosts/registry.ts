import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isNodeName, isPort, isTokenId } from "../../common/validate";

import type { HostConfig, HostFallback } from "../../common/types";

export const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** Returns the whitelisted fields of a valid entry, or undefined. Nothing else is carried over. */
function parseHost(raw: unknown): HostConfig | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const h = raw as Record<string, unknown>;
  if (typeof h.id !== "string" || !h.id) return undefined;
  if (typeof h.name !== "string") return undefined;
  if (typeof h.address !== "string" || !h.address) return undefined;
  if (!isPort(h.port) || !isTokenId(h.tokenId)) return undefined;
  if (h.tlsFingerprint !== undefined && (typeof h.tlsFingerprint !== "string" || !FINGERPRINT.test(h.tlsFingerprint))) {
    return undefined;
  }
  return pick({ ...h } as unknown as HostConfig);
}

export const MAX_FALLBACKS = 64;

/** Keeps the valid entries of a raw fallback list; an invalid one is dropped. */
function cleanFallbacks(raw: unknown): HostFallback[] {
  if (!Array.isArray(raw)) return [];
  const out: HostFallback[] = [];
  for (const e of raw) {
    if (out.length >= MAX_FALLBACKS) break;
    if (typeof e !== "object" || e === null) continue;
    const { node, address, fingerprint } = e as Record<string, unknown>;
    if (!isNodeName(node)) continue;
    if (typeof address !== "string" || !address || address.length > 255) continue;
    if (typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) continue;
    out.push({ node, address, fingerprint });
  }
  return out;
}

/** Whitelist of the persisted fields. */
function pick(h: HostConfig): HostConfig {
  const { id, name, address, port, tokenId, tlsFingerprint } = h;
  const fallbacks = cleanFallbacks(h.fallbacks);
  return {
    id,
    name,
    address,
    port,
    tokenId,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
    ...(fallbacks.length ? { fallbacks } : {}),
    ...(isNodeName(h.primaryNode) ? { primaryNode: h.primaryNode } : {}),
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
    ).then(() => undefined);
  }

  delete(id: string): Promise<void> {
    return this.change(() => this.hosts.filter((h) => h.id !== id)).then(() => undefined);
  }

  /**
   * Stores the learned cluster nodes for the endpoint they were read from. Resolves false, without
   * writing, when the host is unknown, nothing changed, or the host no longer has the expected
   * endpoint (checked in the queue, so a re-point queued before it wins).
   */
  setLearned(
    id: string,
    expected: Pick<HostConfig, "address" | "port" | "tokenId">,
    primaryNode: string | undefined,
    fallbacks: HostFallback[],
  ): Promise<boolean> {
    return this.change(() => {
      const current = this.get(id);
      if (!current) return undefined;
      const { address, port, tokenId } = expected;
      if (current.address !== address || current.port !== port || current.tokenId !== tokenId) return undefined;
      const { fallbacks: _f, primaryNode: _p, ...rest } = current;
      const next = pick({ ...rest, ...(primaryNode ? { primaryNode } : {}), fallbacks });
      if (JSON.stringify(next) === JSON.stringify(current)) return undefined;
      return this.hosts.map((h) => (h.id === id ? next : h));
    });
  }

  /** compute returns the new list, or undefined for no change (nothing is written, resolves false). */
  private change(compute: () => HostConfig[] | undefined): Promise<boolean> {
    const run = this.queue.then(async () => {
      const next = compute();
      if (!next) return false;
      await this.write(next);
      this.hosts = next;
      return true;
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
