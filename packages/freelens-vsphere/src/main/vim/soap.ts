import { child, parseXml, text } from "../../common/xml";
import { httpsRequest, TransportError } from "./http";

import type { XmlNode } from "../../common/xml";
import type { TlsOptions } from "./tls";

/** A SOAP fault of the vCenter. The message is a fixed French text or a cleaned faultstring, never a request value. */
export class VimFault extends Error {
  /** Fault type, the xsi:type of the first child of detail: InvalidLogin, NotAuthenticated, NoPermission... */
  fault: string;
  privilegeId?: string;
  constructor(fault: string, message?: string, privilegeId?: string) {
    super(message ?? defaultFaultMessage(fault, privilegeId));
    this.name = "VimFault";
    this.fault = fault;
    if (privilegeId !== undefined) this.privilegeId = privilegeId;
  }
}

function defaultFaultMessage(fault: string, privilegeId?: string): string {
  switch (fault) {
    case "InvalidLogin":
      return "identifiants refuses";
    case "NotAuthenticated":
      return "session expiree";
    case "NoPermission":
      return privilegeId ? `droit manquant ${privilegeId}` : "droit manquant";
    default:
      return `faute vCenter ${fault}`;
  }
}

export interface CallOptions {
  /** Overrides the transport timeout for this call (Login uses a longer one). */
  timeoutMs?: number;
}

export interface SoapTransport {
  /** Sends one SOAP body (the elements inside soapenv:Body) and returns the first child of the answer's Body. */
  call(body: string, opts?: CallOptions): Promise<XmlNode>;
  /** Forgets the session cookie. */
  clearCookie(): void;
  /** The Cookie header value of the current session, for the datastore transfers only; undefined when none. */
  cookieHeader?(): string | undefined;
}

export interface SoapTransportOptions extends TlsOptions {
  address: string;
  port: number;
  apiVersion: string;
  maxBodyBytes?: number;
}

const ENVELOPE_START =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="urn:vim25" ' +
  'xmlns:vim="urn:vim25" xmlns:xsd="http://www.w3.org/2001/XMLSchema" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body>';
const ENVELOPE_END = "</soapenv:Body></soapenv:Envelope>";

const API_VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$/;
const COOKIE_VALUE = /^[\x21-\x3a\x3c-\x7e]{1,4096}$/;
const FAULT_TYPE = /^[A-Za-z][A-Za-z0-9]{0,99}$/;
const PRIVILEGE = /^[A-Za-z0-9_.]{1,200}$/;

/** Removes control characters and caps the length of a server text before it goes into an error message. */
const clean = (s: string): string =>
  s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 300);

function bodyOf(xml: string): XmlNode | undefined {
  let root: XmlNode;
  try {
    root = parseXml(xml);
  } catch {
    return undefined;
  }
  if (root.name !== "Envelope") return undefined;
  return child(root, "Body");
}

/** Reads a soapenv:Fault into a VimFault, or undefined when the body holds none. */
function faultOf(body: XmlNode | undefined): VimFault | undefined {
  const f = body && child(body, "Fault");
  if (!f) return undefined;
  const detail = child(f, "detail");
  const first = detail?.children[0];
  // A prefixed xsi:type (vim25:NotAuthenticated) names the same fault: keep the part after the last colon.
  let type = first?.attrs.xsiType ?? "";
  type = type.slice(type.lastIndexOf(":") + 1);
  if (!type && first) type = first.name.replace(/Fault$/, "");
  if (!FAULT_TYPE.test(type)) type = "inconnue";
  const priv = first ? (text(first, "privilegeId") ?? "").trim() : "";
  const privilegeId = PRIVILEGE.test(priv) ? priv : undefined;
  if (["InvalidLogin", "NotAuthenticated", "NoPermission"].includes(type)) {
    return new VimFault(type, undefined, privilegeId);
  }
  const fs = clean(text(f, "faultstring") ?? "");
  return new VimFault(type, fs ? `faute vCenter ${type}: ${fs}` : undefined, privilegeId);
}

/** SOAP vim25 transport over POST /sdk. Keeps the vmware_soap_session cookie in memory only. */
export function createSoapTransport(opts: SoapTransportOptions): SoapTransport {
  let cookie: string | undefined;
  const versionOk = API_VERSION.test(opts.apiVersion);

  return {
    clearCookie() {
      cookie = undefined;
    },
    cookieHeader() {
      return cookie ? `vmware_soap_session=${cookie}` : undefined;
    },
    async call(body: string, callOpts?: CallOptions): Promise<XmlNode> {
      if (!versionOk) throw new TransportError("version d api invalide");
      const payload = Buffer.from(ENVELOPE_START + body + ENVELOPE_END, "utf8");
      const headers: Record<string, string | number> = {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: `urn:vim25/${opts.apiVersion}`,
        "Content-Length": payload.length,
      };
      if (cookie) headers.Cookie = `vmware_soap_session=${cookie}`;
      const res = await httpsRequest(
        opts.address,
        opts.port,
        { method: "POST", path: "/sdk", headers, body: payload, maxBodyBytes: opts.maxBodyBytes },
        callOpts?.timeoutMs ? { ...opts, timeoutMs: callOpts.timeoutMs } : opts,
      );
      for (const sc of res.headers["set-cookie"] ?? []) {
        const m = /^\s*vmware_soap_session=([^;]*)/.exec(sc);
        if (m && COOKIE_VALUE.test(m[1])) cookie = m[1];
      }
      const env = bodyOf(res.body.toString("utf8"));
      if (res.status === 200) {
        const first = env?.children[0];
        if (!first) throw new TransportError("reponse invalide", res.status);
        return first;
      }
      const fault = faultOf(env);
      if (fault) throw fault;
      throw new TransportError(`HTTP ${res.status}`, res.status);
    },
  };
}

/** Reads /sdk/vimServiceVersions.xml and returns the urn:vim25 version, 8.0 or newer. */
export async function negotiateApiVersion(address: string, port: number, tlsOpts: TlsOptions): Promise<string> {
  const res = await httpsRequest(
    address,
    port,
    { method: "GET", path: "/sdk/vimServiceVersions.xml", maxBodyBytes: 1024 * 1024 },
    tlsOpts,
  );
  if (res.status !== 200) throw new TransportError(`HTTP ${res.status}`, res.status);
  let version = "";
  try {
    const root = parseXml(res.body.toString("utf8"));
    const ns = root.children.find((n) => n.name === "namespace" && text(n, "name")?.trim() === "urn:vim25");
    version = (ns ? text(ns, "version") : undefined)?.trim() ?? "";
  } catch {
    version = "";
  }
  if (!API_VERSION.test(version)) throw new TransportError("version vCenter illisible");
  const major = Number(version.split(".")[0]);
  if (major < 8) throw new TransportError(`vCenter trop ancien (${version}), 8.0 minimum`);
  return version;
}
