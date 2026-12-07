import https from "node:https";
import tls from "node:tls";
import { caList, DEFAULT_TIMEOUT_MS, isFingerprint, normalizeFingerprint, serverName } from "./tls";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";

import type { TlsOptions } from "./tls";

/** Error whose message is ours (fixed French text, no secret); anything else is mapped to its code. */
export class TransportError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "TransportError";
    this.status = status;
  }
}

export interface HttpRequest {
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string | number>;
  body?: Buffer;
  maxBodyBytes?: number;
}

export interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** DER of the leaf certificate, in pinned mode only (checked against the pin before any HTTP byte). */
  peerCert?: Buffer;
}

export const DEFAULT_MAX_BODY = 32 * 1024 * 1024;

/** The pin, when set, must be a valid fingerprint: same check for the buffered and the streamed requests. */
export function connectionOptions(
  address: string,
  port: number,
  t: TlsOptions,
  onPeerCert?: (der: Buffer) => void,
): https.RequestOptions {
  const pin = t.tlsFingerprint ? normalizeFingerprint(t.tlsFingerprint) : "";
  if (t.tlsFingerprint !== undefined && !isFingerprint(pin)) throw new TransportError("empreinte invalide");
  const servername = serverName(address);
  if (!pin) return { servername, ca: caList(t.ca, t.extraCa), rejectUnauthorized: true, agent: false };
  const pinnedConnection = (): Duplex => {
    const socket = tls.connect({ host: address, port, servername, rejectUnauthorized: false });
    // The http layer writes right away: hold every byte until the leaf matches the pin.
    socket.cork();
    socket.once("secureConnect", () => {
      const c = socket.getPeerCertificate();
      const got = normalizeFingerprint(c.fingerprint256 ?? "");
      if (got === pin) {
        onPeerCert?.(c.raw);
        socket.uncork();
      } else {
        socket.destroy(new TransportError(`certificat change, empreinte ${got}`));
      }
    });
    return socket;
  };
  return { servername, createConnection: pinnedConnection };
}

/**
 * One HTTPS request with the TLS rules of the extension: pinned leaf (verified before the request is written)
 * or CAs plus name check. No connection reuse, no redirect. Messages never contain headers or body.
 */
export function httpsRequest(address: string, port: number, r: HttpRequest, t: TlsOptions): Promise<HttpResponse> {
  let peerCert: Buffer | undefined;
  let tlsOpts: https.RequestOptions;
  try {
    tlsOpts = connectionOptions(address, port, t, (c) => {
      peerCert = c;
    });
  } catch (e) {
    return Promise.reject(e);
  }
  const timeoutMs = t.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBody = r.maxBodyBytes ?? DEFAULT_MAX_BODY;

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let req: ClientRequest | undefined;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      if (e instanceof TransportError) return reject(e);
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      reject(new TransportError(`connexion impossible: ${typeof code === "string" ? code : "erreur"}`));
    };
    const timer = setTimeout(() => fail(new TransportError(`timeout apres ${timeoutMs} ms`)), timeoutMs);

    req = https.request(
      { host: address, port, method: r.method, path: r.path, headers: r.headers, ...tlsOpts },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > maxBody) return fail(new TransportError("reponse trop volumineuse"));
          chunks.push(d);
        });
        res.on("error", fail);
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), peerCert });
        });
      },
    );
    req.on("error", fail);
    req.end(r.body);
  });
}
