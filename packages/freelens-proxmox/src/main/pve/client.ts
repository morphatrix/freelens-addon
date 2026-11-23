import https from "node:https";
import tls from "node:tls";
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
  /**
   * Resolves once open. The consumer must attach its own error, message and close
   * handlers right away; a no-op error listener only guards the window before that.
   */
  openWebSocket(path: string, protocols?: string[]): Promise<WebSocket>;
}

export interface HttpsTransportOptions {
  address: string;
  port: number;
  tokenId: string;
  secret: string;
  tlsFingerprint?: string;
  timeoutMs?: number;
  ca?: string[];
  maxBodyBytes?: number;
}

export function createHttpsTransport(opts: HttpsTransportOptions): PveTransport {
  const pin = opts.tlsFingerprint ? normalizeFingerprint(opts.tlsFingerprint) : "";
  const pinInvalid = !!opts.tlsFingerprint && !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(pin);
  const timeoutMs = opts.timeoutMs ?? 10000;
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
    request<T>(
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      params?: Record<string, string | number | boolean>,
    ): Promise<T> {
      if (pinInvalid) return Promise.reject(new PveError("empreinte invalide"));
      return new Promise<T>((resolve, reject) => {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params ?? {})) qs.set(k, String(v));
        const query = qs.toString();
        const hasBody = method === "POST" || method === "PUT";
        const url = `/api2/json${path}${!hasBody && query ? `?${query}` : ""}`;
        const body = hasBody ? query : undefined;
        const headers: Record<string, string | number> = { Authorization: authorization, Accept: "application/json" };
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
            let parsed: { data?: unknown; message?: unknown } | undefined;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              parsed = undefined;
            }
            if (status >= 200 && status < 300) {
              if (!parsed || typeof parsed !== "object") return fail(new PveError("reponse invalide", status));
              settled = true;
              clearTimeout(timer);
              resolve(parsed.data as T);
              return;
            }
            const msg = typeof parsed?.message === "string" ? parsed.message.trim() : "";
            const reason = typeof res.statusMessage === "string" ? res.statusMessage.trim() : "";
            fail(new PveError(msg || reason || `HTTP ${status}`, status));
          });
        });
        req.on("error", fail);
        req.end(body);
      });
    },
  };
}
