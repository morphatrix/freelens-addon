import fs from "node:fs";
import https from "node:https";
import { moRefType } from "../../common/inventory";
import { IPC } from "../../common/types";
import { isMoRef } from "../../common/validate";
import { connectionOptions, TransportError } from "./http";
import { fetchProps } from "./props";
import type { IncomingMessage } from "node:http";

import type { TransferEvent } from "../../common/types";
import type { VimCaller } from "./inventory";
import type { TlsOptions } from "./tls";

export const MAX_TRANSFERS = 4;
export const PROGRESS_INTERVAL_MS = 500;
/** A transfer that moves no byte for this long is ended. */
export const IDLE_TIMEOUT_MS = 60_000;
const MAX_PARENT_HOPS = 16;
export const EXPIRED = "session expiree ou droit manquant";

/** Where the vCenter is and how its certificate is checked: the same fields as the SOAP transport. */
export interface TransferEndpoint extends TlsOptions {
  address: string;
  port: number;
}

/** The part of a webContents a transfer talks to. */
export interface TransferOwner {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
}

/** Path and query of a datastore file: every segment encoded, datacenter path and datastore name as query. */
export function transferPath(rel: string, dcPath: string, dsName: string): string {
  const path = rel.split("/").map(encodeURIComponent).join("/");
  return `/folder/${path}?dcPath=${encodeURIComponent(dcPath)}&dsName=${encodeURIComponent(dsName)}`;
}

/** Inventory path of a datacenter: the names of its folders below the root folder, then its own. */
export async function datacenterPath(s: VimCaller, dcId: string): Promise<string> {
  const root = (await s.serviceContent()).rootFolder;
  const names: string[] = [];
  let id: string | undefined = dcId;
  let type = "Datacenter";
  for (let hop = 0; id && id !== root && hop < MAX_PARENT_HOPS; hop++) {
    if (!isMoRef(id) || moRefType(id) !== type) break;
    const props = await fetchProps(s, type, id, ["name", "parent"]);
    const name = props.get("name");
    if (!name || name.includes("/")) throw new Error("datacenter introuvable");
    names.unshift(name);
    id = props.get("parent");
    type = "Folder";
  }
  if (id !== root || names.length === 0) throw new Error("datacenter introuvable");
  return names.join("/");
}

export interface TransferJob {
  id: string;
  hostId: string;
  owner: TransferOwner;
  endpoint: TransferEndpoint;
  /** Cookie header value, read from the session by the caller; never sent anywhere but the vCenter. */
  cookie: string;
  /** Path and query, from transferPath. */
  path: string;
  method: "GET" | "PUT";
  localPath: string;
  /** Upload: size of the local file, sent as Content-Length. */
  size?: number;
}

interface Active {
  hostId: string;
  owner: TransferOwner;
  abort: () => void;
}

export interface TransferManagerOptions {
  now?: () => number;
  progressMs?: number;
  idleMs?: number;
}

const unlink = (p: string) => fs.promises.rm(p, { force: true }).catch(() => undefined);

/** Streams files between the disk and the vCenter datastore, with progress sent to the webContents that started them. */
export class TransferManager {
  private readonly active = new Map<string, Active>();
  private readonly now: () => number;
  private readonly progressMs: number;
  private readonly idleMs: number;

  constructor(opts: TransferManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.progressMs = opts.progressMs ?? PROGRESS_INTERVAL_MS;
    this.idleMs = opts.idleMs ?? IDLE_TIMEOUT_MS;
  }

  get count(): number {
    return this.active.size;
  }

  /** Starts the transfer in the background; its outcome comes as evTransfer events. */
  start(job: TransferJob): void {
    if (this.active.size >= MAX_TRANSFERS) throw new Error("trop de transferts en cours");
    if (this.active.has(job.id)) throw new Error("identifiant de transfert deja utilise");
    const cookie = job.cookie;
    let opts: https.RequestOptions;
    try {
      opts = connectionOptions(job.endpoint.address, job.endpoint.port, job.endpoint);
    } catch (e) {
      throw new Error(this.message(e, cookie));
    }
    let done = 0;
    let total = job.method === "PUT" ? (job.size ?? 0) : 0;
    let lastSent = Number.NEGATIVE_INFINITY;
    let finished = false;
    let req: ReturnType<typeof https.request> | undefined;
    let res: IncomingMessage | undefined;
    let file: fs.ReadStream | fs.WriteStream | undefined;
    const part = job.method === "GET" ? `${job.localPath}.part` : undefined;

    const send = (ev: TransferEvent) => {
      try {
        if (!job.owner.isDestroyed?.()) job.owner.send(IPC.evTransfer, ev);
      } catch {
        // the view is gone: the transfer goes on or ends without it
      }
    };
    const progress = () => {
      const t = this.now();
      if (t - lastSent < this.progressMs) return;
      lastSent = t;
      send({ id: job.id, done, total, state: "running" });
    };
    const teardown = () => {
      this.active.delete(job.id);
      req?.destroy();
      res?.destroy();
      file?.destroy();
    };
    const end = (state: "done" | "error" | "cancelled", error?: string) => {
      if (finished) return;
      finished = true;
      teardown();
      const final = async () => {
        if (part && state !== "done") await unlink(part);
        send({ id: job.id, done, total, state, ...(error ? { error } : {}) });
      };
      void final();
    };
    const fail = (e: unknown) => end("error", this.message(e, cookie));
    const http = (status: number) =>
      fail(new TransportError(status === 401 || status === 403 ? EXPIRED : `erreur HTTP ${status}`));

    this.active.set(job.id, { hostId: job.hostId, owner: job.owner, abort: () => end("cancelled") });

    const headers: Record<string, string | number> = { Cookie: cookie };
    if (job.method === "PUT") {
      headers["Content-Length"] = job.size ?? 0;
      headers["Content-Type"] = "application/octet-stream";
    }
    try {
      req = https.request({
        host: job.endpoint.address,
        port: job.endpoint.port,
        method: job.method,
        path: job.path,
        headers,
        ...opts,
      });
    } catch (e) {
      this.active.delete(job.id);
      throw new Error(this.message(e, cookie));
    }
    req.setTimeout(this.idleMs, () => fail(new TransportError("delai depasse")));
    req.on("error", fail);
    send({ id: job.id, done: 0, total, state: "running" });
    lastSent = this.now();

    if (job.method === "PUT") {
      const input = fs.createReadStream(job.localPath, { start: 0, end: Math.max((job.size ?? 0) - 1, 0) });
      file = input;
      if ((job.size ?? 0) === 0) input.destroy();
      req.on("response", (r) => {
        res = r;
        r.resume();
        r.on("error", fail);
        r.on("end", () => {
          const status = r.statusCode ?? 0;
          if (status < 200 || status > 299) return http(status);
          if (done !== total) return fail(new TransportError("fichier local modifie pendant le transfert"));
          end("done");
        });
      });
      input.on("data", (d) => {
        done += d.length;
        progress();
      });
      input.on("error", () => fail(new TransportError("lecture du fichier local impossible")));
      if ((job.size ?? 0) === 0) req.end();
      else input.pipe(req);
      return;
    }

    const out = fs.createWriteStream(part as string, { flags: "w" });
    file = out;
    out.on("error", () => fail(new TransportError("ecriture du fichier local impossible")));
    out.on("finish", () => {
      if (finished) return;
      if (total > 0 && done !== total) return fail(new TransportError("transfert incomplet"));
      fs.promises
        .rename(part as string, job.localPath)
        .then(() => end("done"))
        .catch(() => fail(new TransportError("ecriture du fichier local impossible")));
    });
    req.on("response", (r) => {
      res = r;
      r.on("error", fail);
      const status = r.statusCode ?? 0;
      if (status !== 200) {
        r.resume();
        return http(status);
      }
      const len = Number(r.headers["content-length"]);
      total = Number.isFinite(len) && len > 0 ? len : 0;
      r.on("data", (d: Buffer) => {
        done += d.length;
        progress();
      });
      r.on("aborted", () => fail(new TransportError("connexion interrompue")));
      r.pipe(out);
    });
    req.end();
  }

  /** Only the view that started the transfer can cancel it. */
  cancel(id: string, owner?: TransferOwner): void {
    const a = this.active.get(id);
    if (a && (!owner || a.owner === owner)) a.abort();
  }

  cancelHost(hostId: string): void {
    for (const a of [...this.active.values()]) if (a.hostId === hostId) a.abort();
  }

  cancelAll(): void {
    for (const a of [...this.active.values()]) a.abort();
  }

  /** A fixed text or an error code, with the cookie masked in any case. */
  private message(e: unknown, cookie: string): string {
    let msg: string;
    if (e instanceof TransportError) msg = e.message;
    else {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      msg = `connexion impossible: ${typeof code === "string" ? code : "erreur"}`;
    }
    const secret = cookie.slice(cookie.indexOf("=") + 1);
    for (const v of [cookie, secret]) if (v) msg = msg.replaceAll(v, "***");
    return msg;
  }
}
