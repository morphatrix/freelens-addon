import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { LoginBlock } from "../vim/session";

const MAX_ID = 128;
const MAX_MESSAGE = 300;

const cleanMessage = (s: string): string =>
  s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE);

function parseBlock(raw: unknown): LoginBlock | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const b = raw as Record<string, unknown>;
  if (typeof b.refused !== "boolean" || typeof b.message !== "string") return undefined;
  return { refused: b.refused, message: cleanMessage(b.message) };
}

/**
 * Hosts whose logins are blocked, kept across restarts (anti-lockout: a password refused before a restart is not
 * sent again after it). One JSON file next to hosts.json, no secret in it: host id, refused flag, error message.
 * A change is applied in memory at once (sessions built from then on see it) and written atomically, in call order.
 */
export class AuthStateStore {
  private blocks = new Map<string, LoginBlock>();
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
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.warn(`auth state ${this.file} is corrupt and was ignored`);
      return;
    }
    const blocks = new Map<string, LoginBlock>();
    for (const [id, entry] of Object.entries(parsed)) {
      const b = id.length > 0 && id.length <= MAX_ID ? parseBlock(entry) : undefined;
      if (b) blocks.set(id, b);
      else this.warn("auth state: an invalid entry was skipped");
    }
    this.blocks = blocks;
  }

  get(id: string): LoginBlock | undefined {
    return this.blocks.get(id);
  }

  set(id: string, b: LoginBlock): Promise<void> {
    this.blocks.set(id, { refused: b.refused, message: cleanMessage(b.message) });
    return this.persist();
  }

  clear(id: string): Promise<void> {
    if (!this.blocks.delete(id)) return this.queue.then(() => undefined);
    return this.persist();
  }

  private persist(): Promise<void> {
    const run = this.queue.then(() => this.write(Object.fromEntries(this.blocks)));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(data: Record<string, LoginBlock>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }
}
