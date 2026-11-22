import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { IPC } from "../common/types";
import { toDetail } from "./docker/mapping";
import { validateDraft } from "./hosts/registry";
import { knownHostsFingerprint } from "./ssh/host-key";
import { generateKeyPair, parsePrivateKey } from "./ssh/keygen";
import { HostKeyMismatchError, probeHost, scanHostKey } from "./ssh/pool";
import type http from "node:http";

import type {
  ConnectionTest,
  ContainerAction,
  ContainerDetail,
  ExecOptions,
  HostConfig,
  HostDraft,
  HostId,
  HostState,
} from "../common/types";
import type { ImageDefaults } from "./docker/compose";
import type { SessionManager } from "./docker/sessions";
import type { HostWatcher } from "./docker/watcher";
import type { HostRegistry } from "./hosts/registry";
import type { HostSecrets, SecretKind } from "./hosts/secrets";
import type { SshAuth, SshPool } from "./ssh/pool";

export interface MainDeps {
  registry: HostRegistry;
  secrets: HostSecrets;
  pool: SshPool;
  watcher: HostWatcher;
  sessions: SessionManager;
  /** The one dockerode client factory, shared with the watcher and the sessions. */
  docker: DockerClients;
  /** Private keys generated or imported but not yet saved with a host, by key id. Main only. */
  pendingKeys: Map<string, string>;
  /** Main logger, info level. Never given key material; fingerprints are public. */
  log: (message: string) => void;
}

export interface IpcHandlerRegistrar {
  handle(ch: string, fn: (e: unknown, ...a: any[]) => unknown): void;
}

const KEY_COMMENT = "freelens-docker";
const ACTIONS = new Set<ContainerAction>(["start", "stop", "restart"]);
const PENDING_KEY_TTL_MS = 60 * 60 * 1000;
const MAX_PENDING_KEYS = 16;
/** Image configs kept for the Compose tab; an image id names immutable content. */
const MAX_CACHED_IMAGES = 64;

export type DockerClients = ReturnType<typeof dockerClients>;

/**
 * dockerode clients over the SSH pool, one per host. A client is built only for
 * the host config the registry currently holds (every save replaces the object)
 * and the pool's current generation for it, so nothing is served for a
 * superseded address, user, docker command, pinned key or credential.
 */
export function dockerClients(registry: HostRegistry, secrets: HostSecrets, pool: SshPool) {
  const cache = new Map<HostId, { host: HostConfig; generation: number; docker: Promise<Docker> }>();
  const current = (host: HostConfig, generation: number) =>
    registry.get(host.id) === host && pool.generation(host.id) === generation;
  const forHost = (host: HostConfig): Promise<Docker> => {
    const generation = pool.generation(host.id);
    if (!current(host, generation)) return Promise.reject(new Error(`host configuration changed: ${host.id}`));
    const cached = cache.get(host.id);
    if (cached?.host === host && cached.generation === generation) return cached.docker;
    const docker = secrets.authFor(host).then((auth) => {
      // The host may have been saved or deleted while the key was read.
      if (!current(host, generation)) throw new Error(`host configuration changed: ${host.id}`);
      // docker-modem passes `agent` to http.request; @types/dockerode does not declare it.
      const opts: Docker.DockerOptions & { agent: http.Agent } = {
        protocol: "http",
        host: "docker",
        port: 80,
        agent: pool.agentFor(host, auth),
      };
      return new Docker(opts);
    });
    // A failed key lookup is not cached, so the next call retries.
    docker.catch(() => {
      if (cache.get(host.id)?.docker === docker) cache.delete(host.id);
    });
    cache.set(host.id, { host, generation, docker });
    return docker;
  };
  const forId = (hostId: HostId): Promise<Docker> => {
    const host = registry.get(hostId);
    if (!host) return Promise.reject(new Error(`unknown host: ${hostId}`));
    return forHost(host);
  };
  return { forHost, forId };
}

function notFound(e: unknown, id: string): unknown {
  return (e as { statusCode?: number } | null)?.statusCode === 404 ? new Error(`container not found: ${id}`) : e;
}

async function knownHostsMatch(address: string, port: number, fingerprint: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(homedir(), ".ssh", "known_hosts"), "utf8");
  } catch {
    return false;
  }
  return knownHostsFingerprint(text, address, port) === fingerprint;
}

function validate(draft: HostDraft): void {
  const errors = validateDraft(draft);
  if (errors.length > 0) throw new Error(errors.join("; "));
}

export function registerHandlers(ipc: IpcHandlerRegistrar, deps: MainDeps): void {
  const { registry, secrets, pool, watcher, sessions, pendingKeys, docker, log } = deps;
  const on = (ch: string, fn: (...a: any[]) => unknown) => ipc.handle(ch, (_e, ...a) => fn(...a));
  const refresh = () => {
    watcher.refresh().catch(() => undefined);
  };

  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dropPending = (keyId: string) => {
    pendingKeys.delete(keyId);
    clearTimeout(pendingTimers.get(keyId));
    pendingTimers.delete(keyId);
  };
  /** (Re)starts the expiry timer of a pending key. */
  const armPending = (keyId: string) => {
    clearTimeout(pendingTimers.get(keyId));
    const timer = setTimeout(() => dropPending(keyId), PENDING_KEY_TTL_MS);
    timer.unref?.();
    pendingTimers.set(keyId, timer);
  };
  /** Keeps a not yet saved private key in main for 60 minutes since its last use, at most 16 of them. */
  const putPending = (pem: string): string => {
    while (pendingKeys.size >= MAX_PENDING_KEYS) dropPending(pendingKeys.keys().next().value!);
    const keyId = randomUUID();
    pendingKeys.set(keyId, pem);
    armPending(keyId);
    return keyId;
  };
  const pendingKey = (keyId: string): string => {
    const pem = pendingKeys.get(keyId);
    if (pem === undefined) throw new Error("Clé expirée : régénérez la clé et redéployez le compose de l'agent.");
    armPending(keyId);
    return pem;
  };

  const images = new Map<string, ImageDefaults>();
  /** The image's Config, to leave its defaults out of the compose service; undefined if unreadable. */
  const imageDefaults = async (client: Docker, imageId: string): Promise<ImageDefaults | undefined> => {
    const cached = images.get(imageId);
    if (cached) return cached;
    try {
      const config = (await client.getImage(imageId).inspect()).Config as ImageDefaults;
      if (images.size >= MAX_CACHED_IMAGES) images.delete(images.keys().next().value!);
      images.set(imageId, config);
      return config;
    } catch {
      // Not cached: the next inspect retries.
      return undefined;
    }
  };

  on(IPC.hostsList, (): HostConfig[] => registry.list());
  on(IPC.hostsStates, (): HostState[] => watcher.states());

  on(IPC.keyGenerate, () => {
    const { privateKey, publicKey } = generateKeyPair(KEY_COMMENT);
    return { keyId: putPending(privateKey), publicKey };
  });

  on(IPC.keyImport, (pem: string) => {
    const { publicKey } = parsePrivateKey(pem);
    return { keyId: putPending(pem), publicKey };
  });

  /**
   * The credential to connect a draft with: the one typed or chosen in the wizard, else the one the
   * saved host already has for the same auth method.
   */
  const draftAuth = async (draft: HostDraft, keyId?: string, password?: string): Promise<SshAuth> => {
    const existing = draft.id ? registry.get(draft.id) : undefined;
    const keeps = existing?.auth === draft.auth;
    if (draft.auth === "password") {
      if (typeof password === "string" && password !== "") return { password };
      if (existing && keeps) return { password: await secrets.getPassword(existing.id) };
      throw new Error("a password is required");
    }
    if (keyId !== undefined) return { privateKey: pendingKey(keyId) };
    if (existing && keeps) return { privateKey: await secrets.getPrivateKey(existing.id) };
    throw new Error("a private key is required");
  };

  /** The result of a connection test from its fingerprint (empty when key exchange failed) and probe. */
  const testResult = async (
    draft: HostDraft,
    fingerprint: string,
    extra: Pick<ConnectionTest, "dockerVersion" | "error" | "authPending">,
  ): Promise<ConnectionTest> => ({
    ok: extra.error === undefined && extra.dockerVersion !== undefined,
    ...(fingerprint ? { fingerprint } : {}),
    knownHostsMatch: fingerprint ? await knownHostsMatch(draft.address, draft.port, fingerprint) : false,
    ...(extra.authPending ? { authPending: true } : {}),
    ...(extra.dockerVersion !== undefined ? { dockerVersion: extra.dockerVersion } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  });

  /**
   * Key auth: one connection that accepts any host key, to show it; a key signature is useless to
   * another server. Password auth, two phases: the host key first, refused, so nothing is sent;
   * then the password, only if that key is the pinned one of the edited host or the one the user
   * confirmed (`confirmedFingerprint`), and only to that key.
   */
  on(
    IPC.hostsTest,
    async (
      draft: HostDraft,
      keyId?: string,
      password?: string,
      confirmedFingerprint?: string,
    ): Promise<ConnectionTest> => {
      validate(draft);
      const auth = await draftAuth(draft, keyId, password);
      const { address, port, username, dockerCommand } = draft;
      const target = { address, port, username, dockerCommand };
      if ("privateKey" in auth) {
        const probe = await probeHost(target, auth, {});
        return testResult(draft, probe.fingerprint, probe);
      }
      const scan = await scanHostKey(target);
      if (!scan.fingerprint) return testResult(draft, "", { error: scan.error ?? "no host key" });
      const pinned = draft.id ? registry.get(draft.id)?.hostKeyFingerprint : undefined;
      if (scan.fingerprint !== pinned && scan.fingerprint !== confirmedFingerprint) {
        const mismatch =
          pinned !== undefined ? { error: new HostKeyMismatchError(pinned, scan.fingerprint).message } : {};
        return testResult(draft, scan.fingerprint, { authPending: true, ...mismatch });
      }
      const probe = await probeHost(target, auth, { expectedFingerprint: scan.fingerprint });
      return testResult(draft, probe.fingerprint, probe);
    },
  );

  /** Saves and deletes of one host run one at a time: a rollback never restores a superseded secret. */
  const hostQueues = new Map<HostId, Promise<unknown>>();
  const serial = <T>(id: HostId | undefined, fn: () => Promise<T>): Promise<T> => {
    if (!id) return fn();
    const run = (hostQueues.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    hostQueues.set(id, tail);
    void tail.then(() => {
      if (hostQueues.get(id) === tail) hostQueues.delete(id);
    });
    return run;
  };

  const saveHost = async (
    draft: HostDraft,
    fingerprint: string,
    keyId?: string,
    password?: string,
  ): Promise<HostConfig> => {
    validate(draft);
    if (!fingerprint) throw new Error("host key fingerprint is required");
    const existing = draft.id ? registry.get(draft.id) : undefined;
    // The secret of the draft's auth method, when a new one is given; else the host keeps its own.
    const kind: SecretKind = draft.auth === "password" ? "password" : "privateKey";
    const missing = () => new Error(kind === "password" ? "a password is required" : "a private key is required");
    const value =
      kind === "password"
        ? typeof password === "string" && password !== ""
          ? password
          : undefined
        : keyId !== undefined
          ? pendingKey(keyId)
          : undefined;
    if (value === undefined && existing?.auth !== draft.auth) throw missing();
    let host: HostConfig;
    if (existing) {
      // Secret first: a failed write leaves the entry and its secret unchanged.
      const previous =
        value !== undefined ? await secrets.getSecret(existing.id, kind).catch(() => undefined) : undefined;
      if (value !== undefined) await secrets.setSecret(existing.id, kind, value);
      try {
        host = await registry.upsert(draft, fingerprint);
      } catch (e) {
        // A client may have reached the new secret meanwhile.
        pool.closeHost(existing.id);
        if (value !== undefined) {
          await (previous === undefined
            ? secrets.deleteSecret(existing.id, kind)
            : secrets.setSecret(existing.id, kind, previous)
          ).catch(() => undefined);
        }
        throw e;
      }
      // The secret of the method the host no longer uses is not kept.
      if (existing.auth !== host.auth) {
        await secrets.deleteSecret(host.id, kind === "password" ? "privateKey" : "password").catch(() => undefined);
      }
    } else {
      if (value === undefined) throw missing();
      host = await registry.upsert(draft, fingerprint);
      try {
        await secrets.setSecret(host.id, kind, value);
      } catch (e) {
        try {
          await registry.remove(host.id);
        } finally {
          pool.closeHost(host.id);
        }
        throw e;
      }
    }
    if (!existing) log(`host ${host.id}: host key fingerprint pinned: ${host.hostKeyFingerprint}`);
    else if (existing.hostKeyFingerprint !== host.hostKeyFingerprint) {
      log(
        `host ${host.id}: host key fingerprint changed from ${existing.hostKeyFingerprint} to ${host.hostKeyFingerprint}`,
      );
    }
    if (keyId !== undefined) dropPending(keyId);
    // Retires every connection and agent built for the previous config.
    pool.closeHost(host.id);
    refresh();
    return host;
  };

  on(IPC.hostsSave, (draft: HostDraft, fingerprint: string, keyId?: string, password?: string) =>
    serial(draft?.id, () => saveHost(draft, fingerprint, keyId, password)),
  );

  on(IPC.hostsDelete, (id: HostId) => serial(id, () => deleteHost(id)));

  async function deleteHost(id: HostId): Promise<void> {
    pool.closeHost(id);
    sessions.stopHost(id);
    try {
      await registry.remove(id);
      // Only once the host is gone from the file: a failed write keeps the host, so it keeps its key.
      await secrets.delete(id);
    } finally {
      // Again: a client built before the registry change may have reconnected meanwhile.
      pool.closeHost(id);
      refresh();
    }
  }

  on(IPC.containersInspect, async (hostId: HostId, id: string): Promise<ContainerDetail> => {
    const client = await docker.forId(hostId);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await client.getContainer(id).inspect();
    } catch (e) {
      throw notFound(e, id);
    }
    return toDetail(info, await imageDefaults(client, info.Image));
  });

  on(IPC.containersAction, async (hostId: HostId, id: string, action: ContainerAction) => {
    if (!ACTIONS.has(action)) throw new Error(`unknown action: ${action}`);
    const client = await docker.forId(hostId);
    try {
      const container = client.getContainer(id);
      if (action === "start") await container.start();
      else if (action === "stop") await container.stop();
      else await container.restart();
    } catch (e) {
      throw notFound(e, id);
    }
  });

  on(IPC.watchSelect, (hostId: HostId | null) => watcher.select(hostId));
  // Lists the host now; the containers and states arrive as events.
  on(IPC.watchRefresh, (hostId?: HostId) => watcher.refresh(hostId));

  on(
    IPC.logsStart,
    (sessionId: string, hostId: HostId, containerId: string, opts: { tail: number; timestamps: boolean }) =>
      sessions.startLogs(sessionId, hostId, containerId, opts),
  );
  on(IPC.logsStop, (sessionId: string) => sessions.stop(sessionId));
  on(IPC.execStart, (sessionId: string, hostId: HostId, containerId: string, opts: ExecOptions) =>
    sessions.startExec(sessionId, hostId, containerId, opts),
  );
  on(IPC.execInput, (sessionId: string, data: string) => sessions.input(sessionId, data));
  on(IPC.execResize, (sessionId: string, cols: number, rows: number) => sessions.resize(sessionId, cols, rows));
  on(IPC.execStop, (sessionId: string) => sessions.stop(sessionId));
}

/** Stops everything started for the extension, in dependency order. */
export function shutdown(deps: MainDeps): void {
  deps.sessions.stopAll();
  deps.watcher.stop();
  deps.pool.dispose();
  deps.pendingKeys.clear();
}
