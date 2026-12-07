import { randomUUID } from "node:crypto";
import { jobParams, parseBackups, parseJobs } from "../common/backups";
import { parseConfig } from "../common/config";
import {
  checkConfigChange,
  isBios,
  isBridgeName,
  isCpuModel,
  isDiskKey,
  isGuestName,
  isMachine,
  isOstype,
  isScsihw,
} from "../common/config-keys";
import { DEFAULT_LIMIT } from "../common/search";
import { parseSnapshots } from "../common/snapshots";
import { CONSOLE_DETACHED, IPC } from "../common/types";
import {
  actionsFor,
  isBackupCompress,
  isBackupMode,
  isBackupVolid,
  isCtPassword,
  isGuestAction,
  isIpCidr,
  isIpv4,
  isIsoVolid,
  isJobComment,
  isJobId,
  isNewVmid,
  isNodeName,
  isNoteText,
  isPort,
  isSchedule,
  isSnapshotName,
  isSshPublicKeys,
  isStorageName,
  isTemplateVolid,
  isTokenId,
  isUpid,
  isVmid,
  MAX_FRAME_BYTES,
  MAX_INPUT_BYTES,
  notesTemplate,
  parseRetention,
} from "../common/validate";
import { SESSION_ID_RE } from "./consoles";
import { registerAdminHandlers } from "./ipc-admin";
import { registerStorageHandlers } from "./ipc-storage";
import { createHttpsTransport } from "./pve/client";
import { learnFallbacks } from "./pve/cluster-nodes";
import { createFailoverTransport } from "./pve/failover";
import { normalizeFingerprint, probeTls } from "./pve/tls";

import type {
  BackupEntry,
  BackupJob,
  BackupJobDraft,
  BackupNowOptions,
  BackupStorage,
  CloneDraft,
  ConnectionTest,
  CtDraft,
  GuestAction,
  GuestConfig,
  HostConfig,
  HostDraft,
  HostFallback,
  HostState,
  NodeCaps,
  RestoreOptions,
  Snapshot,
  TaskLogLine,
  TaskStatus,
  VmDraft,
  VncKind,
  VncStart,
} from "../common/types";
import type { ConsoleManager, ConsoleOwner } from "./consoles";
import type { HostRegistry } from "./hosts/registry";
import type { HostSecrets } from "./hosts/secrets";
import type { Lookup } from "./net/resolve";
import type { HttpsTransportOptions, PveTransport } from "./pve/client";
import type { ActiveNode, FailoverTransport, NodeEndpoint } from "./pve/failover";
import type { SearchIndex } from "./search-index";
import type { HostWatcher } from "./watcher";

export interface IpcHandlerRegistrar {
  handle(ch: string, fn: (e: unknown, ...a: any[]) => unknown): void;
}

export interface IpcDeps {
  registry: HostRegistry;
  secrets: HostSecrets;
  watcher: Pick<HostWatcher, "states" | "select" | "refresh">;
  index: Pick<SearchIndex, "query">;
  transports: Transports;
  consoles: Pick<
    ConsoleManager,
    "startTerm" | "startVnc" | "input" | "resize" | "send" | "stop" | "stopHost" | "stopGuest"
  >;
  /** Closes the detached console windows of the host. */
  closeDetachedConsoles?: (hostId: string) => void;
  /** Opens the detached console window (Electron) of a guest; absent, the detachment is refused. */
  consoleDetach?: (
    host: HostConfig,
    guest: { node: string; kind: VncKind; vmid: number; name: string },
  ) => Promise<void>;
  probeTls?: typeof probeTls;
  createTransport?: (opts: HttpsTransportOptions) => PveTransport;
  newId?: () => string;
  emit?: (channel: string, ...args: unknown[]) => void;
}

const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const FINGERPRINT_ANY = /([0-9A-F]{2}:){31}[0-9A-F]{2}/gi;
const LOG_LIMIT = 500;
const MAX_GUEST_NAME = 200;
const MAX_SEARCH_LIMIT = 200;
const searchLimit = (v: unknown): number =>
  typeof v === "number" && Number.isInteger(v) ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, v)) : DEFAULT_LIMIT;
const isSize = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;

export type Transports = ReturnType<typeof createTransports>;

/** Transports built on demand from the registry and the secret store, one failover transport per host id. */
export function createTransports(
  registry: HostRegistry,
  secrets: HostSecrets,
  create: (opts: HttpsTransportOptions) => PveTransport = createHttpsTransport,
  warn: (message: string) => void = () => undefined,
  /** Resolves a host name to its addresses, to recognise the entered node; defaults to dns.lookup. */
  lookup?: Lookup,
) {
  const cache = new Map<string, Promise<FailoverTransport>>();
  /** The built transports, for the synchronous active() read. */
  const ready = new Map<string, FailoverTransport>();
  const maintaining = new Map<string, Promise<void>>();

  const get = (hostId: string): Promise<FailoverTransport> => {
    const cached = cache.get(hostId);
    if (cached) return cached;
    const host = registry.get(hostId);
    if (!host) return Promise.reject(new Error(`hote inconnu: ${hostId}`));
    const built: Promise<FailoverTransport> = secrets.getTokenSecret(hostId).then((secret) => {
      const t = createFailoverTransport({
        primary: {
          address: host.address,
          ...(host.primaryNode ? { node: host.primaryNode } : {}),
          ...(host.tlsFingerprint ? { tlsFingerprint: host.tlsFingerprint } : {}),
        },
        fallbacks: (host.fallbacks ?? []).map(toEndpoint),
        port: host.port,
        tokenId: host.tokenId,
        secret,
        create,
      });
      if (cache.get(hostId) === built) ready.set(hostId, t);
      return t;
    });
    // A failed build is not cached: the next call retries.
    built.catch(() => {
      if (cache.get(hostId) === built) cache.delete(hostId);
    });
    cache.set(hostId, built);
    return built;
  };

  const invalidate = (hostId: string) => {
    cache.delete(hostId);
    ready.delete(hostId);
  };

  /** Learns the cluster nodes while the entered node is active; on a fallback, tries the entered node instead. */
  const runMaintain = async (hostId: string): Promise<void> => {
    const host = registry.get(hostId);
    if (!host) return;
    const t = await get(hostId);
    if (!t.active().primary) {
      await t.tryPrimary();
      return;
    }
    const learned = await learnFallbacks(t, host.fallbacks ?? [], {
      address: host.address,
      ...(host.primaryNode ? { primaryNode: host.primaryNode } : {}),
      ...(lookup ? { lookup } : {}),
    });
    // Learning only from the entered node, and only for the endpoint it was read for.
    if (!learned || !t.active().primary) return;
    // The endpoint is checked again inside the registry queue: a re-point queued meanwhile wins.
    const expected = { address: host.address, port: host.port, tokenId: host.tokenId };
    if (!(await registry.setLearned(hostId, expected, learned.primaryNode, learned.fallbacks))) return;
    ready.get(hostId)?.setFallbacks(learned.fallbacks.map(toEndpoint));
  };

  /** One maintenance at a time per host; errors are logged (host id and message only) and swallowed. */
  const maintain = (hostId: string): Promise<void> => {
    const running = maintaining.get(hostId);
    if (running) return running;
    const run = runMaintain(hostId)
      .catch((e: unknown) => {
        // Messages may quote a certificate fingerprint (pin mismatch): keep it out of the log.
        warn(`failover maintenance failed for host ${hostId}: ${messageOf(e).replace(FINGERPRINT_ANY, "***")}`);
      })
      .finally(() => {
        if (maintaining.get(hostId) === run) maintaining.delete(hostId);
      });
    maintaining.set(hostId, run);
    return run;
  };

  return {
    get,
    invalidate,
    /** The node serving the host; undefined until its transport is built. */
    active: (hostId: string): ActiveNode | undefined => ready.get(hostId)?.active(),
    /** Certificate changes seen on the host's other nodes; undefined until its transport is built. */
    warning: (hostId: string): string | undefined => ready.get(hostId)?.warning(),
    maintain,
  };
}

const toEndpoint = (f: HostFallback): NodeEndpoint => ({
  node: f.node,
  address: f.address,
  tlsFingerprint: f.fingerprint,
});

const sameEndpoint = (a: Omit<HostConfig, "id">, b: Omit<HostConfig, "id">): boolean =>
  a.address === b.address && a.port === b.port && a.tokenId === b.tokenId;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Validates a draft and returns its normalised, secret-free host fields. */
function checkDraft(draft: HostDraft): Omit<HostConfig, "id"> {
  if (typeof draft !== "object" || draft === null) throw new Error("brouillon invalide");
  const address = typeof draft.address === "string" ? draft.address.trim() : "";
  if (!address) throw new Error("adresse requise");
  if (!isPort(draft.port)) throw new Error("port invalide");
  if (!isTokenId(draft.tokenId)) throw new Error("identifiant de jeton invalide");
  let tlsFingerprint: string | undefined;
  if (draft.tlsFingerprint) {
    tlsFingerprint = normalizeFingerprint(draft.tlsFingerprint);
    if (!FINGERPRINT.test(tlsFingerprint)) throw new Error("empreinte TLS invalide");
  }
  const name = typeof draft.name === "string" && draft.name.trim() ? draft.name.trim() : address;
  return { name, address, port: draft.port, tokenId: draft.tokenId, ...(tlsFingerprint ? { tlsFingerprint } : {}) };
}

export function registerHandlers(ipc: IpcHandlerRegistrar, deps: IpcDeps): void {
  const { registry, secrets, watcher, consoles } = deps;
  const probe = deps.probeTls ?? probeTls;
  const create = deps.createTransport ?? createHttpsTransport;
  const newId = deps.newId ?? randomUUID;
  const invalidate = deps.transports.invalidate;
  const transport = deps.transports.get;
  const refresh = () => {
    watcher.refresh().catch(() => undefined);
  };
  /** Only the message crosses to the renderer: no stack, no header. */
  const on = (ch: string, fn: (...a: any[]) => unknown) =>
    ipc.handle(ch, async (_e, ...a) => {
      try {
        return await fn(...a);
      } catch (e) {
        throw new Error(messageOf(e));
      }
    });
  /** Same as on, with the webContents that sent the call as first argument (undefined if absent). */
  const onFrom = (ch: string, fn: (owner: ConsoleOwner | undefined, ...a: any[]) => unknown) =>
    ipc.handle(ch, async (e, ...a) => {
      try {
        const sender = (e as { sender?: unknown } | undefined)?.sender;
        const owner =
          typeof sender === "object" && sender !== null && typeof (sender as ConsoleOwner).on === "function"
            ? (sender as ConsoleOwner)
            : undefined;
        return await fn(owner, ...a);
      } catch (err) {
        throw new Error(messageOf(err));
      }
    });
  /** The host is gone or changed: its tabs are told, its detached windows close. */
  const endConsoles = (hostId: string) => {
    consoles.stopHost(hostId);
    deps.closeDetachedConsoles?.(hostId);
  };
  const knownHost = (id: unknown): string => {
    if (typeof id !== "string" || !registry.get(id)) throw new Error("hote inconnu");
    return id;
  };

  const sessionId = (id: unknown): string => {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new Error("session invalide");
    return id;
  };
  const checkSize = (cols: unknown, rows: unknown) => {
    if (!isSize(cols) || !isSize(rows)) throw new Error("taille invalide");
  };

  on(IPC.hostsList, (): HostConfig[] => registry.list());
  on(IPC.hostsStates, (): HostState[] => watcher.states());

  on(IPC.hostsSave, async (draft: HostDraft): Promise<HostConfig> => {
    const fields = checkDraft(draft);
    const secret = typeof draft.tokenSecret === "string" ? draft.tokenSecret : "";
    const existing = draft.id ? registry.get(draft.id) : undefined;
    if (draft.id && !existing) throw new Error("hote inconnu");
    if (!existing && !secret) throw new Error("secret du jeton requis");
    // The stored secret stays bound to the endpoint and token id it was given for.
    if (existing && !secret && !sameEndpoint(existing, fields)) throw new Error("secret du jeton requis");
    // Learned cluster nodes stay with the endpoint they were learned from.
    const learned =
      existing && sameEndpoint(existing, fields)
        ? {
            ...(existing.fallbacks ? { fallbacks: existing.fallbacks } : {}),
            ...(existing.primaryNode ? { primaryNode: existing.primaryNode } : {}),
          }
        : {};
    const host: HostConfig = { id: existing?.id ?? newId(), ...fields, ...learned };
    let previous: string | undefined;
    if (secret && existing) previous = await secrets.getTokenSecret(host.id).catch(() => undefined);
    if (secret) await secrets.setTokenSecret(host.id, secret);
    try {
      await registry.save(host);
    } catch (e) {
      // A failed save must not leave the new secret behind: restore the old one, or remove it.
      if (secret) {
        if (previous !== undefined) await secrets.setTokenSecret(host.id, previous).catch(() => undefined);
        else await secrets.delete(host.id).catch(() => undefined);
      }
      throw e;
    }
    invalidate(host.id);
    if (existing && !sameEndpoint(existing, fields)) endConsoles(host.id);
    refresh();
    return host;
  });

  on(IPC.hostsDelete, async (id: string): Promise<void> => {
    knownHost(id);
    await registry.delete(id);
    await secrets.delete(id).catch(() => undefined);
    invalidate(id);
    endConsoles(id);
    refresh();
  });

  on(IPC.hostsTest, async (draft: HostDraft): Promise<ConnectionTest> => {
    let secret = typeof draft?.tokenSecret === "string" ? draft.tokenSecret : "";
    const scrub = (m: string) => (secret ? m.split(secret).join("***") : m);
    try {
      const fields = checkDraft(draft);
      let tls;
      try {
        tls = await probe(fields.address, fields.port);
      } catch (e) {
        return { ok: false, error: scrub(messageOf(e)) };
      }
      if (fields.tlsFingerprint) {
        if (normalizeFingerprint(tls.fingerprint) !== fields.tlsFingerprint) {
          return { ok: false, tls, error: `certificat change, empreinte ${normalizeFingerprint(tls.fingerprint)}` };
        }
      } else if (!tls.trusted) {
        return { ok: false, tls, error: "certificat non reconnu" };
      }
      const saved = draft.id ? registry.get(draft.id) : undefined;
      if (!secret && saved && sameEndpoint(saved, fields)) secret = await secrets.getTokenSecret(saved.id);
      if (!secret) return { ok: false, tls, error: "secret du jeton requis" };
      const t = create({
        address: fields.address,
        port: fields.port,
        tokenId: fields.tokenId,
        secret,
        ...(fields.tlsFingerprint ? { tlsFingerprint: fields.tlsFingerprint } : {}),
      });
      const v = await t.request<{ version?: unknown }>("GET", "/version");
      return { ok: true, tls, ...(typeof v?.version === "string" ? { version: v.version } : {}) };
    } catch (e) {
      return { ok: false, error: scrub(messageOf(e)) };
    }
  });

  on(IPC.watchSelect, (hostId: string | null) => {
    watcher.select(typeof hostId === "string" ? hostId : undefined);
  });
  on(IPC.watchRefresh, () => {
    refresh();
  });
  on(IPC.vmSearch, (q: unknown, limit: unknown) =>
    deps.index.query(typeof q === "string" ? q : "", searchLimit(limit), watcher.states()),
  );

  on(
    IPC.guestAction,
    async (hostId: string, node: string, type: string, vmid: number, action: string): Promise<string> => {
      knownHost(hostId);
      if (!isNodeName(node)) throw new Error("noeud invalide");
      if (type !== "qemu" && type !== "lxc") throw new Error("type invalide");
      if (!isVmid(vmid)) throw new Error("vmid invalide");
      if (!isGuestAction(action) || !actionsFor(type).includes(action as GuestAction)) {
        throw new Error("action invalide");
      }
      const upid = await (await transport(hostId)).request<unknown>(
        "POST",
        `/nodes/${node}/${type}/${vmid}/status/${action}`,
      );
      if (!isUpid(upid)) throw new Error("reponse inattendue de Proxmox");
      return upid;
    },
  );

  const guestRef = (hostId: unknown, node: unknown, type: unknown, vmid: unknown) => {
    knownHost(hostId);
    if (!isNodeName(node)) throw new Error("noeud invalide");
    if (type !== "qemu" && type !== "lxc") throw new Error("type invalide");
    if (!isVmid(vmid)) throw new Error("vmid invalide");
    return { hostId: hostId as string, base: `/nodes/${node}/${type}/${vmid}`, type: type as "qemu" | "lxc" };
  };
  const snapName = (name: unknown): string => {
    if (!isSnapshotName(name)) throw new Error("nom de snapshot invalide");
    return name;
  };
  const expectUpid = (upid: unknown): string => {
    if (!isUpid(upid)) throw new Error("reponse inattendue de Proxmox");
    return upid;
  };

  on(IPC.guestConfig, async (hostId: string, node: string, type: string, vmid: number): Promise<GuestConfig> => {
    const r = guestRef(hostId, node, type, vmid);
    const t = await transport(r.hostId);
    const [config, pending] = await Promise.all([
      t.request<unknown>("GET", `${r.base}/config`),
      t.request<unknown>("GET", `${r.base}/pending`),
    ]);
    return parseConfig(config, pending);
  });

  const optionalUpid = (res: unknown): string | null => (res === null || res === undefined ? null : expectUpid(res));

  on(
    IPC.guestConfigSet,
    async (
      hostId: string,
      node: string,
      type: string,
      vmid: number,
      set: Record<string, string>,
      del: string[],
      digest: string,
    ): Promise<string | null> => {
      const r = guestRef(hostId, node, type, vmid);
      if (typeof digest !== "string" || !/^[0-9a-f]{40}$/.test(digest)) throw new Error("digest invalide");
      const err = checkConfigChange(r.type, set, del);
      if (err !== null) throw new Error(err);
      const params: Record<string, string> = { ...set, digest };
      if (del.length > 0) params.delete = del.join(",");
      const t = await transport(r.hostId);
      if (r.type === "lxc") {
        await t.request<unknown>("PUT", `${r.base}/config`, params);
        return null;
      }
      return optionalUpid(await t.request<unknown>("POST", `${r.base}/config`, params));
    },
  );

  on(
    IPC.diskResize,
    async (
      hostId: string,
      node: string,
      type: string,
      vmid: number,
      disk: string,
      gib: number,
    ): Promise<string | null> => {
      const r = guestRef(hostId, node, type, vmid);
      if (typeof disk !== "string" || !isDiskKey(r.type, disk)) throw new Error("disque invalide");
      if (!Number.isInteger(gib) || gib < 1 || gib > 65536) throw new Error("taille invalide");
      return optionalUpid(
        await (await transport(r.hostId)).request<unknown>("PUT", `${r.base}/resize`, { disk, size: `+${gib}G` }),
      );
    },
  );

  on(IPC.snapshotList, async (hostId: string, node: string, type: string, vmid: number): Promise<Snapshot[]> => {
    const r = guestRef(hostId, node, type, vmid);
    return parseSnapshots(await (await transport(r.hostId)).request<unknown>("GET", `${r.base}/snapshot`));
  });

  on(
    IPC.snapshotCreate,
    async (
      hostId: string,
      node: string,
      type: string,
      vmid: number,
      name: string,
      description: string,
      vmstate: boolean,
    ): Promise<string> => {
      const r = guestRef(hostId, node, type, vmid);
      const n = snapName(name);
      if (!isNoteText(description)) throw new Error("description invalide");
      if (typeof vmstate !== "boolean") throw new Error("option vmstate invalide");
      const params: Record<string, string | number> = { snapname: n };
      if (description) params.description = description;
      if (r.type === "qemu" && vmstate) params.vmstate = 1;
      return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/snapshot`, params));
    },
  );

  on(
    IPC.snapshotRollback,
    async (hostId: string, node: string, type: string, vmid: number, name: string): Promise<string> => {
      const r = guestRef(hostId, node, type, vmid);
      const n = snapName(name);
      return expectUpid(
        await (await transport(r.hostId)).request<unknown>(
          "POST",
          `${r.base}/snapshot/${encodeURIComponent(n)}/rollback`,
        ),
      );
    },
  );

  on(
    IPC.snapshotDelete,
    async (hostId: string, node: string, type: string, vmid: number, name: string): Promise<string> => {
      const r = guestRef(hostId, node, type, vmid);
      const n = snapName(name);
      return expectUpid(
        await (await transport(r.hostId)).request<unknown>("DELETE", `${r.base}/snapshot/${encodeURIComponent(n)}`),
      );
    },
  );

  const nodeRef = (hostId: unknown, node: unknown) => {
    knownHost(hostId);
    if (!isNodeName(node)) throw new Error("noeud invalide");
    return { hostId: hostId as string, base: `/nodes/${node}` };
  };
  const storageName = (s: unknown): string => {
    if (!isStorageName(s)) throw new Error("stockage invalide");
    return s;
  };
  const volidOf = (v: unknown): string => {
    if (!isBackupVolid(v)) throw new Error("volid invalide");
    return v;
  };
  const jobId = (id: unknown): string => {
    if (!isJobId(id)) throw new Error("id de job invalide");
    return id;
  };
  const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

  on(IPC.nodeCaps, async (hostId: string, node: string): Promise<NodeCaps> => {
    const r = nodeRef(hostId, node);
    const t = await transport(r.hostId);
    // A failing sub-call (rights, feature missing) leaves its field empty instead of failing the whole read.
    const get = async (path: string, params?: Record<string, string | number>): Promise<unknown[]> => {
      try {
        const raw = await t.request<unknown>("GET", path, params);
        return Array.isArray(raw) ? raw : [];
      } catch {
        return [];
      }
    };
    const strings = (raw: unknown[], field: string): string[] =>
      raw.flatMap((e) => (isObject(e) && typeof e[field] === "string" && e[field] !== "" ? [e[field] as string] : []));
    const [net, sto, cpu, machines, status] = await Promise.all([
      get(`${r.base}/network`, { type: "any_bridge" }),
      get(`${r.base}/storage`, { enabled: 1 }),
      get(`${r.base}/capabilities/qemu/cpu`),
      get(`${r.base}/capabilities/qemu/machines`),
      get("/cluster/status"),
    ]);
    const storages: NodeCaps["storages"] = [];
    for (const e of sto) {
      if (!isObject(e) || !isStorageName(e.storage)) continue;
      const s: NodeCaps["storages"][number] = {
        storage: e.storage,
        content: typeof e.content === "string" ? e.content.split(",").filter((c) => c !== "") : [],
      };
      if (typeof e.avail === "number" && Number.isFinite(e.avail)) s.avail = e.avail;
      storages.push(s);
    }
    const volids = async (kind: "iso" | "vztmpl"): Promise<string[]> => {
      const lists = await Promise.all(
        storages
          .filter((s) => s.content.includes(kind))
          .map(async (s) =>
            strings(
              await get(`${r.base}/storage/${encodeURIComponent(s.storage)}/content`, { content: kind }),
              "volid",
            ),
          ),
      );
      return lists.flat();
    };
    const [isos, templates] = await Promise.all([volids("iso"), volids("vztmpl")]);
    return {
      bridges: strings(net, "iface"),
      storages,
      isos,
      templates,
      cpuModels: strings(cpu, "name"),
      machines: strings(machines, "id"),
      clusterNodes: strings(
        status.filter((e) => isObject(e) && e.type === "node"),
        "name",
      ),
    };
  });

  on(IPC.backupStorages, async (hostId: string, node: string): Promise<BackupStorage[]> => {
    const r = nodeRef(hostId, node);
    const raw = await (await transport(r.hostId)).request<unknown>("GET", `${r.base}/storage`, {
      content: "backup",
      enabled: 1,
    });
    if (!Array.isArray(raw)) return [];
    const out: BackupStorage[] = [];
    for (const e of raw) {
      if (!isObject(e) || !isStorageName(e.storage)) continue;
      const b: BackupStorage = { storage: e.storage };
      if (typeof e.avail === "number" && Number.isFinite(e.avail)) b.avail = e.avail;
      if (typeof e.total === "number" && Number.isFinite(e.total)) b.total = e.total;
      out.push(b);
    }
    return out;
  });

  on(IPC.backupList, async (hostId: string, node: string, storage: string): Promise<BackupEntry[]> => {
    const r = nodeRef(hostId, node);
    const st = storageName(storage);
    return parseBackups(
      await (await transport(r.hostId)).request<unknown>("GET", `${r.base}/storage/${encodeURIComponent(st)}/content`, {
        content: "backup",
      }),
      st,
    );
  });

  on(IPC.backupNow, async (hostId: string, node: string, vmid: number, opts: BackupNowOptions): Promise<string> => {
    const r = nodeRef(hostId, node);
    if (!isVmid(vmid)) throw new Error("vmid invalide");
    if (!isObject(opts)) throw new Error("options invalides");
    const storage = storageName(opts.storage);
    if (!isBackupMode(opts.mode)) throw new Error("mode invalide");
    if (!isBackupCompress(opts.compress)) throw new Error("compression invalide");
    if (opts.notes !== undefined && !isNoteText(opts.notes)) throw new Error("notes invalides");
    const params: Record<string, string | number> = { vmid, storage, mode: opts.mode, compress: opts.compress };
    if (opts.notes) {
      // PVE wants a single line with backslash and newline escaped, 1024 characters at most.
      const tpl = notesTemplate(opts.notes);
      if (tpl === null) throw new Error("notes trop longues");
      params["notes-template"] = tpl;
    }
    return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/vzdump`, params));
  });

  on(IPC.backupDelete, async (hostId: string, node: string, volid: string): Promise<string | null> => {
    const r = nodeRef(hostId, node);
    const v = volidOf(volid);
    const storage = storageName(v.slice(0, v.indexOf(":")));
    const res = await (await transport(r.hostId)).request<unknown>(
      "DELETE",
      `${r.base}/storage/${encodeURIComponent(storage)}/content/${encodeURIComponent(v)}`,
    );
    return res === null || res === undefined ? null : expectUpid(res);
  });

  on(IPC.backupRestore, async (hostId: string, node: string, volid: string, opts: RestoreOptions): Promise<string> => {
    const r = nodeRef(hostId, node);
    const v = volidOf(volid);
    if (!isObject(opts)) throw new Error("options invalides");
    if (!isVmid(opts.vmid)) throw new Error("vmid invalide");
    if (opts.storage !== undefined && !isStorageName(opts.storage)) throw new Error("stockage invalide");
    if (typeof opts.force !== "boolean" || typeof opts.start !== "boolean") throw new Error("options invalides");
    const lxc = v.includes(":backup/vzdump-lxc-");
    const params: Record<string, string | number> = lxc
      ? { vmid: opts.vmid, ostemplate: v, restore: 1 }
      : { vmid: opts.vmid, archive: v };
    if (opts.storage !== undefined) params.storage = opts.storage;
    if (opts.force) params.force = 1;
    if (opts.start) params.start = 1;
    return expectUpid(
      await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/${lxc ? "lxc" : "qemu"}`, params),
    );
  });

  on(IPC.nextVmid, async (hostId: string): Promise<number> => {
    knownHost(hostId);
    const raw = await (await transport(hostId)).request<unknown>("GET", "/cluster/nextid");
    const n = typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : raw;
    if (!isVmid(n)) throw new Error("reponse inattendue de Proxmox");
    return n;
  });

  const inRange = (n: unknown, min: number, max: number): n is number =>
    Number.isInteger(n) && (n as number) >= min && (n as number) <= max;
  const diskSpec = (d: unknown): { storage: string; gib: number } => {
    if (!isObject(d)) throw new Error("disque invalide");
    if (!isStorageName(d.storage)) throw new Error("stockage invalide");
    if (!inRange(d.gib, 1, 65536)) throw new Error("taille de disque invalide");
    return { storage: d.storage, gib: d.gib };
  };
  const optVlan = (v: unknown): number | undefined => {
    if (v === undefined) return undefined;
    if (!inRange(v, 1, 4094)) throw new Error("vlan invalide");
    return v;
  };
  const flag = (v: unknown, what: string): boolean => {
    if (typeof v !== "boolean") throw new Error(`option ${what} invalide`);
    return v;
  };

  on(IPC.vmCreate, async (hostId: string, node: string, d: VmDraft): Promise<string> => {
    const r = nodeRef(hostId, node);
    if (!isObject(d)) throw new Error("brouillon invalide");
    if (!isNewVmid(d.vmid)) throw new Error("vmid invalide");
    if (!isGuestName(d.name)) throw new Error("nom invalide");
    if (!isOstype(d.ostype)) throw new Error("type de systeme invalide");
    if (d.iso !== undefined && !isIsoVolid(d.iso)) throw new Error("image iso invalide");
    const disk = diskSpec(d.disk);
    if (!inRange(d.cores, 1, 128)) throw new Error("nombre de coeurs invalide");
    if (!inRange(d.sockets, 1, 4)) throw new Error("nombre de sockets invalide");
    if (!isCpuModel(d.cpu)) throw new Error("modele de cpu invalide");
    if (!inRange(d.memory, 16, 4194304)) throw new Error("memoire invalide");
    if (d.balloon !== undefined && !inRange(d.balloon, 0, 4194304)) throw new Error("ballooning invalide");
    if (!isBridgeName(d.bridge)) throw new Error("pont invalide");
    const vlan = optVlan(d.vlan);
    if (d.machine !== undefined && !isMachine(d.machine)) throw new Error("machine invalide");
    if (d.bios !== undefined && !isBios(d.bios)) throw new Error("bios invalide");
    if (!isScsihw(d.scsihw)) throw new Error("controleur scsi invalide");
    const agent = flag(d.agent, "agent");
    const start = flag(d.start, "demarrage");
    const params: Record<string, string | number> = {
      vmid: d.vmid,
      name: d.name,
      ostype: d.ostype,
      cores: d.cores,
      sockets: d.sockets,
      cpu: d.cpu,
      memory: d.memory,
      scsihw: d.scsihw,
      scsi0:
        d.scsihw === "virtio-scsi-single"
          ? `${disk.storage}:${disk.gib},discard=on,ssd=1,iothread=1`
          : `${disk.storage}:${disk.gib}`,
      net0: `virtio,bridge=${d.bridge}${vlan === undefined ? "" : `,tag=${vlan}`}`,
      boot: d.iso ? "order=scsi0;ide2;net0" : "order=scsi0;net0",
    };
    if (d.iso) params.ide2 = `${d.iso},media=cdrom`;
    if (agent) params.agent = 1;
    if (d.balloon !== undefined) params.balloon = d.balloon;
    if (d.machine !== undefined) params.machine = d.machine;
    if (d.bios !== undefined) params.bios = d.bios;
    if (start) params.start = 1;
    return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/qemu`, params));
  });

  on(IPC.ctCreate, async (hostId: string, node: string, d: CtDraft): Promise<string> => {
    const r = nodeRef(hostId, node);
    // Messages below never quote a field value: the password must not leak through an error.
    if (!isObject(d)) throw new Error("brouillon invalide");
    if (!isNewVmid(d.vmid)) throw new Error("vmid invalide");
    if (!isGuestName(d.hostname)) throw new Error("nom d hote invalide");
    if (!isTemplateVolid(d.template)) throw new Error("modele de conteneur invalide");
    const rootfs = diskSpec(d.rootfs);
    if (!inRange(d.cores, 1, 8192)) throw new Error("nombre de coeurs invalide");
    if (!inRange(d.memory, 16, 4194304)) throw new Error("memoire invalide");
    if (!inRange(d.swap, 0, 4194304)) throw new Error("swap invalide");
    if (!isBridgeName(d.bridge)) throw new Error("pont invalide");
    const vlan = optVlan(d.vlan);
    if (d.ip !== "dhcp" && !isIpCidr(d.ip)) throw new Error("adresse ip invalide");
    if (d.gw !== undefined && (d.ip === "dhcp" || !isIpv4(d.gw))) throw new Error("passerelle invalide");
    const unprivileged = flag(d.unprivileged, "unprivileged");
    const nesting = flag(d.nesting, "nesting");
    const start = flag(d.start, "demarrage");
    if (d.password !== undefined && d.password !== "" && !isCtPassword(d.password)) {
      throw new Error("mot de passe invalide");
    }
    if (d.sshKeys !== undefined && d.sshKeys !== "" && !isSshPublicKeys(d.sshKeys)) {
      throw new Error("cles ssh invalides");
    }
    const params: Record<string, string | number> = {
      vmid: d.vmid,
      hostname: d.hostname,
      ostemplate: d.template,
      rootfs: `${rootfs.storage}:${rootfs.gib}`,
      cores: d.cores,
      memory: d.memory,
      swap: d.swap,
      net0: `name=eth0,bridge=${d.bridge},ip=${d.ip}${d.gw ? `,gw=${d.gw}` : ""}${vlan === undefined ? "" : `,tag=${vlan}`}`,
      unprivileged: unprivileged ? 1 : 0,
    };
    if (nesting) params.features = "nesting=1";
    if (d.password) params.password = d.password;
    if (d.sshKeys) params["ssh-public-keys"] = d.sshKeys;
    if (start) params.start = 1;
    // PveError messages come from the PVE answer or the socket, never from the request parameters.
    return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/lxc`, params));
  });

  on(
    IPC.guestClone,
    async (hostId: string, node: string, type: string, vmid: number, d: CloneDraft): Promise<string> => {
      const r = guestRef(hostId, node, type, vmid);
      if (!isObject(d)) throw new Error("brouillon invalide");
      if (!isNewVmid(d.newid)) throw new Error("vmid invalide");
      if (!isGuestName(d.name)) throw new Error("nom invalide");
      const full = flag(d.full, "full");
      if (d.storage !== undefined && !isStorageName(d.storage)) throw new Error("stockage invalide");
      if (d.target !== undefined && !isNodeName(d.target)) throw new Error("noeud cible invalide");
      const params: Record<string, string | number> = {
        newid: d.newid,
        [r.type === "lxc" ? "hostname" : "name"]: d.name,
        full: full ? 1 : 0,
      };
      if (full && d.storage !== undefined) params.storage = d.storage;
      if (d.target !== undefined) params.target = d.target;
      return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/clone`, params));
    },
  );

  on(IPC.guestTemplate, async (hostId: string, node: string, type: string, vmid: number): Promise<string | null> => {
    const r = guestRef(hostId, node, type, vmid);
    return optionalUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/template`));
  });

  on(IPC.guestDestroy, async (hostId: string, node: string, type: string, vmid: number): Promise<string> => {
    const r = guestRef(hostId, node, type, vmid);
    return expectUpid(
      await (await transport(r.hostId)).request<unknown>("DELETE", r.base, {
        purge: 1,
        "destroy-unreferenced-disks": 1,
      }),
    );
  });

  on(
    IPC.guestMigrate,
    async (
      hostId: string,
      node: string,
      type: string,
      vmid: number,
      target: string,
      online: boolean,
    ): Promise<string> => {
      const r = guestRef(hostId, node, type, vmid);
      if (!isNodeName(target) || target === node) throw new Error("noeud cible invalide");
      const live = flag(online, "online");
      const params: Record<string, string | number> = { target };
      if (live) params[r.type === "lxc" ? "restart" : "online"] = 1;
      return expectUpid(await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/migrate`, params));
    },
  );

  on(IPC.jobsList, async (hostId: string): Promise<BackupJob[]> => {
    knownHost(hostId);
    return parseJobs(await (await transport(hostId)).request<unknown>("GET", "/cluster/backup"));
  });

  on(IPC.jobSave, async (hostId: string, d: BackupJobDraft): Promise<void> => {
    knownHost(hostId);
    if (!isObject(d)) throw new Error("job invalide");
    const id = d.id === undefined ? undefined : jobId(d.id);
    if (typeof d.enabled !== "boolean" || typeof d.all !== "boolean") throw new Error("job invalide");
    if (!isSchedule(d.schedule)) throw new Error("planification invalide");
    const storage = storageName(d.storage);
    if (!isBackupMode(d.mode)) throw new Error("mode invalide");
    if (!isBackupCompress(d.compress)) throw new Error("compression invalide");
    if (!Array.isArray(d.vmids) || !d.vmids.every(isVmid)) throw new Error("vmid invalide");
    if (!d.all && d.vmids.length === 0) throw new Error("aucun invite selectionne");
    if (d.comment !== undefined && !isJobComment(d.comment)) throw new Error("commentaire invalide");
    const retention = parseRetention(d.retention);
    if (!retention) throw new Error("retention invalide");
    const params = jobParams({
      enabled: d.enabled,
      schedule: d.schedule,
      storage,
      all: d.all,
      vmids: d.vmids,
      mode: d.mode,
      compress: d.compress,
      retention,
      ...(d.comment ? { comment: d.comment } : {}),
    });
    const t = await transport(hostId);
    if (id === undefined) await t.request<unknown>("POST", "/cluster/backup", params);
    else {
      // PUT keeps what it is not told about: name the optional keys to clear.
      const cleared = ["prune-backups", "comment", "vmid", "all"].filter((k) => !(k in params));
      if (cleared.length > 0) params.delete = cleared.join(",");
      await t.request<unknown>("PUT", `/cluster/backup/${encodeURIComponent(id)}`, params);
    }
  });

  on(IPC.jobDelete, async (hostId: string, id: string): Promise<void> => {
    knownHost(hostId);
    const j = jobId(id);
    await (await transport(hostId)).request<unknown>("DELETE", `/cluster/backup/${encodeURIComponent(j)}`);
  });

  on(IPC.taskStatus, async (hostId: string, node: string, upid: string): Promise<TaskStatus> => {
    knownHost(hostId);
    if (!isNodeName(node)) throw new Error("noeud invalide");
    if (!isUpid(upid)) throw new Error("UPID invalide");
    const r = await (await transport(hostId)).request<Record<string, unknown> | null>(
      "GET",
      `/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`,
    );
    const status = r?.status === "running" ? "running" : "stopped";
    return { status, ...(typeof r?.exitstatus === "string" ? { exitstatus: r.exitstatus } : {}) };
  });

  on(IPC.taskLog, async (hostId: string, node: string, upid: string, start: number): Promise<TaskLogLine[]> => {
    knownHost(hostId);
    if (!isNodeName(node)) throw new Error("noeud invalide");
    if (!isUpid(upid)) throw new Error("UPID invalide");
    if (!Number.isInteger(start) || start < 0) throw new Error("position invalide");
    const raw = await (await transport(hostId)).request<unknown>(
      "GET",
      `/nodes/${node}/tasks/${encodeURIComponent(upid)}/log`,
      {
        start,
        limit: LOG_LIMIT,
      },
    );
    if (!Array.isArray(raw)) return [];
    const out: TaskLogLine[] = [];
    for (const l of raw) {
      const e = l as { n?: unknown; t?: unknown } | null;
      if (e && typeof e.n === "number" && typeof e.t === "string") out.push({ n: e.n, t: e.t });
    }
    // PVE answers an empty log file with a single placeholder line.
    if (out.length === 1 && out[0]!.n === 1 && out[0]!.t === "no content") return [];
    return out;
  });

  onFrom(
    IPC.consoleTermStart,
    async (
      owner: ConsoleOwner | undefined,
      id: string,
      hostId: string,
      node: string,
      cols: number,
      rows: number,
    ): Promise<void> => {
      sessionId(id);
      knownHost(hostId);
      if (!isNodeName(node)) throw new Error("noeud invalide");
      checkSize(cols, rows);
      await consoles.startTerm(id, hostId, node, cols, rows, owner);
    },
  );

  onFrom(
    IPC.consoleVncStart,
    async (
      owner: ConsoleOwner | undefined,
      id: string,
      hostId: string,
      node: string,
      kind: string,
      vmid: number,
    ): Promise<VncStart> => {
      sessionId(id);
      knownHost(hostId);
      if (!isNodeName(node)) throw new Error("noeud invalide");
      if (kind !== "qemu" && kind !== "lxc") throw new Error("type invalide");
      if (!isVmid(vmid)) throw new Error("vmid invalide");
      return consoles.startVnc(id, hostId, node, kind, vmid, owner);
    },
  );

  registerStorageHandlers(on, {
    knownHost,
    nodeRef,
    expectUpid,
    transport,
    emit: deps.emit ?? (() => undefined),
    hostAddress: (id) => deps.transports.active(id)?.address ?? registry.get(id)?.address,
  });

  on(IPC.consoleInput, (id: string, data: string): void => {
    sessionId(id);
    if (typeof data !== "string" || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
      throw new Error("entree invalide");
    }
    consoles.input(id, data);
  });

  on(IPC.consoleResize, (id: string, cols: number, rows: number): void => {
    sessionId(id);
    checkSize(cols, rows);
    consoles.resize(id, cols, rows);
  });

  onFrom(IPC.consoleSend, (owner: ConsoleOwner | undefined, id: string, data: Uint8Array): void => {
    sessionId(id);
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_FRAME_BYTES) throw new Error("trame invalide");
    consoles.send(id, data, owner);
  });

  onFrom(IPC.consoleStop, (owner: ConsoleOwner | undefined, id: string): void => {
    sessionId(id);
    consoles.stop(id, owner);
  });

  on(IPC.consoleDetach, async (hostId: unknown, node: unknown, kind: unknown, vmid: unknown, name: unknown) => {
    const host = registry.get(knownHost(hostId));
    if (!isNodeName(node)) throw new Error("noeud invalide");
    if (kind !== "qemu" && kind !== "lxc") throw new Error("type invalide");
    if (!isVmid(vmid)) throw new Error("vmid invalide");
    if (typeof name !== "string" || name === "" || name.length > MAX_GUEST_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error("nom invalide");
    }
    if (!host || !deps.consoleDetach) throw new Error("fenetre console indisponible");
    // The detached window opens its own session: the panel ones end first, so two connections never overlap.
    consoles.stopGuest(host.id, node, kind, vmid, CONSOLE_DETACHED);
    await deps.consoleDetach(host, { node, kind, vmid, name });
  });

  registerAdminHandlers(on, { registry, transport });
}
