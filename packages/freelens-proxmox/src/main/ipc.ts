import { randomUUID } from "node:crypto";
import { jobParams, parseBackups, parseJobs } from "../common/backups";
import { parseConfig } from "../common/config";
import { checkConfigChange, isDiskKey } from "../common/config-keys";
import { parseSnapshots } from "../common/snapshots";
import { IPC } from "../common/types";
import {
  actionsFor,
  isBackupCompress,
  isBackupMode,
  isBackupVolid,
  isGuestAction,
  isJobComment,
  isJobId,
  isNodeName,
  isNoteText,
  isPort,
  isSchedule,
  isSnapshotName,
  isStorageName,
  isTokenId,
  isUpid,
  isVmid,
  MAX_FRAME_BYTES,
  MAX_INPUT_BYTES,
  notesTemplate,
  parseRetention,
} from "../common/validate";
import { SESSION_ID_RE } from "./consoles";
import { createHttpsTransport } from "./pve/client";
import { normalizeFingerprint, probeTls } from "./pve/tls";

import type {
  BackupEntry,
  BackupJob,
  BackupJobDraft,
  BackupNowOptions,
  BackupStorage,
  ConnectionTest,
  GuestAction,
  GuestConfig,
  HostConfig,
  HostDraft,
  HostState,
  NodeCaps,
  RestoreOptions,
  Snapshot,
  TaskLogLine,
  TaskStatus,
  VncStart,
} from "../common/types";
import type { ConsoleManager, ConsoleOwner } from "./consoles";
import type { HostRegistry } from "./hosts/registry";
import type { HostSecrets } from "./hosts/secrets";
import type { HttpsTransportOptions, PveTransport } from "./pve/client";
import type { HostWatcher } from "./watcher";

export interface IpcHandlerRegistrar {
  handle(ch: string, fn: (e: unknown, ...a: any[]) => unknown): void;
}

export interface IpcDeps {
  registry: HostRegistry;
  secrets: HostSecrets;
  watcher: Pick<HostWatcher, "states" | "select" | "refresh">;
  transports: Transports;
  consoles: Pick<ConsoleManager, "startTerm" | "startVnc" | "input" | "resize" | "send" | "stop" | "stopHost">;
  probeTls?: typeof probeTls;
  createTransport?: (opts: HttpsTransportOptions) => PveTransport;
  newId?: () => string;
}

const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const LOG_LIMIT = 500;
const isSize = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;

export type Transports = ReturnType<typeof createTransports>;

/** Transports built on demand from the registry and the secret store, one per host id. */
export function createTransports(
  registry: HostRegistry,
  secrets: HostSecrets,
  create: (opts: HttpsTransportOptions) => PveTransport = createHttpsTransport,
) {
  const cache = new Map<string, Promise<PveTransport>>();
  const get = (hostId: string): Promise<PveTransport> => {
    const cached = cache.get(hostId);
    if (cached) return cached;
    const host = registry.get(hostId);
    if (!host) return Promise.reject(new Error(`hote inconnu: ${hostId}`));
    const built = secrets.getTokenSecret(hostId).then((secret) =>
      create({
        address: host.address,
        port: host.port,
        tokenId: host.tokenId,
        secret,
        ...(host.tlsFingerprint ? { tlsFingerprint: host.tlsFingerprint } : {}),
      }),
    );
    // A failed build is not cached: the next call retries.
    built.catch(() => {
      if (cache.get(hostId) === built) cache.delete(hostId);
    });
    cache.set(hostId, built);
    return built;
  };
  return { get, invalidate: (hostId: string) => void cache.delete(hostId) };
}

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
    const host: HostConfig = { id: existing?.id ?? newId(), ...fields };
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
    if (existing && !sameEndpoint(existing, fields)) consoles.stopHost(host.id);
    refresh();
    return host;
  });

  on(IPC.hostsDelete, async (id: string): Promise<void> => {
    knownHost(id);
    await registry.delete(id);
    await secrets.delete(id).catch(() => undefined);
    invalidate(id);
    consoles.stopHost(id);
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

  on(IPC.consoleSend, (id: string, data: Uint8Array): void => {
    sessionId(id);
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_FRAME_BYTES) throw new Error("trame invalide");
    consoles.send(id, data);
  });

  on(IPC.consoleStop, (id: string): void => {
    sessionId(id);
    consoles.stop(id);
  });
}
