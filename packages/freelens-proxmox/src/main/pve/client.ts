import { randomBytes } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import WebSocket from "ws";
import { MAX_FRAME_BYTES } from "../../common/validate";
import { defaultCa, normalizeFingerprint, serverName, urlHost } from "./tls";
import type { ClientRequest } from "node:http";
import type { Duplex } from "node:stream";

/**
 * connect: the request bytes were never sent (safe to replay). timeout and reset: the TLS
 * handshake was done, so the request may have reached the server. tls: certificate or pin
 * rejected. http: the server answered (non-2xx, invalid body, body cap).
 */
export type FailureKind = "connect" | "timeout" | "reset" | "tls" | "http";

export class PveError extends Error {
  status?: number;
  kind?: FailureKind;
  constructor(message: string, status?: number, kind?: FailureKind) {
    super(message);
    this.name = "PveError";
    this.status = status;
    this.kind = kind;
  }
}

export function failureKind(e: unknown): FailureKind | undefined {
  return e instanceof PveError ? e.kind : undefined;
}

const TLS_CODE = /^(CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|ERR_SSL_)/;

/** Tracks whether the TLS handshake completed on the request socket (or the pinned socket). */
function trackHandshake(req: ClientRequest | null | undefined): { done: boolean } {
  const state = { done: false };
  req?.on("socket", (socket) => {
    socket.once("secureConnect", () => {
      state.done = true;
    });
  });
  return state;
}

/**
 * Tags a transport error as a PveError. Without a completed handshake nothing was sent: connect.
 * This holds only because every request opens its own socket (agent: false, or createConnection
 * for a pinned node): the handshake tracked is this request's own. A keep-alive agent would reuse
 * a socket whose handshake is long done, or fail a stale one after the bytes left, and the
 * failover would replay a POST/PUT/DELETE tagged connect that may have reached the server.
 */
function classify(e: unknown, handshakeDone: boolean): PveError {
  if (e instanceof PveError && e.kind) return e;
  const code = e instanceof Error ? ((e as NodeJS.ErrnoException).code ?? "") : "";
  const kind: FailureKind = TLS_CODE.test(code) ? "tls" : handshakeDone ? "reset" : "connect";
  if (e instanceof PveError) {
    e.kind = kind;
    return e;
  }
  const message = e instanceof Error ? e.message : String(e);
  const wrapped = new PveError(message, undefined, kind);
  if (e instanceof Error) wrapped.cause = e;
  return wrapped;
}

export interface PveTransport {
  request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<T>;
  /** Like request, but also returns the root keys of the answer other than data (for example changes). */
  requestRaw<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<{ data: T; extra: Record<string, unknown> }>;
  /** POST multipart/form-data streamed from disk; fields are sent before the file. */
  upload(
    path: string,
    fields: Record<string, string>,
    file: { path: string; name: string; size: number },
    onProgress: (sent: number) => void,
    signal: AbortSignal,
  ): Promise<unknown>;
  /**
   * Resolves once open. The consumer must attach its own error, message and close
   * handlers right away; a no-op error listener only guards the window before that.
   */
  openWebSocket(path: string, protocols?: string[]): Promise<WebSocket>;
}

export const UPLOAD_RESPONSE_TIMEOUT_MS = 600_000;

export interface HttpsTransportOptions {
  address: string;
  port: number;
  tokenId: string;
  secret: string;
  tlsFingerprint?: string;
  timeoutMs?: number;
  ca?: string[];
  maxBodyBytes?: number;
  uploadResponseTimeoutMs?: number;
}

export function createHttpsTransport(opts: HttpsTransportOptions): PveTransport {
  const pin = opts.tlsFingerprint ? normalizeFingerprint(opts.tlsFingerprint) : "";
  const pinInvalid = !!opts.tlsFingerprint && !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(pin);
  const timeoutMs = opts.timeoutMs ?? 10000;
  const uploadResponseTimeout = opts.uploadResponseTimeoutMs ?? UPLOAD_RESPONSE_TIMEOUT_MS;
  const maxBody = opts.maxBodyBytes ?? 32 * 1024 * 1024;
  const servername = serverName(opts.address);
  const authorization = `PVEAPIToken=${opts.tokenId}=${opts.secret}`;

  const pinnedConnection = (): Duplex => {
    const socket = tls.connect({
      host: opts.address,
      port: opts.port,
      servername,
      rejectUnauthorized: false,
    });
    // Defer all writes until the pin is verified: the http layer writes right away,
    // so cork the socket and only uncork once secureConnect validated the leaf.
    socket.cork();
    socket.once("secureConnect", () => {
      const got = normalizeFingerprint(socket.getPeerCertificate().fingerprint256 ?? "");
      if (got === pin) {
        socket.uncork();
      } else {
        socket.destroy(new PveError(`certificat change, empreinte ${got}`, undefined, "tls"));
      }
    });
    return socket;
  };

  // Shared by REST and websocket so both verify the server the same way. Never a keep-alive agent:
  // the connect classification, and so the replay of mutations, relies on a fresh socket per request.
  const tlsOptions = (): https.RequestOptions => {
    if (pin) return { servername, createConnection: pinnedConnection };
    return { servername, ca: opts.ca ?? defaultCa(), rejectUnauthorized: true, agent: false };
  };

  return {
    openWebSocket(path: string, protocols?: string[]): Promise<WebSocket> {
      if (pinInvalid) return Promise.reject(new PveError("empreinte invalide"));
      return new Promise<WebSocket>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`wss://${urlHost(opts.address)}:${opts.port}/api2/json${path}`, protocols, {
          headers: { Authorization: authorization },
          handshakeTimeout: timeoutMs,
          maxPayload: MAX_FRAME_BYTES,
          ...tlsOptions(),
        });
        const hs = trackHandshake((ws as unknown as { _req?: ClientRequest })._req);
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          const msg = e instanceof Error ? e.message : String(e);
          if (e instanceof PveError && e.kind) return reject(e);
          const wrapped = e instanceof PveError ? e : new PveError(msg.replaceAll(opts.secret, "***"));
          const code = e instanceof Error ? ((e as NodeJS.ErrnoException).code ?? "") : "";
          const handshakeTimeout = msg === "Opening handshake has timed out";
          wrapped.kind = TLS_CODE.test(code) ? "tls" : !hs.done ? "connect" : handshakeTimeout ? "timeout" : "reset";
          reject(wrapped);
        };
        ws.once("open", () => {
          if (settled) return;
          settled = true;
          ws.off("error", fail);
          // An unhandled error event would throw in main; keep a no-op until the consumer attaches.
          ws.on("error", () => {});
          resolve(ws);
        });
        ws.on("error", fail);
        ws.once("unexpected-response", (_req, res) => {
          fail(new PveError(`HTTP ${res.statusCode ?? 0}`, res.statusCode, "http"));
        });
      });
    },
    async request<T>(
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      params?: Record<string, string | number | boolean>,
    ): Promise<T> {
      return (await this.requestRaw<T>(method, path, params)).data;
    },
    requestRaw<T>(
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      params?: Record<string, string | number | boolean>,
    ): Promise<{ data: T; extra: Record<string, unknown> }> {
      if (pinInvalid) return Promise.reject(new PveError("empreinte invalide"));
      return new Promise<{ data: T; extra: Record<string, unknown> }>((resolve, reject) => {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params ?? {})) qs.set(k, String(v));
        const query = qs.toString();
        const hasBody = method === "POST" || method === "PUT";
        const url = `/api2/json${path}${!hasBody && query ? `?${query}` : ""}`;
        const body = hasBody ? query : undefined;
        const headers: Record<string, string | number> = {
          Authorization: authorization,
          Accept: "application/json",
          "Accept-Encoding": "gzip",
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/x-www-form-urlencoded";
          headers["Content-Length"] = Buffer.byteLength(body);
        }
        let settled = false;
        let req: ClientRequest | undefined;
        let hs = { done: false };
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          req?.destroy();
          reject(classify(e, hs.done));
        };
        const timer = setTimeout(
          () => fail(new PveError(`timeout apres ${timeoutMs} ms`, undefined, hs.done ? "timeout" : "connect")),
          timeoutMs,
        );

        const options: https.RequestOptions = {
          host: opts.address,
          port: opts.port,
          method,
          path: url,
          headers,
          ...tlsOptions(),
        };
        req = https.request(options, (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (d: Buffer) => {
            size += d.length;
            if (size > maxBody) return fail(new PveError("reponse trop volumineuse", undefined, "http"));
            chunks.push(d);
          });
          res.on("error", fail);
          res.on("end", () => {
            if (settled) return;
            const status = res.statusCode ?? 0;
            const raw = Buffer.concat(chunks);
            const finish = (text: string) => {
              if (settled) return;
              let parsed: Record<string, unknown> | undefined;
              try {
                const v: unknown = JSON.parse(text);
                parsed = v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
              } catch {
                parsed = undefined;
              }
              if (status >= 200 && status < 300) {
                if (!parsed) return fail(new PveError("reponse invalide", status, "http"));
                settled = true;
                clearTimeout(timer);
                const { data, ...extra } = parsed;
                resolve({ data: data as T, extra });
                return;
              }
              const msg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
              const reason = typeof res.statusMessage === "string" ? res.statusMessage.trim() : "";
              fail(new PveError(msg || reason || `HTTP ${status}`, status, "http"));
            };
            if (String(res.headers["content-encoding"] ?? "").toLowerCase() === "gzip") {
              zlib.gunzip(raw, { maxOutputLength: maxBody }, (err, out) => {
                if (err) return fail(new PveError("reponse invalide", status, "http"));
                finish(out.toString("utf8"));
              });
            } else {
              finish(raw.toString("utf8"));
            }
          });
        });
        hs = trackHandshake(req);
        req.on("error", fail);
        req.end(body);
      });
    },
    upload(
      path: string,
      fields: Record<string, string>,
      file: { path: string; name: string; size: number },
      onProgress: (sent: number) => void,
      signal: AbortSignal,
    ): Promise<unknown> {
      if (pinInvalid) return Promise.reject(new PveError("empreinte invalide"));
      if (signal.aborted) return Promise.reject(new PveError("envoi annule"));
      return new Promise<unknown>((resolve, reject) => {
        // Quote and line breaks would end the header value early: percent-encode them.
        const esc = (v: string) => v.replace(/["\r\n]/g, (c) => (c === '"' ? "%22" : c === "\r" ? "%0D" : "%0A"));
        const boundary = `----freelens${randomBytes(16).toString("hex")}`;
        let pre = "";
        for (const [k, v] of Object.entries(fields)) {
          pre += `--${boundary}\r\nContent-Disposition: form-data; name="${esc(k)}"\r\n\r\n${v}\r\n`;
        }
        pre += `--${boundary}\r\nContent-Disposition: form-data; name="filename"; filename="${esc(file.name)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
        const preamble = Buffer.from(pre, "utf8");
        const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
        let settled = false;
        let req: ClientRequest | undefined;
        let stream: fs.ReadStream | undefined;
        let timer: NodeJS.Timeout | undefined;
        let hs = { done: false };
        const onAbort = () => fail(new PveError("envoi annule"), true);
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        };
        // local: abort or file problem, not a transport failure, so no kind.
        const fail = (e: unknown, local = false) => {
          if (settled) return;
          settled = true;
          cleanup();
          stream?.destroy();
          req?.destroy();
          reject(local ? (e instanceof Error ? e : new PveError(String(e))) : classify(e, hs.done));
        };
        // Idle timeout while sending, re-armed on every chunk. Once the body is out, PVE may
        // work for a long time (copying the file into storage) before answering.
        let bodySent = false;
        const arm = () => {
          clearTimeout(timer);
          const ms = bodySent ? uploadResponseTimeout : timeoutMs;
          timer = setTimeout(
            () => fail(new PveError(`timeout apres ${ms} ms`, undefined, hs.done ? "timeout" : "connect")),
            ms,
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        arm();
        req = https.request(
          {
            host: opts.address,
            port: opts.port,
            method: "POST",
            path: `/api2/json${path}`,
            headers: {
              Authorization: authorization,
              Accept: "application/json",
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": preamble.length + file.size + epilogue.length,
            },
            ...tlsOptions(),
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (d: Buffer) => {
              arm();
              size += d.length;
              if (size > maxBody) return fail(new PveError("reponse trop volumineuse", undefined, "http"));
              chunks.push(d);
            });
            res.on("error", fail);
            res.on("end", () => {
              if (settled) return;
              const status = res.statusCode ?? 0;
              let parsed: { data?: unknown; message?: unknown } | undefined;
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              } catch {
                parsed = undefined;
              }
              if (status >= 200 && status < 300) {
                settled = true;
                cleanup();
                stream?.destroy();
                resolve(parsed && typeof parsed === "object" ? parsed.data : undefined);
                return;
              }
              const msg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
              const reason = typeof res.statusMessage === "string" ? res.statusMessage.trim() : "";
              fail(new PveError(msg || reason || `HTTP ${status}`, status, "http"));
            });
          },
        );
        hs = trackHandshake(req);
        req.on("error", fail);
        req.write(preamble);
        let sent = 0;
        stream = fs.createReadStream(file.path);
        stream.on("error", (e) => fail(e, true));
        stream.on("data", (d) => {
          arm();
          sent += (d as Buffer).length;
          onProgress(sent);
        });
        stream.on("end", () => {
          if (settled) return;
          if (sent !== file.size) return fail(new PveError("fichier modifie pendant l envoi"), true);
          bodySent = true;
          arm();
          req?.end(epilogue);
        });
        stream.pipe(req, { end: false });
      });
    },
  };
}
