import http from "node:http";
import { Client } from "ssh2";
import { fingerprintOf } from "./host-key";
import type { Duplex, Readable } from "node:stream";

import type { ConnectConfig, KeyboardInteractiveCallback, Prompt } from "ssh2";

import type { HostConfig, HostId } from "../../common/types";

/** The credential a connection authenticates with. */
export type SshAuth = { privateKey: string } | { password: string };
const KEEPALIVE_INTERVAL = 15000;
const READY_TIMEOUT = 8000;

/** The subset of ssh2's Client the pool uses. */
export interface SshClientLike {
  on(event: "ready", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(
    event: "keyboard-interactive",
    listener: (
      name: string,
      instructions: string,
      lang: string,
      prompts: Prompt[],
      finish: KeyboardInteractiveCallback,
    ) => void,
  ): unknown;
  connect(config: ConnectConfig): unknown;
  exec(command: string, callback: (err: Error | undefined, stream: Duplex) => void): unknown;
  end(): unknown;
}

export class HostKeyMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`host key mismatch: expected ${expected}, got ${actual}`);
    this.name = "HostKeyMismatchError";
  }
}

/** ssh2 reports with this level that the server refused every authentication method tried. */
const AUTH_REFUSED = "authentification refusée";

/** The error to report for an ssh2 error: a refused authentication says so, and nothing more. */
function sshError(err: Error): Error {
  return (err as { level?: string }).level === "client-authentication" ? new Error(AUTH_REFUSED) : err;
}

const AUTH_SUSPENDED = `${AUTH_REFUSED} : tentatives suspendues, réenregistrez l'hôte`;

const SUDO_REFUSED = "sudo refusé : autorisez la commande Docker sans mot de passe (sudoers)";

/** What `sudo -n` writes to stderr when no sudoers rule lets the command run without a password. */
const SUDO_ERROR = /^sudo:|a password is required/m;

/**
 * Watches a docker channel's stderr: a `sudo -n` refusal ends the channel with a readable error
 * instead of an HTTP parse error. Returns whether it happened.
 */
function watchSudo(stream: Duplex): () => boolean {
  let refused = false;
  const stderr = (stream as Duplex & { stderr?: Readable }).stderr;
  stderr?.on("data", (chunk: Buffer | string) => {
    if (refused || !SUDO_ERROR.test(String(chunk))) return;
    refused = true;
    stream.destroy(new Error(SUDO_REFUSED));
  });
  return () => refused;
}

/** Password prompts of keyboard-interactive: hidden input, and a prompt that asks for a password. */
const PASSWORD_PROMPT = /password|mot de passe/i;

/**
 * The credential part of an ssh2 config. A password is also answered to the password prompts of
 * keyboard-interactive (other prompts get an empty answer): many servers (Synology DSM among them)
 * offer only that method for passwords. ssh2 checks the host key (hostVerifier) during key
 * exchange, before any of it is sent.
 */
function authenticate(
  client: SshClientLike,
  auth: SshAuth,
): Pick<ConnectConfig, "privateKey" | "password" | "tryKeyboard"> {
  if ("privateKey" in auth) return { privateKey: auth.privateKey };
  const { password } = auth;
  client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) =>
    finish(prompts.map((p) => (!p.echo && PASSWORD_PROMPT.test(p.prompt) ? password : ""))),
  );
  return { password, tryKeyboard: true };
}

export interface SshPoolOptions {
  connect: (host: HostConfig, auth: SshAuth) => SshClientLike;
  maxChannelsPerConnection?: number;
}

interface Connection {
  client: SshClientLike;
  ready: Promise<void>;
  /** Open plus reserved (being opened) channels. */
  channels: number;
  closed: boolean;
}

function connectConfig(
  host: HostConfig,
  credential: ReturnType<typeof authenticate>,
  hostVerifier: (key: Buffer) => boolean,
): ConnectConfig {
  return {
    host: host.address,
    port: host.port,
    username: host.username,
    ...credential,
    hostVerifier,
    keepaliveInterval: KEEPALIVE_INTERVAL,
    readyTimeout: READY_TIMEOUT,
  };
}

/**
 * SSH connections per host, each multiplexing up to `maxChannelsPerConnection`
 * channels running the host's `dockerCommand` (a `docker system dial-stdio`). The host key is checked against the
 * pinned fingerprint in `hostVerifier`, before authentication and any channel.
 */
export class SshPool {
  private readonly connectClient: SshPoolOptions["connect"];
  private readonly maxChannels: number;
  private readonly hosts = new Map<HostId, Connection[]>();
  private readonly generations = new Map<HostId, number>();
  /** Hosts whose credential was refused: no connection until closeHost, so that no account gets locked out. */
  private readonly refused = new Set<HostId>();
  private disposed = false;

  constructor(opts: SshPoolOptions) {
    this.connectClient = opts.connect;
    this.maxChannels = opts.maxChannelsPerConnection ?? 8;
  }

  /** http.Agent whose sockets are dial-stdio channels from this pool (for dockerode `protocol: "http"`). */
  agentFor(host: HostConfig, auth: SshAuth): http.Agent {
    const generation = this.generation(host.id);
    const agent = new http.Agent({ keepAlive: false });
    (agent as unknown as { createConnection: unknown }).createConnection = (
      _opts: unknown,
      cb: (err: Error | null, socket?: Duplex) => void,
    ) => {
      // closeHost retires every agent made before it: their host config or key may be superseded.
      if (this.disposed) {
        cb(new Error("ssh pool disposed"));
        return;
      }
      if (this.generation(host.id) !== generation) {
        cb(new Error(`host configuration changed: ${host.id}`));
        return;
      }
      this.openChannel(host, auth).then(
        (stream) => cb(null, stream),
        (err: Error) => cb(err),
      );
    };
    return agent;
  }

  async openChannel(host: HostConfig, auth: SshAuth): Promise<Duplex> {
    if (this.refused.has(host.id)) throw new Error(AUTH_SUSPENDED);
    const conn = this.reserve(host, auth);
    try {
      await conn.ready;
      const stream = await new Promise<Duplex>((resolve, reject) => {
        conn.client.exec(host.dockerCommand, (err, s) => (err ? reject(err) : resolve(s)));
      });
      stream.once("close", () => this.release(host.id, conn));
      watchSudo(stream);
      return stream;
    } catch (err) {
      this.release(host.id, conn);
      throw err;
    }
  }

  channelCount(hostId: HostId): number {
    return (this.hosts.get(hostId) ?? []).reduce((n, c) => n + c.channels, 0);
  }

  /** Bumped by closeHost; agents from an older generation open no channel. */
  generation(hostId: HostId): number {
    return this.generations.get(hostId) ?? 0;
  }

  closeHost(hostId: HostId): void {
    this.generations.set(hostId, this.generation(hostId) + 1);
    this.refused.delete(hostId);
    const conns = this.hosts.get(hostId) ?? [];
    this.hosts.delete(hostId);
    for (const conn of conns) this.drop(conn);
  }

  dispose(): void {
    this.disposed = true;
    for (const hostId of [...this.hosts.keys()]) this.closeHost(hostId);
  }

  /** Takes a channel slot on a connection with room, opening a new connection when all are full. */
  private reserve(host: HostConfig, auth: SshAuth): Connection {
    let conns = this.hosts.get(host.id);
    if (!conns) {
      conns = [];
      this.hosts.set(host.id, conns);
    }
    let conn = conns.find((c) => !c.closed && c.channels < this.maxChannels);
    if (!conn) {
      conn = this.open(host, auth);
      conns.push(conn);
    }
    conn.channels++;
    return conn;
  }

  private open(host: HostConfig, auth: SshAuth): Connection {
    const client = this.connectClient(host, auth);
    const generation = this.generation(host.id);
    let presented: string | undefined;
    const hostVerifier = (key: Buffer): boolean => {
      presented = fingerprintOf(key);
      return presented === host.hostKeyFingerprint;
    };
    const conn: Connection = { client, ready: Promise.resolve(), channels: 0, closed: false };
    // ssh2 may emit close before error: either way a refused host key is reported as such.
    const mismatch = () =>
      presented !== undefined && presented !== host.hostKeyFingerprint
        ? new HostKeyMismatchError(host.hostKeyFingerprint, presented)
        : undefined;
    conn.ready = new Promise<void>((resolve, reject) => {
      client.on("ready", () => resolve());
      client.on("error", (err: Error) => {
        this.forget(host.id, conn);
        const error = mismatch() ?? sshError(err);
        if (error.message === AUTH_REFUSED && this.generation(host.id) === generation) this.refused.add(host.id);
        reject(error);
      });
      client.on("close", () => {
        this.forget(host.id, conn);
        reject(mismatch() ?? new Error(`ssh connection to ${host.address}:${host.port} closed`));
      });
    });
    // Rejections are delivered through openChannel; avoid an unhandled rejection
    // when the connection fails after its last waiter is gone.
    conn.ready.catch(() => undefined);
    client.connect(connectConfig(host, authenticate(client, auth), hostVerifier));
    return conn;
  }

  private release(hostId: HostId, conn: Connection): void {
    conn.channels = Math.max(0, conn.channels - 1);
    const conns = this.hosts.get(hostId);
    // Keep one idle connection per host; extra ones opened for a burst are closed.
    if (conn.channels === 0 && conns && conns.length > 1 && conns.includes(conn)) {
      this.forget(hostId, conn);
      this.drop(conn);
    }
  }

  /** Removes the connection from the pool so no new channel lands on it. */
  private forget(hostId: HostId, conn: Connection): void {
    conn.closed = true;
    const conns = this.hosts.get(hostId);
    if (!conns) return;
    const i = conns.indexOf(conn);
    if (i !== -1) conns.splice(i, 1);
    if (conns.length === 0) this.hosts.delete(hostId);
  }

  private drop(conn: Connection): void {
    conn.closed = true;
    conn.channels = 0;
    conn.client.end();
  }
}

/** Real ssh2 client factory for SshPool. */
export const connectSsh2: SshPoolOptions["connect"] = () => new Client();

/** What a connection test reaches, from the draft. */
export type ProbeTarget = Pick<HostConfig, "address" | "port" | "username" | "dockerCommand">;

const newClient = (): SshClientLike => new Client();

/**
 * Phase 1 of a password test: connects only to capture the host key's fingerprint, and refuses
 * the key, so the connection ends during key exchange, before any authentication. An empty
 * fingerprint means the connection failed before key exchange.
 */
export function scanHostKey(
  target: Pick<HostConfig, "address" | "port" | "username">,
  createClient: () => SshClientLike = newClient,
): Promise<{ fingerprint: string; error?: string }> {
  return new Promise((resolve) => {
    const client = createClient();
    let fingerprint = "";
    let settled = false;
    const finish = (error: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      resolve(fingerprint ? { fingerprint } : { fingerprint, error });
    };
    const timer = setTimeout(() => finish("timed out"), READY_TIMEOUT * 2);
    timer.unref();
    client.on("error", (err) => finish(err.message));
    client.on("close", () => finish("connection closed"));
    client.on("ready", () => finish("host key accepted unexpectedly"));
    client.connect({
      host: target.address,
      port: target.port,
      username: target.username,
      readyTimeout: READY_TIMEOUT,
      hostVerifier: (key: Buffer) => {
        fingerprint = fingerprintOf(key);
        return false;
      },
    });
  });
}

export interface ProbeOptions {
  /**
   * The host key to require, checked before authentication. Required for a password: a password
   * goes only to a host key that is pinned or that the user confirmed. Without it (key auth), any
   * key is accepted, only to show its fingerprint: a key signature is useless to another server.
   */
  expectedFingerprint?: string;
  createClient?: () => SshClientLike;
}

/**
 * Connects, then asks Docker for its version through the draft's docker command. Persists
 * nothing. The fingerprint returned is the one the host presented.
 */
export function probeHost(
  target: ProbeTarget,
  auth: SshAuth,
  { expectedFingerprint, createClient = newClient }: ProbeOptions = {},
): Promise<{ fingerprint: string; dockerVersion?: string; error?: string }> {
  if ("password" in auth && !expectedFingerprint) {
    return Promise.resolve({ fingerprint: "", error: "host key not verified" });
  }
  return new Promise((resolve) => {
    const client = createClient();
    let fingerprint = "";
    let settled = false;
    let sudoRefused = () => false;
    const finish = (result: { dockerVersion?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      client.end();
      resolve({ fingerprint, ...result });
    };
    const fail = (message: string) => {
      clearTimeout(timer);
      if (expectedFingerprint && fingerprint && fingerprint !== expectedFingerprint) {
        message = new HostKeyMismatchError(expectedFingerprint, fingerprint).message;
      } else if (sudoRefused()) message = SUDO_REFUSED;
      finish({ error: message });
    };
    const timer = setTimeout(() => fail("timed out"), READY_TIMEOUT * 2);
    timer.unref();
    client.on("error", (err) => fail(sshError(err).message));
    client.on("close", () => fail("connection closed"));
    client.on("ready", () => {
      client.exec(target.dockerCommand, (err, stream) => {
        if (err) {
          fail(err.message);
          return;
        }
        sudoRefused = watchSudo(stream);
        const req = http.get({ host: "docker", path: "/version", createConnection: () => stream }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
          });
          res.on("end", () => {
            clearTimeout(timer);
            if (res.statusCode !== 200) {
              finish({ error: `docker /version returned HTTP ${res.statusCode}` });
              return;
            }
            try {
              const { Version } = JSON.parse(body) as { Version?: unknown };
              finish(typeof Version === "string" ? { dockerVersion: Version } : { error: "no Version in /version" });
            } catch {
              finish({ error: "invalid /version response" });
            }
          });
        });
        req.on("error", (e) => fail(e.message));
      });
    });
    client.connect({
      host: target.address,
      port: target.port,
      username: target.username,
      ...authenticate(client, auth),
      readyTimeout: READY_TIMEOUT,
      hostVerifier: (key: Buffer) => {
        fingerprint = fingerprintOf(key);
        return expectedFingerprint === undefined || fingerprint === expectedFingerprint;
      },
    });
  });
}
