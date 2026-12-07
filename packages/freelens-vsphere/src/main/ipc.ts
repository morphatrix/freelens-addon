import { randomUUID } from "node:crypto";
import { moRefType } from "../common/inventory";
import { DEFAULT_LIMIT } from "../common/search";
import {
  ACTION_PRIVILEGE,
  ALARM_PRIVILEGE,
  CONSOLE_DETACHED,
  CONSOLE_HOST_CHANGED,
  CONSOLE_PRIVILEGE,
  DS_PRIVILEGE,
  IPC,
  NET_PRIVILEGE,
  PERMISSION_PRIVILEGE,
  ROLE_PRIVILEGE,
  SNAPSHOT_PRIVILEGE,
  VM_PRIVILEGE,
} from "../common/types";
import {
  isAddress,
  isHostAction,
  isMoRef,
  isPort,
  isSessionId,
  isTaskRef,
  isUsername,
  isVmAction,
} from "../common/validate";
import { child, xmlEscape } from "../common/xml";
import { registerAdminHandlers } from "./ipc-admin";
import { registerNetworkHandlers } from "./ipc-network";
import { registerSnapshotHandlers } from "./ipc-snapshots";
import { registerStorageHandlers } from "./ipc-storage";
import { registerVmHandlers } from "./ipc-vm";
import { fetchEvents, fetchPrivileges, fetchTask } from "./vim/inventory";
import { VimSession } from "./vim/session";
import { createSoapTransport, negotiateApiVersion, VimFault } from "./vim/soap";
import { isFingerprint, normalizeFingerprint, probeTls } from "./vim/tls";
import { fetchVmcaRoots } from "./vim/vmca";

import type {
  ConnectionTest,
  HostAction,
  HostConfig,
  HostDraft,
  HostState,
  Privileges,
  TlsProbe,
  VmAction,
  VsEvent,
  VsTask,
} from "../common/types";
import type { XmlNode } from "../common/xml";
import type { ConsoleVm } from "./console-window";
import type { ConsoleManager, ConsoleOwner } from "./consoles";
import type { AuthStateStore } from "./hosts/auth-state";
import type { HostRegistry } from "./hosts/registry";
import type { HostSecrets } from "./hosts/secrets";
import type { StorageTransfers } from "./ipc-storage";
import type { SearchIndex } from "./search-index";
import type { VimCaller } from "./vim/inventory";
import type { LoginBlock } from "./vim/session";
import type { SoapTransport, SoapTransportOptions } from "./vim/soap";
import type { TlsOptions } from "./vim/tls";
import type { HostWatcher } from "./watcher";

export interface IpcHandlerRegistrar {
  handle(ch: string, fn: (e: unknown, ...a: any[]) => unknown): void;
}

type Registry = Pick<HostRegistry, "list" | "get" | "save" | "delete">;
type Secrets = Pick<HostSecrets, "getPassword" | "setPassword" | "delete">;
type Negotiate = (address: string, port: number, tls: TlsOptions) => Promise<string>;
type CreateTransport = (opts: SoapTransportOptions) => SoapTransport;
type AuthState = Pick<AuthStateStore, "get" | "set" | "clear">;

export interface IpcDeps {
  registry: Registry;
  secrets: Secrets;
  sessions: Sessions;
  watcher: Pick<HostWatcher, "states" | "select" | "refresh" | "unblock" | "invalidate">;
  index: Pick<SearchIndex, "query">;
  probeTls?: (address: string, port: number, opts: { extraCa?: string }) => Promise<TlsProbe>;
  negotiate?: Negotiate;
  createTransport?: CreateTransport;
  fetchVmcaRoots?: (address: string, port: number, leafFingerprint: string) => Promise<string[]>;
  newId?: () => string;
  now?: () => number;
  consoles: Pick<ConsoleManager, "start" | "send" | "stop" | "stopHost" | "stopVm">;
  /** Datastore transfers (Electron dialogs and the manager); absent, upload and download are not registered. */
  transfers?: Pick<StorageTransfers, "manager" | "dialogs">;
  /** Cancels the datastore transfers of the host (deleted, replaced, or its consoles ended). */
  cancelTransfers?: (hostId: string) => void;
  /** Closes the vCenter console windows of the host. */
  closeConsoleWindows?: (hostId: string) => void;
  /** Closes the detached console windows of the host. */
  closeDetachedConsoles?: (hostId: string) => void;
  /** Opens the detached console window (Electron) of a VM; absent, the detachment is refused. */
  consoleDetach?: (host: HostConfig, vm: ConsoleVm) => Promise<void>;
  /** Opens the vCenter web console window (Electron); absent, the fallback is refused. */
  consoleWindow?: (
    host: HostConfig,
    session: Pick<VimCaller, "call" | "serviceContent">,
    vm: ConsoleVm,
  ) => Promise<void>;
}

/** Why the consoles of a host end when its session gets blocked. */
export const CONSOLE_BLOCKED = "connexion bloquee";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEM_CERT = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/g;
const MAX_SEARCH_LIMIT = 200;
const searchLimit = (v: unknown): number =>
  typeof v === "number" && Number.isInteger(v) ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, v)) : DEFAULT_LIMIT;
const MAX_NAME = 100;
const MAX_EXTRA_CA = 64 * 1024;
const MAX_PASSWORD = 1024;
const MAX_PRIVILEGE_IDS = 1000;
const PRIVILEGE_TTL_MS = 5 * 60_000;
const PRIV_IDS = [
  ...new Set([
    ...Object.values(ACTION_PRIVILEGE),
    CONSOLE_PRIVILEGE,
    ...Object.values(SNAPSHOT_PRIVILEGE),
    ...Object.values(VM_PRIVILEGE),
    ...Object.values(DS_PRIVILEGE),
    NET_PRIVILEGE,
    ROLE_PRIVILEGE,
    PERMISSION_PRIVILEGE,
    ...Object.values(ALARM_PRIVILEGE),
  ]),
];
const MAX_VM_NAME = 255;

const VM_METHODS: Record<VmAction, { method: string; task: boolean }> = {
  powerOn: { method: "PowerOnVM_Task", task: true },
  powerOff: { method: "PowerOffVM_Task", task: true },
  suspend: { method: "SuspendVM_Task", task: true },
  reset: { method: "ResetVM_Task", task: true },
  shutdownGuest: { method: "ShutdownGuest", task: false },
  rebootGuest: { method: "RebootGuest", task: false },
};

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const tlsOf = (h: { tlsFingerprint?: string; extraCa?: string }): TlsOptions => ({
  ...(h.tlsFingerprint ? { tlsFingerprint: h.tlsFingerprint } : {}),
  ...(h.extraCa ? { extraCa: h.extraCa } : {}),
});

/** The stored password stays bound to the vCenter and the account it was given for. */
const sameEndpoint = (a: Omit<HostConfig, "id">, b: Omit<HostConfig, "id">): boolean =>
  a.address === b.address && a.port === b.port && a.username === b.username;

const sameTrust = (a: Omit<HostConfig, "id">, b: Omit<HostConfig, "id">): boolean =>
  a.tlsFingerprint === b.tlsFingerprint && a.extraCa === b.extraCa;

/** Masks the password (raw and XML-escaped) in a message. */
function scrubber(secret: string | undefined): (m: string) => string {
  if (!secret) return (m) => m;
  const variants = [secret];
  try {
    variants.push(xmlEscape(secret));
  } catch {
    // not escapable: never sent
  }
  return (m) => variants.reduce((acc, v) => acc.split(v).join("***"), m);
}

function checkExtraCa(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new Error("autorite invalide");
  if (Buffer.byteLength(v, "utf8") > MAX_EXTRA_CA) throw new Error("autorite trop longue, 64 Kio maximum");
  if (v.includes("PRIVATE KEY")) throw new Error("cle privee refusee dans l autorite");
  const pem = v.trim();
  const certs = pem.match(PEM_CERT);
  if (!certs || pem.replace(PEM_CERT, "").trim() !== "") {
    throw new Error("autorite invalide, certificats PEM uniquement");
  }
  return pem;
}

function checkAddressPort(draft: unknown): { address: string; port: number } {
  if (typeof draft !== "object" || draft === null) throw new Error("brouillon invalide");
  const d = draft as Record<string, unknown>;
  const address = typeof d.address === "string" ? d.address.trim() : "";
  if (!isAddress(address)) throw new Error("adresse invalide");
  if (!isPort(d.port)) throw new Error("port invalide");
  return { address, port: d.port };
}

/** Validates a draft and returns its normalised, password-free host fields. */
function checkDraft(draft: unknown): Omit<HostConfig, "id"> {
  const { address, port } = checkAddressPort(draft);
  const d = draft as Record<string, unknown>;
  const name = typeof d.name === "string" ? d.name.trim() : "";
  if (!name) throw new Error("nom requis");
  if (name.length > MAX_NAME) throw new Error("nom trop long, 100 caracteres maximum");
  if (!isUsername(d.username)) throw new Error("utilisateur invalide, attendu nom@domaine ou DOMAINE\\nom");
  let tlsFingerprint: string | undefined;
  if (d.tlsFingerprint !== undefined && d.tlsFingerprint !== null && d.tlsFingerprint !== "") {
    tlsFingerprint = typeof d.tlsFingerprint === "string" ? normalizeFingerprint(d.tlsFingerprint) : "";
    if (!isFingerprint(tlsFingerprint)) throw new Error("empreinte TLS invalide");
  }
  const extraCa = checkExtraCa(d.extraCa);
  return {
    name,
    address,
    port,
    username: d.username,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
    ...(extraCa ? { extraCa } : {}),
  };
}

/** The draft's password, or undefined when none was given. Never echoed in an error. */
function checkPassword(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > MAX_PASSWORD)
    throw new Error("mot de passe invalide, 1024 caracteres maximum");
  try {
    xmlEscape(v);
  } catch {
    throw new Error("mot de passe invalide, caractere interdit");
  }
  return v;
}

export interface Sessions {
  /** The host's session, built once (version negotiated, TLS options of the host) and kept across calls. */
  get(hostId: string): Promise<VimSession>;
  /** The cached session, if one is built or being built; never builds one. */
  peek(hostId: string): Promise<VimSession> | undefined;
  /**
   * Forgets the session at once (its credentials are refused from then on), then logs it out (best effort).
   * With credentialsReplaced (new password, new target, host deleted), a login of that session still in flight
   * that fails is not persisted as a block of the host.
   */
  drop(hostId: string, credentialsReplaced?: boolean): Promise<void>;
  /** Forgets the persisted login block of the host: its next session may log in. */
  clearAuth(hostId: string): Promise<void>;
  /**
   * Holds the host while its configuration and password are rewritten: get waits until the returned release is
   * called, and no session of the host gets its credentials meanwhile.
   */
  hold(hostId: string): () => void;
  /** Drops every session. */
  dropAll(): Promise<void>;
}

/** One VimSession per host, created lazily from the registry and the secret store. */
export function createSessions(
  registry: Pick<HostRegistry, "get">,
  secrets: Pick<HostSecrets, "getPassword">,
  opts: {
    negotiate?: Negotiate;
    createTransport?: CreateTransport;
    auth?: AuthState;
    /** Called when the current session of a host gets blocked (not a dropped one). Must not throw. */
    onBlocked?: (hostId: string) => void;
  } = {},
): Sessions {
  const negotiate = opts.negotiate ?? negotiateApiVersion;
  const create = opts.createTransport ?? createSoapTransport;
  const auth = opts.auth;
  const cache = new Map<string, Promise<VimSession>>();
  /** Sessions dropped: their credentials are refused, so a poll still holding one can never log in with it. */
  const dropped = new WeakSet<Promise<VimSession>>();
  /** Sessions whose credentials were replaced: a block they hit no longer says anything about the host. */
  const replaced = new WeakSet<Promise<VimSession>>();
  /** Hosts held by a save in progress, with the promise that the release resolves. */
  const gates = new Map<string, Promise<void>>();

  const get = (hostId: string): Promise<VimSession> => {
    const gate = gates.get(hostId);
    if (gate) return gate.then(() => get(hostId));
    const cached = cache.get(hostId);
    if (cached) return cached;
    const host = registry.get(hostId);
    if (!host) return Promise.reject(new Error("hote inconnu"));
    const tls = tlsOf(host);
    let built: Promise<VimSession> | undefined;
    const creds = async () => {
      if (!built || dropped.has(built)) throw new Error("session fermee");
      if (gates.has(hostId)) throw new Error("enregistrement en cours");
      let password: string;
      try {
        password = await secrets.getPassword(hostId);
      } catch {
        throw new Error("mot de passe absent");
      }
      return { username: host.username, password };
    };
    // Anti-lockout across restarts: a host blocked before (persisted) gets a session that is blocked from the
    // start, and every new block of this session is persisted.
    // The store logs a failed write. A dropped session (deactivation, trust-only save) persists only a refused
    // password: a timeout or a session refused while it was being closed says nothing reliable about the host.
    const onBlocked = (b: LoginBlock) => {
      if (built && !dropped.has(built)) {
        try {
          opts.onBlocked?.(hostId);
        } catch {
          // a listener must never turn a block into another error
        }
      }
      if (!auth || !built || replaced.has(built)) return;
      if (dropped.has(built) && !b.refused) return;
      auth.set(hostId, b).catch(() => undefined);
    };
    built = negotiate(host.address, host.port, tls).then((apiVersion) => {
      const blocked = auth?.get(hostId);
      return new VimSession(create({ address: host.address, port: host.port, apiVersion, ...tls }), creds, {
        onBlocked,
        ...(blocked ? { blocked } : {}),
      });
    });
    // A failed build (no login involved) is not cached: the next call retries.
    const self = built;
    self.catch(() => {
      if (cache.get(hostId) === self) cache.delete(hostId);
    });
    cache.set(hostId, self);
    return self;
  };

  const drop = async (hostId: string, credentialsReplaced = false): Promise<void> => {
    const p = cache.get(hostId);
    cache.delete(hostId);
    if (!p) return;
    dropped.add(p);
    if (credentialsReplaced) replaced.add(p);
    const s = await p.catch(() => undefined);
    await s?.logout().catch(() => undefined);
  };

  const hold = (hostId: string): (() => void) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.set(hostId, gate);
    return () => {
      if (gates.get(hostId) === gate) gates.delete(hostId);
      release();
    };
  };

  return {
    get,
    peek: (hostId) => cache.get(hostId),
    drop,
    hold,
    clearAuth: async (hostId) => {
      await auth?.clear(hostId);
    },
    dropAll: async () => {
      await Promise.all([...cache.keys()].map((id) => drop(id)));
    },
  };
}

export function registerHandlers(ipc: IpcHandlerRegistrar, deps: IpcDeps): void {
  const { registry, secrets, watcher, sessions, consoles } = deps;
  const probe = deps.probeTls ?? probeTls;
  const negotiate = deps.negotiate ?? negotiateApiVersion;
  const create = deps.createTransport ?? createSoapTransport;
  const vmca = deps.fetchVmcaRoots ?? fetchVmcaRoots;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? Date.now;

  /** host id -> object id -> privileges, with the time they were read. */
  const privCache = new Map<string, Map<string, { at: number; p: Record<string, boolean> }>>();
  /** Bumped by every clear, so that a read started before is not cached after. */
  const privGen = new Map<string, number>();
  const clearPrivileges = (hostId: string) => {
    privCache.delete(hostId);
    privGen.set(hostId, (privGen.get(hostId) ?? 0) + 1);
  };

  const refresh = () => {
    watcher.refresh().catch(() => undefined);
  };
  /** Only the message crosses to the renderer: no stack, no request, no header. */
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
  /** The host was deleted or its session replaced: its consoles and console windows end. */
  const endConsoles = (hostId: string) => {
    consoles.stopHost(hostId, CONSOLE_HOST_CHANGED);
    deps.cancelTransfers?.(hostId);
    deps.closeConsoleWindows?.(hostId);
    deps.closeDetachedConsoles?.(hostId);
  };
  const sessionId = (id: unknown): string => {
    if (!isSessionId(id)) throw new Error("session invalide");
    return id;
  };
  const vmRef = (id: unknown): string => {
    if (!isMoRef(id) || moRefType(id) !== "VirtualMachine") throw new Error("vm invalide");
    return id;
  };

  on(IPC.hostsList, (): HostConfig[] => registry.list());
  on(IPC.hostsStates, (): HostState[] => watcher.states());

  on(IPC.hostsSave, async (draft: HostDraft): Promise<HostConfig> => {
    const scrub = scrubber(typeof draft?.password === "string" ? draft.password : undefined);
    try {
      const fields = checkDraft(draft);
      const password = checkPassword(draft.password);
      let existing: HostConfig | undefined;
      if (draft.id !== undefined) {
        existing = typeof draft.id === "string" && UUID.test(draft.id) ? registry.get(draft.id) : undefined;
        if (!existing) throw new Error("hote inconnu");
      }
      if (!password && (!existing || !sameEndpoint(existing, fields))) throw new Error("mot de passe requis");
      const host: HostConfig = { id: existing?.id ?? newId(), ...fields };
      const previous = existing ? await secrets.getPassword(host.id).catch(() => undefined) : undefined;
      const passwordChanged = password !== undefined && password !== previous;
      // Only new credentials (password, target or account) lift a login block; a new TLS trust alone rebuilds the
      // session but keeps the block: the password already refused is not sent again.
      const credentialsChanged = existing !== undefined && (passwordChanged || !sameEndpoint(existing, fields));
      const replace = existing !== undefined && (credentialsChanged || !sameTrust(existing, fields));
      // Before any write: the old session is forgotten and refused its credentials, no new one is built until
      // both the password and the registry hold the new values, and a poll in flight on the old session is
      // dropped. Otherwise a Login could pair the old account or target with the new password. The Logout of the
      // old session is not awaited (best effort, a vCenter that hangs must not hold the save).
      const release = replace ? sessions.hold(host.id) : undefined;
      try {
        if (replace) {
          endConsoles(host.id);
          clearPrivileges(host.id);
          void sessions.drop(host.id, credentialsChanged).catch(() => undefined);
          watcher.invalidate(host.id);
        }
        if (passwordChanged) await secrets.setPassword(host.id, password);
        try {
          await registry.save(host);
        } catch (e) {
          // A failed save must not leave the new password behind: restore the old one, or remove it.
          if (passwordChanged) {
            if (previous !== undefined) await secrets.setPassword(host.id, previous).catch(() => undefined);
            else await secrets.delete(host.id).catch(() => undefined);
          }
          throw e;
        }
        if (credentialsChanged) await sessions.clearAuth(host.id).catch(() => undefined);
      } finally {
        release?.();
      }
      // Explicit save of new credentials by the user: a fresh, unblocked session is built on next use.
      if (credentialsChanged) watcher.unblock(host.id);
      refresh();
      return host;
    } catch (e) {
      throw new Error(scrub(messageOf(e)));
    }
  });

  on(IPC.hostsDelete, async (id: string): Promise<void> => {
    knownHost(id);
    // A poll in flight is dropped before anything is removed; the Logout is best effort and not awaited.
    watcher.invalidate(id);
    endConsoles(id);
    await registry.delete(id);
    clearPrivileges(id);
    void sessions.drop(id, true).catch(() => undefined);
    await secrets.delete(id).catch(() => undefined);
    await sessions.clearAuth(id).catch(() => undefined);
    refresh();
  });

  on(IPC.hostsTest, async (draft: HostDraft): Promise<ConnectionTest> => {
    const given = typeof draft?.password === "string" ? draft.password : undefined;
    const scrub = scrubber(given);
    let tls: TlsProbe | undefined;
    const fail = (error: string, extra: Partial<ConnectionTest> = {}): ConnectionTest => ({
      ok: false,
      ...(tls ? { tls } : {}),
      error: scrub(error),
      ...extra,
    });
    try {
      const fields = checkDraft(draft);
      let password = checkPassword(draft.password);
      const saved = draft.id !== undefined ? registry.get(knownHost(draft.id)) : undefined;
      try {
        tls = await probe(fields.address, fields.port, fields.extraCa ? { extraCa: fields.extraCa } : {});
      } catch (e) {
        return fail(messageOf(e));
      }
      if (fields.tlsFingerprint) {
        const seen = normalizeFingerprint(tls.fingerprint);
        if (seen !== fields.tlsFingerprint) return fail(`certificat change, empreinte ${seen}`);
      } else if (!tls.trusted) {
        // Neither pinned nor trusted (the probe includes extraCa): no login on an unverified server.
        return fail("certificat non reconnu");
      }
      const stored = saved ? await secrets.getPassword(saved.id).catch(() => undefined) : undefined;
      if (!password && saved && sameEndpoint(saved, fields)) password = stored;
      if (!password) return fail("mot de passe requis");
      const scrubAll = scrubber(password);
      const tlsOpts = tlsOf(fields);
      const apiVersion = await negotiate(fields.address, fields.port, tlsOpts);
      const username = fields.username;
      const pw = password;
      const session = new VimSession(
        create({ address: fields.address, port: fields.port, apiVersion, ...tlsOpts }),
        async () => ({ username, password: pw }),
      );
      try {
        await session.login();
        const sc = await session.serviceContent();
        const { version, build, apiVersion: api } = sc.about;
        if (saved && sameEndpoint(saved, fields) && stored !== undefined && pw === stored) {
          // Explicit test that the stored credentials work: the host's own session may log in again.
          await sessions.clearAuth(saved.id).catch(() => undefined);
          const cached = sessions.peek(saved.id);
          (await cached?.catch(() => undefined))?.resetAuth();
          clearPrivileges(saved.id);
          watcher.unblock(saved.id);
        }
        return {
          ok: true,
          tls,
          ...(version ? { version } : {}),
          ...(build ? { build } : {}),
          ...(api ? { apiVersion: api } : {}),
        };
      } catch (e) {
        const msg = scrubAll(messageOf(e));
        if (e instanceof VimFault && e.fault === "InvalidLogin") return fail(msg, { authRefused: true });
        return fail(msg);
      } finally {
        await session.logout();
      }
    } catch (e) {
      return fail(messageOf(e));
    }
  });

  on(IPC.hostsTrustVmca, async (draft: HostDraft, leafFingerprint: string): Promise<string> => {
    const { address, port } = checkAddressPort(draft);
    const fp = typeof leafFingerprint === "string" ? normalizeFingerprint(leafFingerprint) : "";
    if (!isFingerprint(fp)) throw new Error("empreinte TLS invalide");
    const roots = await vmca(address, port, fp);
    return roots.join("\n");
  });

  on(IPC.hostsUnblock, async (hostId: string): Promise<void> => {
    knownHost(hostId);
    await sessions.clearAuth(hostId);
    (await sessions.peek(hostId)?.catch(() => undefined))?.resetAuth();
    clearPrivileges(hostId);
    watcher.unblock(hostId);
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

  const taskRefOf = (resp: XmlNode): string => {
    const ref = child(resp, "returnval")?.text?.trim();
    if (!isTaskRef(ref)) throw new Error("reponse inattendue du vCenter");
    return ref;
  };

  on(IPC.vmAction, async (hostId: string, vmId: string, action: string): Promise<string | null> => {
    knownHost(hostId);
    if (!isMoRef(vmId) || !vmId.startsWith("vm-")) throw new Error("identifiant de VM invalide");
    if (!isVmAction(action)) throw new Error("action invalide");
    const { method, task } = VM_METHODS[action];
    const s = await sessions.get(hostId);
    const resp = await s.call(`<${method}><_this type="VirtualMachine">${xmlEscape(vmId)}</_this></${method}>`);
    refresh();
    return task ? taskRefOf(resp) : null;
  });

  registerSnapshotHandlers({ on, knownHost, sessions, refresh, taskRefOf });
  registerVmHandlers({ on, knownHost, sessions, refresh, taskRefOf });
  registerNetworkHandlers({ on, knownHost, sessions, refresh });
  registerAdminHandlers({ on, knownHost, sessions, hostUsername: (id) => registry.get(id)?.username });
  registerStorageHandlers({
    on,
    knownHost,
    sessions,
    ...(deps.transfers
      ? {
          transfers: {
            ...deps.transfers,
            onFrom: onFrom as unknown as StorageTransfers["onFrom"],
            endpoint: (hostId) => {
              const h = registry.get(hostId);
              if (!h) throw new Error("hote inconnu");
              return { address: h.address, port: h.port, ...tlsOf(h) };
            },
          },
        }
      : {}),
  });

  on(IPC.hostAction, async (hostId: string, hostRef: string, action: string): Promise<string> => {
    knownHost(hostId);
    if (!isMoRef(hostRef) || !hostRef.startsWith("host-")) throw new Error("identifiant d hote invalide");
    if (!isHostAction(action)) throw new Error("action invalide");
    const ref = `<_this type="HostSystem">${xmlEscape(hostRef)}</_this>`;
    const body =
      (action as HostAction) === "enterMaintenance"
        ? `<EnterMaintenanceMode_Task>${ref}<timeout>0</timeout><evacuatePoweredOffVms>false</evacuatePoweredOffVms></EnterMaintenanceMode_Task>`
        : `<ExitMaintenanceMode_Task>${ref}<timeout>0</timeout></ExitMaintenanceMode_Task>`;
    const s = await sessions.get(hostId);
    const resp = await s.call(body);
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.privileges, async (hostId: string, ids: unknown): Promise<Privileges> => {
    knownHost(hostId);
    if (!Array.isArray(ids)) throw new Error("liste d objets invalide");
    if (ids.length > MAX_PRIVILEGE_IDS) throw new Error("trop d objets");
    const valid = [...new Set(ids.filter((id): id is string => isMoRef(id) && moRefType(id) !== undefined))];
    if (valid.length === 0) return {};
    const t = now();
    let cache = privCache.get(hostId);
    const fresh = (id: string) => {
      const e = cache?.get(id);
      return e !== undefined && t - e.at < PRIVILEGE_TTL_MS;
    };
    const missing = valid.filter((id) => !fresh(id));
    if (missing.length > 0) {
      const gen = privGen.get(hostId) ?? 0;
      const got = await fetchPrivileges(await sessions.get(hostId), missing, PRIV_IDS);
      if ((privGen.get(hostId) ?? 0) === gen) {
        cache = privCache.get(hostId) ?? new Map();
        privCache.set(hostId, cache);
        for (const id of missing) cache.set(id, { at: t, p: got[id] ?? {} });
      } else {
        // Cleared meanwhile: answer with what was read, cache nothing.
        return Object.fromEntries(valid.map((id) => [id, got[id] ?? cache?.get(id)?.p ?? {}]));
      }
    }
    return Object.fromEntries(valid.map((id) => [id, cache?.get(id)?.p ?? {}]));
  });

  on(IPC.taskInfo, async (hostId: string, taskRef: string): Promise<VsTask> => {
    knownHost(hostId);
    if (!isTaskRef(taskRef)) throw new Error("identifiant de tache invalide");
    return fetchTask(await sessions.get(hostId), taskRef);
  });

  on(IPC.events, async (hostId: string, entityId: string | null): Promise<VsEvent[]> => {
    knownHost(hostId);
    if (entityId !== null && entityId !== undefined && (!isMoRef(entityId) || moRefType(entityId) === undefined)) {
      throw new Error("identifiant invalide");
    }
    return fetchEvents(await sessions.get(hostId), entityId ?? undefined);
  });

  onFrom(IPC.consoleStart, async (owner, id: unknown, hostId: unknown, vmId: unknown): Promise<void> => {
    sessionId(id);
    knownHost(hostId);
    vmRef(vmId);
    if (!owner) throw new Error("fenetre inconnue");
    await consoles.start(owner, id as string, hostId as string, vmId as string);
  });

  // Only the webContents that started a session may write to it or stop it; a call without sender is ignored.
  onFrom(IPC.consoleSend, (owner, id: unknown, data: Uint8Array): void => {
    const sid = sessionId(id);
    if (owner) consoles.send(sid, data, owner);
  });

  onFrom(IPC.consoleStop, (owner, id: unknown): void => {
    const sid = sessionId(id);
    if (owner) consoles.stop(sid, owner);
  });

  /** hostId, vmId and vmName of a console window, validated; the host is the registered one. */
  const windowTarget = (hostId: unknown, vmId: unknown, vmName: unknown) => {
    const host = registry.get(knownHost(hostId));
    const id = vmRef(vmId);
    if (
      typeof vmName !== "string" ||
      vmName === "" ||
      vmName.length > MAX_VM_NAME ||
      /[\u0000-\u001f\u007f]/.test(vmName)
    ) {
      throw new Error("nom de VM invalide");
    }
    return { host, vm: { id, name: vmName } };
  };

  on(IPC.consoleWindow, async (hostId: unknown, vmId: unknown, vmName: unknown): Promise<void> => {
    const { host, vm } = windowTarget(hostId, vmId, vmName);
    if (!host || !deps.consoleWindow) throw new Error("fenetre console indisponible");
    await deps.consoleWindow(host, await sessions.get(host.id), vm);
  });

  on(IPC.consoleDetach, async (hostId: unknown, vmId: unknown, vmName: unknown): Promise<void> => {
    const { host, vm } = windowTarget(hostId, vmId, vmName);
    if (!host || !deps.consoleDetach) throw new Error("fenetre console indisponible");
    // The detached window opens its own session: the panel ones end first, so two connections never overlap.
    consoles.stopVm(host.id, vm.id, CONSOLE_DETACHED);
    await deps.consoleDetach(host, vm);
  });
}
