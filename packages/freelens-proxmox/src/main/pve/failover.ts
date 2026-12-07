import { failureKind, PveError } from "./client";

import type WebSocket from "ws";

import type { HttpsTransportOptions, PveTransport } from "./client";

export const PROBE_TIMEOUT_MS = 3000;
export const DOWN_COOLDOWN_MS = 60_000;
/** HTTP answers of a gateway (load balancer) whose backends are gone. */
const GATEWAY_STATUS = new Set([502, 503, 504]);

export interface NodeEndpoint {
  node?: string;
  address: string;
  tlsFingerprint?: string;
}

export interface ActiveNode {
  node?: string;
  address: string;
  primary: boolean;
}

export interface FailoverTransport extends PveTransport {
  active(): ActiveNode;
  /** Replaces the fallbacks; the active node is kept if it is still the entered node or still listed, else the entered node becomes active. */
  setFallbacks(fallbacks: NodeEndpoint[]): void;
  /** Probes the entered node (3 s); if it answers it becomes active. Returns true when the entered node is active afterwards. */
  tryPrimary(): Promise<boolean>;
  /** Certificate changes seen on nodes that are not serving, in French; undefined when there is none. */
  warning(): string | undefined;
}

export interface FailoverOptions {
  primary: NodeEndpoint;
  fallbacks: NodeEndpoint[];
  port: number;
  tokenId: string;
  secret: string;
  ca?: string[];
  create: (opts: HttpsTransportOptions) => PveTransport;
  now?: () => number;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

interface Entry {
  endpoint: NodeEndpoint;
  primary: boolean;
  client?: PveTransport;
  probe?: PveTransport;
  downUntil: number;
  lastError?: PveError;
  /** The last probe of this node failed on its certificate; cleared when it answers again. */
  certChanged?: boolean;
}

const label = (e: Entry) => e.endpoint.node ?? e.endpoint.address;

/**
 * Sends every call to the active node and moves to another cluster node when the active one
 * stops answering at the transport level (connect, reset, or a timeout confirmed by a probe), or
 * when the entered node answers 502/503/504 and its probe fails too (load balancer with no
 * backend). Other HTTP answers and TLS failures never move it. One scan at a time; callers share it.
 */
export function createFailoverTransport(o: FailoverOptions): FailoverTransport {
  const now = o.now ?? Date.now;
  const primary: Entry = { endpoint: o.primary, primary: true, downUntil: 0 };
  let fallbacks: Entry[] = [];
  let active: Entry = primary;
  let scan: Promise<Entry> | null = null;
  /** Set when the last scan found no node; requests fail with it until exhaustedUntil. */
  let exhausted: PveError | null = null;
  /** End of the fail-fast window, counted from the end of the scan that found no node. */
  let exhaustedUntil = 0;

  const build = (e: Entry, probe: boolean): PveTransport =>
    o.create({
      address: e.endpoint.address,
      port: o.port,
      tokenId: o.tokenId,
      secret: o.secret,
      tlsFingerprint: e.endpoint.tlsFingerprint,
      ca: o.ca,
      ...(probe ? { timeoutMs: PROBE_TIMEOUT_MS } : {}),
    });
  const client = (e: Entry) => {
    e.client ??= build(e, false);
    return e.client;
  };
  const prober = (e: Entry) => {
    e.probe ??= build(e, true);
    return e.probe;
  };

  const toPveError = (e: unknown): PveError =>
    e instanceof PveError ? e : new PveError(e instanceof Error ? e.message : String(e));

  const markDown = (e: Entry, err: unknown) => {
    e.lastError = toPveError(err);
    e.downUntil = now() + DOWN_COOLDOWN_MS;
  };

  /** Probes a node (3 s) and records its certificate state; never throws. */
  const probe = async (e: Entry): Promise<{ ok: true } | { ok: false; err: unknown }> => {
    try {
      await prober(e).request("GET", "/version");
      e.certChanged = false;
      return { ok: true };
    } catch (err) {
      e.lastError = toPveError(err);
      e.certChanged = failureKind(err) === "tls";
      return { ok: false, err };
    }
  };
  const probeOk = async (e: Entry): Promise<boolean> => (await probe(e)).ok;

  const setFallbackList = (list: NodeEndpoint[]) => {
    const previous = new Map(fallbacks.map((e) => [e.endpoint.address, e]));
    const next: Entry[] = [];
    for (const endpoint of list) {
      // Fallbacks are always pinned; the entered node is never a fallback.
      if (!endpoint.tlsFingerprint || endpoint.address === o.primary.address) continue;
      if (next.some((e) => e.endpoint.address === endpoint.address)) continue;
      const old = previous.get(endpoint.address);
      if (old && old.endpoint.tlsFingerprint === endpoint.tlsFingerprint) {
        old.endpoint = endpoint;
        next.push(old);
      } else {
        next.push({ endpoint, primary: false, downUntil: old?.downUntil ?? 0 });
      }
    }
    fallbacks = next;
  };
  setFallbackList(o.fallbacks);

  /**
   * Probes every candidate at once, so a scan lasts one probe timeout whatever the node count,
   * and activates the first in candidate order (entered node first) that answered.
   */
  const runScan = async (failed: Entry | undefined, ignoreCooldown: boolean): Promise<Entry> => {
    const at = now();
    const candidates = [primary, ...fallbacks].filter((c) => c !== failed && (ignoreCooldown || c.downUntil <= at));
    const probes = candidates.map((c) =>
      probe(c).then((r) => {
        if (r.ok) c.downUntil = 0;
        else markDown(c, r.err);
        return r.ok;
      }),
    );
    const mismatches: Entry[] = [];
    for (const [i, c] of candidates.entries()) {
      if (!(await probes[i])) {
        if (!c.primary && c.certChanged) mismatches.push(c);
        continue;
      }
      // setFallbacks may have dropped this node while it was probed.
      if (!c.primary && !fallbacks.includes(c)) continue;
      active = c;
      exhausted = null;
      return c;
    }
    const base = primary.lastError ?? failed?.lastError ?? new PveError("aucun noeud joignable", undefined, "connect");
    const suffix = mismatches.map((m) => ` ; ${label(m)} : certificat change`).join("");
    const err = new PveError(`${base.message}${suffix}`, base.status, base.kind);
    err.cause = base;
    exhausted = err;
    exhaustedUntil = now() + DOWN_COOLDOWN_MS;
    throw err;
  };

  const startScan = (failed: Entry | undefined, ignoreCooldown: boolean): Promise<Entry> => {
    if (!scan) {
      scan = runScan(failed, ignoreCooldown).finally(() => {
        scan = null;
      });
    }
    return scan;
  };

  /** The node to send to: waits for a running scan, fails fast while every node is down. */
  const current = async (): Promise<Entry> => {
    if (scan) return scan;
    if (exhausted) {
      if (now() < exhaustedUntil) throw exhausted;
      return startScan(undefined, true);
    }
    return active;
  };

  /** Marks the failed node down and scans, unless another caller already moved on. */
  const failover = async (failed: Entry, err: unknown): Promise<Entry> => {
    if (scan) return scan;
    if (failed !== active) return current();
    markDown(failed, err);
    return startScan(failed, false);
  };

  /**
   * Decides whether a failure on node means the node is gone. Returns false when the error
   * must be rethrown as is (http, tls, untagged, or a timeout or a 502/503/504 of the entered
   * node while its /version probe still answers).
   */
  const nodeLost = async (node: Entry, err: unknown): Promise<boolean> => {
    const kind = failureKind(err);
    if (kind === "connect" || kind === "reset") return true;
    // A load balancer in front of the entered node answers 502/503/504 when no node behind it does.
    const gateway = kind === "http" && node.primary && GATEWAY_STATUS.has((err as PveError).status ?? 0);
    if (kind !== "timeout" && !gateway) return false;
    // Already switched by another caller: no need to probe the old node.
    if (node !== active || scan) return true;
    return !(await probeOk(node));
  };

  /** For calls that are never replayed: switch for the next call, then rethrow. */
  const once = async <T>(call: (t: PveTransport) => Promise<T>): Promise<T> => {
    const node = await current();
    try {
      return await call(client(node));
    } catch (err) {
      if (await nodeLost(node, err)) await failover(node, err).catch(() => undefined);
      throw err;
    }
  };

  const requestRaw = async <T>(
    method: Method,
    path: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<{ data: T; extra: Record<string, unknown> }> => {
    const node = await current();
    try {
      return await client(node).requestRaw<T>(method, path, params);
    } catch (err) {
      if (!(await nodeLost(node, err))) throw err;
      const next = await failover(node, err);
      const replay = method === "GET" || failureKind(err) === "connect";
      if (!replay) throw err;
      return client(next).requestRaw<T>(method, path, params);
    }
  };

  return {
    active: () => ({ node: active.endpoint.node, address: active.endpoint.address, primary: active.primary }),
    setFallbacks(list: NodeEndpoint[]) {
      setFallbackList(list);
      if (!active.primary && !fallbacks.includes(active)) {
        const kept = fallbacks.find((e) => e.endpoint.address === active.endpoint.address);
        active = kept ?? primary;
      }
    },
    async tryPrimary() {
      if (scan) await scan.catch(() => undefined);
      if (active === primary && !exhausted) return true;
      if (!(await probeOk(primary))) return false;
      primary.downUntil = 0;
      active = primary;
      exhausted = null;
      return true;
    },
    warning() {
      const notes: string[] = [];
      if (primary.certChanged) notes.push(`${label(primary)} : certificat change, retour impossible`);
      for (const e of fallbacks) if (e.certChanged) notes.push(`${label(e)} : certificat change`);
      return notes.length ? notes.join(" ; ") : undefined;
    },
    requestRaw,
    async request<T>(method: Method, path: string, params?: Record<string, string | number | boolean>): Promise<T> {
      return (await requestRaw<T>(method, path, params)).data;
    },
    upload(path, fields, file, onProgress, signal) {
      return once((t) => t.upload(path, fields, file, onProgress, signal));
    },
    openWebSocket(path: string, protocols?: string[]): Promise<WebSocket> {
      return once((t) => t.openWebSocket(path, protocols));
    },
  };
}
