import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AUTH_STATE_UNREADABLE } from "../../common/types";

import type { LoginBlock } from "../vim/session";

const MAX_ID = 128;
const MAX_MESSAGE = 300;

/** Put on a host whose persisted state cannot be read: no automatic login, handled like a refused password. */
const UNREADABLE: LoginBlock = { refused: false, message: AUTH_STATE_UNREADABLE };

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

  /**
   * Reads the file. Fails safe: a read error other than ENOENT throws; unreadable JSON or a root that is not an
   * object blocks every host of hostIds (the registry) and keeps the file as .corrupt; an entry of a valid id with an
   * invalid shape blocks that host.
   */
  async load(hostIds: readonly string[]): Promise<void> {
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
      this.warn(`auth state ${this.file} is unreadable: every vCenter is blocked, the file is kept as .corrupt`);
      this.blocks = new Map(hostIds.map((id) => [id, UNREADABLE]));
      // Copied, then replaced atomically: the path never goes missing, which would read as "nothing blocked".
      await copyFile(this.file, `${this.file}.corrupt`);
      await this.persist().catch(() => undefined);
      return;
    }
    const blocks = new Map<string, LoginBlock>();
    for (const [id, entry] of Object.entries(parsed)) {
      if (id.length === 0 || id.length > MAX_ID) {
        this.warn("auth state: an entry with an invalid id was skipped");
        continue;
      }
      const b = parseBlock(entry);
      if (!b) this.warn("auth state: an invalid entry blocks its vCenter");
      blocks.set(id, b ?? UNREADABLE);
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
    const run = this.queue
      .then(() => this.write(Object.fromEntries(this.blocks)))
      .catch((e: unknown) => {
        this.warn(`auth state: write failed (${(e as NodeJS.ErrnoException).code ?? "erreur"})`);
        throw e;
      });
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
