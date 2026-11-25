import { randomBytes } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import WebSocket from "ws";
import { MAX_FRAME_BYTES } from "../../common/validate";
import { defaultCa, normalizeFingerprint, serverName } from "./tls";
import type { ClientRequest } from "node:http";
import type { Duplex } from "node:stream";

export class PveError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "PveError";
    this.status = status;
  }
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
        socket.destroy(new PveError(`certificat change, empreinte ${got}`));
      }
    });
    return socket;
  };

  // Shared by REST and websocket so both verify the server the same way.
  const tlsOptions = (): https.RequestOptions => {
    if (pin) return { servername, createConnection: pinnedConnection };
    return { servername, ca: opts.ca ?? defaultCa(), rejectUnauthorized: true, agent: false };
  };

  return {
    openWebSocket(path: string, protocols?: string[]): Promise<WebSocket> {
      if (pinInvalid) return Promise.reject(new PveError("empreinte invalide"));
      return new Promise<WebSocket>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`wss://${opts.address}:${opts.port}/api2/json${path}`, protocols, {
          headers: { Authorization: authorization },
          handshakeTimeout: timeoutMs,
          maxPayload: MAX_FRAME_BYTES,
          ...tlsOptions(),
        });
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          const msg = e instanceof Error ? e.message : String(e);
          reject(e instanceof PveError ? e : new PveError(msg.replaceAll(opts.secret, "***")));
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
          fail(new PveError(`HTTP ${res.statusCode ?? 0}`, res.statusCode));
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
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          req?.destroy();
          reject(e instanceof Error ? e : new PveError(String(e)));
        };
        const timer = setTimeout(() => fail(new PveError(`timeout apres ${timeoutMs} ms`)), timeoutMs);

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
            if (size > maxBody) return fail(new PveError("reponse trop volumineuse"));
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
                if (!parsed) return fail(new PveError("reponse invalide", status));
                settled = true;
                clearTimeout(timer);
                const { data, ...extra } = parsed;
                resolve({ data: data as T, extra });
                return;
              }
              const msg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
              const reason = typeof res.statusMessage === "string" ? res.statusMessage.trim() : "";
              fail(new PveError(msg || reason || `HTTP ${status}`, status));
            };
            if (String(res.headers["content-encoding"] ?? "").toLowerCase() === "gzip") {
              zlib.gunzip(raw, { maxOutputLength: maxBody }, (err, out) => {
                if (err) return fail(new PveError("reponse invalide", status));
                finish(out.toString("utf8"));
              });
            } else {
              finish(raw.toString("utf8"));
            }
          });
        });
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
        const onAbort = () => fail(new PveError("envoi annule"));
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        };
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          stream?.destroy();
          req?.destroy();
          reject(e instanceof Error ? e : new PveError(String(e)));
        };
        // Idle timeout while sending, re-armed on every chunk. Once the body is out, PVE may
        // work for a long time (copying the file into storage) before answering.
        let bodySent = false;
        const arm = () => {
          clearTimeout(timer);
          const ms = bodySent ? uploadResponseTimeout : timeoutMs;
          timer = setTimeout(() => fail(new PveError(`timeout apres ${ms} ms`)), ms);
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
              if (size > maxBody) return fail(new PveError("reponse trop volumineuse"));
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
              fail(new PveError(msg || reason || `HTTP ${status}`, status));
            });
          },
        );
        req.on("error", fail);
        req.write(preamble);
        let sent = 0;
        stream = fs.createReadStream(file.path);
        stream.on("error", fail);
        stream.on("data", (d) => {
          arm();
          sent += (d as Buffer).length;
          onProgress(sent);
        });
        stream.on("end", () => {
          if (settled) return;
          if (sent !== file.size) return fail(new PveError("fichier modifie pendant l envoi"));
          bodySent = true;
          arm();
          req?.end(epilogue);
        });
        stream.pipe(req, { end: false });
      });
    },
  };
}
