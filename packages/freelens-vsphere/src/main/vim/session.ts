import { child, text, xmlEscape } from "../../common/xml";
import { VimFault } from "./soap";

import type { XmlNode } from "../../common/xml";
import type { SoapTransport } from "./soap";

export interface ServiceContent {
  about: { fullName: string; version: string; build: string; apiVersion: string };
  rootFolder: string;
  propertyCollector: string;
  viewManager: string;
  sessionManager: string;
  taskManager: string;
  eventManager: string;
  authorizationManager: string;
}

export type Credentials = () => Promise<{ username: string; password: string }>;

const MOREF = /^[A-Za-z0-9_.:-]{1,80}$/;

const isFault = (e: unknown, fault: string): e is VimFault => e instanceof VimFault && e.fault === fault;

function parseServiceContent(resp: XmlNode): ServiceContent {
  const rv = child(resp, "returnval");
  const ref = (name: string): string => {
    const v = (rv ? text(rv, name) : undefined)?.trim() ?? "";
    if (!MOREF.test(v)) throw new Error("reponse ServiceContent invalide");
    return v;
  };
  const about = rv && child(rv, "about");
  const a = (name: string): string => (about ? (text(about, name) ?? "").trim() : "");
  return {
    about: { fullName: a("fullName"), version: a("version"), build: a("build"), apiVersion: a("apiVersion") },
    rootFolder: ref("rootFolder"),
    propertyCollector: ref("propertyCollector"),
    viewManager: ref("viewManager"),
    sessionManager: ref("sessionManager"),
    taskManager: ref("taskManager"),
    eventManager: ref("eventManager"),
    authorizationManager: ref("authorizationManager"),
  };
}

/** Rebuilds an error with every occurrence of the secret (raw and XML-escaped) masked. */
function scrub(e: unknown, secret: string): unknown {
  if (!secret || !(e instanceof Error)) return e;
  const variants = [secret];
  try {
    variants.push(xmlEscape(secret));
  } catch {
    // secret with a forbidden character: never sent, nothing to mask
  }
  let msg = e.message;
  for (const v of variants) msg = msg.replaceAll(v, "***");
  if (msg === e.message) return e;
  if (e instanceof VimFault) return new VimFault(e.fault, msg, e.privilegeId);
  return new Error(msg);
}

/**
 * vCenter session over a SOAP transport. Anti-lockout: an InvalidLogin sets authRefused, and from then on call and
 * login fail at once without any request until resetAuth. A NotAuthenticated triggers one login, shared by every
 * call that hits it at the same time, and one replay; a second NotAuthenticated propagates.
 */
export class VimSession {
  authRefused = false;
  private sc?: ServiceContent;
  private key = "";
  private loginInFlight?: Promise<void>;
  /** Incremented by every successful login: a call that started before it replays without logging in again. */
  private generation = 0;

  private readonly t: SoapTransport;
  private readonly creds: Credentials;

  constructor(t: SoapTransport, creds: Credentials) {
    this.t = t;
    this.creds = creds;
  }

  async serviceContent(): Promise<ServiceContent> {
    if (!this.sc) {
      const resp = await this.t.call(
        `<RetrieveServiceContent><_this type="ServiceInstance">ServiceInstance</_this></RetrieveServiceContent>`,
      );
      this.sc = parseServiceContent(resp);
    }
    return this.sc;
  }

  sessionKey(): string {
    return this.key;
  }

  resetAuth(): void {
    this.authRefused = false;
  }

  login(): Promise<void> {
    if (this.authRefused) return Promise.reject(new VimFault("InvalidLogin"));
    if (!this.loginInFlight) {
      this.loginInFlight = this.doLogin().finally(() => {
        this.loginInFlight = undefined;
      });
    }
    return this.loginInFlight;
  }

  private async doLogin(): Promise<void> {
    this.t.clearCookie();
    this.key = "";
    const sc = await this.serviceContent();
    const { username, password } = await this.creds();
    let resp: XmlNode;
    try {
      resp = await this.t.call(
        `<Login><_this type="SessionManager">${xmlEscape(sc.sessionManager)}</_this>` +
          `<userName>${xmlEscape(username)}</userName><password>${xmlEscape(password)}</password></Login>`,
      );
    } catch (e) {
      if (isFault(e, "InvalidLogin")) this.authRefused = true;
      throw scrub(e, password);
    }
    const rv = child(resp, "returnval");
    this.key = (rv ? text(rv, "key") : undefined)?.trim() ?? "";
    this.generation++;
  }

  async call(body: string): Promise<XmlNode> {
    if (this.authRefused) throw new VimFault("InvalidLogin");
    if (this.loginInFlight) await this.loginInFlight;
    const gen = this.generation;
    try {
      return await this.t.call(body);
    } catch (e) {
      if (isFault(e, "InvalidLogin")) this.authRefused = true;
      if (!isFault(e, "NotAuthenticated")) throw e;
    }
    if (this.generation === gen) await this.login();
    else if (this.loginInFlight) await this.loginInFlight;
    if (this.authRefused) throw new VimFault("InvalidLogin");
    try {
      return await this.t.call(body);
    } catch (e) {
      if (isFault(e, "InvalidLogin")) this.authRefused = true;
      throw e;
    }
  }

  /** Best effort: ends the session on the vCenter, then forgets cookie and key in any case. */
  async logout(): Promise<void> {
    try {
      if (this.key && this.sc) {
        await this.t.call(`<Logout><_this type="SessionManager">${xmlEscape(this.sc.sessionManager)}</_this></Logout>`);
      }
    } catch {
      // the session may already be gone
    } finally {
      this.t.clearCookie();
      this.key = "";
    }
  }
}
