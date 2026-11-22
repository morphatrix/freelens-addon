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
import { probeHost } from "./ssh/pool";
import type http from "node:http";

import type {
  ConnectionTest,
  ContainerAction,
  ContainerDetail,
  ExecOptions,
  HostConfig,
  HostDraft,
  HostId,
} from "../common/types";
import type { SessionManager } from "./docker/sessions";
import type { HostWatcher } from "./docker/watcher";
import type { HostRegistry } from "./hosts/registry";
import type { HostSecrets } from "./hosts/secrets";
import type { SshPool } from "./ssh/pool";

export interface MainDeps {
  registry: HostRegistry;
  secrets: HostSecrets;
  pool: SshPool;
  watcher: HostWatcher;
  sessions: SessionManager;
  /** Private keys generated or imported but not yet saved with a host, by key id. Main only. */
  pendingKeys: Map<string, string>;
}

export interface IpcHandlerRegistrar {
  handle(ch: string, fn: (e: unknown, ...a: any[]) => unknown): void;
}

const KEY_COMMENT = "freelens-docker";
const ACTIONS = new Set<ContainerAction>(["start", "stop", "restart"]);

/**
 * dockerode clients over the SSH pool, one per host, rebuilt when the host's
 * config object changes (every save replaces it).
 */
export function dockerClients(registry: HostRegistry, secrets: HostSecrets, pool: SshPool) {
  const cache = new Map<HostId, { host: HostConfig; docker: Promise<Docker> }>();
  const forHost = (host: HostConfig): Promise<Docker> => {
    const cached = cache.get(host.id);
    if (cached?.host === host) return cached.docker;
    const docker = secrets.getPrivateKey(host.id).then((key) => {
      // docker-modem passes `agent` to http.request; @types/dockerode does not declare it.
      const opts: Docker.DockerOptions & { agent: http.Agent } = {
        protocol: "http",
        host: "docker",
        port: 80,
        agent: pool.agentFor(host, key),
      };
      return new Docker(opts);
    });
    // A failed key lookup is not cached, so the next call retries.
    docker.catch(() => {
      if (cache.get(host.id)?.docker === docker) cache.delete(host.id);
    });
    cache.set(host.id, { host, docker });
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

function pendingKey(deps: MainDeps, keyId: string): string {
  const pem = deps.pendingKeys.get(keyId);
  if (pem === undefined) throw new Error(`unknown key id: ${keyId}`);
  return pem;
}

function validate(draft: HostDraft): void {
  const errors = validateDraft(draft);
  if (errors.length > 0) throw new Error(errors.join("; "));
}

export function registerHandlers(ipc: IpcHandlerRegistrar, deps: MainDeps): void {
  const { registry, secrets, pool, watcher, sessions, pendingKeys } = deps;
  const docker = dockerClients(registry, secrets, pool);
  const on = (ch: string, fn: (...a: any[]) => unknown) => ipc.handle(ch, (_e, ...a) => fn(...a));
  const refresh = () => {
    watcher.refresh().catch(() => undefined);
  };

  on(IPC.hostsList, (): HostConfig[] => registry.list());

  on(IPC.keyGenerate, () => {
    const { privateKey, publicKey } = generateKeyPair(KEY_COMMENT);
    const keyId = randomUUID();
    pendingKeys.set(keyId, privateKey);
    return { keyId, publicKey };
  });

  on(IPC.keyImport, (pem: string) => {
    const { publicKey } = parsePrivateKey(pem);
    const keyId = randomUUID();
    pendingKeys.set(keyId, pem);
    return { keyId, publicKey };
  });

  on(IPC.hostsTest, async (draft: HostDraft, keyId?: string): Promise<ConnectionTest> => {
    validate(draft);
    let key: string;
    if (keyId !== undefined) key = pendingKey(deps, keyId);
    else if (draft.id && registry.get(draft.id)) key = await secrets.getPrivateKey(draft.id);
    else throw new Error("a private key is required");
    const probe = await probeHost(draft.address, draft.port, draft.username, key);
    // An empty fingerprint means the connection failed before key exchange.
    const fingerprint = probe.fingerprint || undefined;
    return {
      ok: probe.error === undefined && probe.dockerVersion !== undefined,
      ...(fingerprint ? { fingerprint } : {}),
      knownHostsMatch: fingerprint ? await knownHostsMatch(draft.address, draft.port, fingerprint) : false,
      ...(probe.dockerVersion !== undefined ? { dockerVersion: probe.dockerVersion } : {}),
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    };
  });

  on(IPC.hostsSave, async (draft: HostDraft, fingerprint: string, keyId?: string): Promise<HostConfig> => {
    validate(draft);
    if (!fingerprint) throw new Error("host key fingerprint is required");
    const existing = draft.id ? registry.get(draft.id) : undefined;
    const pem = keyId !== undefined ? pendingKey(deps, keyId) : undefined;
    if (pem === undefined && !existing) throw new Error("a private key is required");
    const host = await registry.upsert(draft, fingerprint);
    if (pem !== undefined) {
      try {
        await secrets.setPrivateKey(host.id, pem);
      } catch (e) {
        if (!existing) await registry.remove(host.id);
        throw e;
      }
      pendingKeys.delete(keyId!);
    }
    pool.closeHost(host.id);
    refresh();
    return host;
  });

  on(IPC.hostsDelete, async (id: HostId) => {
    await registry.remove(id);
    await secrets.delete(id);
    pool.closeHost(id);
    refresh();
  });

  on(IPC.containersInspect, async (hostId: HostId, id: string): Promise<ContainerDetail> => {
    const client = await docker.forId(hostId);
    try {
      return toDetail(await client.getContainer(id).inspect());
    } catch (e) {
      throw notFound(e, id);
    }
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
