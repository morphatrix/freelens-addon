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
  /** Absent on a server that does not publish it: the file actions then fail, nothing else. */
  fileManager?: string;
  /** Absent on a server that does not publish them: the alarm and license views then fail, nothing else. */
  alarmManager?: string;
  licenseManager?: string;
}

export type Credentials = () => Promise<{ username: string; password: string }>;

/** Why a session refuses every login: refused is InvalidLogin, message is password-free. */
export interface LoginBlock {
  refused: boolean;
  message: string;
}

export interface VimSessionOptions {
  loginTimeoutMs?: number;
  /** The session starts blocked (a block persisted before a restart): no Login is sent until resetAuth. */
  blocked?: LoginBlock;
  /** Called each time the session gets blocked, so that the block can be persisted. Must not throw. */
  onBlocked?: (b: LoginBlock) => void;
}

/** Set when the call right after a login is still refused: the session cookie does not hold. */
export const SESSION_REFUSED = "session refusee apres login";

/** Login gets more time than the other calls: an AD identity source can be slow. */
export const LOGIN_TIMEOUT_MS = 60_000;

const MOREF = /^[A-Za-z0-9_.:-]{1,80}$/;

const isFault = (e: unknown, fault: string): e is VimFault => e instanceof VimFault && e.fault === fault;

function parseServiceContent(resp: XmlNode): ServiceContent {
  const rv = child(resp, "returnval");
  const ref = (name: string): string => {
    const v = (rv ? text(rv, name) : undefined)?.trim() ?? "";
    if (!MOREF.test(v)) throw new Error("reponse ServiceContent invalide");
    return v;
  };
  const optionalRef = (name: string): string | undefined => {
    const v = (rv ? text(rv, name) : undefined)?.trim();
    return v && MOREF.test(v) ? v : undefined;
  };
  const fileManager = optionalRef("fileManager");
  const alarmManager = optionalRef("alarmManager");
  const licenseManager = optionalRef("licenseManager");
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
    ...(fileManager ? { fileManager } : {}),
    ...(alarmManager ? { alarmManager } : {}),
    ...(licenseManager ? { licenseManager } : {}),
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
 * vCenter session over a SOAP transport. Anti-lockout: every Login request that does not succeed (InvalidLogin,
 * timeout, network error, any other fault) blocks every later login, automatic or not, until resetAuth: call and
 * login then fail at once without any request. InvalidLogin also sets authRefused (wrong credentials); any failure
 * sets loginBlocked and loginError. A NotAuthenticated triggers one login, shared by every call that hits it at the
 * same time, and one replay; a NotAuthenticated on that replay (the new session is not accepted: cookie stripped or
 * rejected) blocks the logins too, with SESSION_REFUSED, so that polling never turns into a login per request.
 */
export class VimSession {
  /** The last Login was refused with InvalidLogin. Implies loginBlocked. */
  authRefused = false;
  /** The last Login request failed in any way: no login is attempted until resetAuth. */
  loginBlocked = false;
  /** Message of the error that blocked the logins (no password, no cookie). */
  loginError?: string;
  private sc?: ServiceContent;
  private key = "";
  private loginInFlight?: Promise<void>;
  /** Incremented by every successful login: a call that started before it replays without logging in again. */
  private generation = 0;
  private readonly t: SoapTransport;
  private readonly creds: Credentials;
  private readonly loginTimeoutMs: number;
  private readonly onBlocked?: (b: LoginBlock) => void;

  constructor(t: SoapTransport, creds: Credentials, opts: VimSessionOptions = {}) {
    this.t = t;
    this.creds = creds;
    this.loginTimeoutMs = opts.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.onBlocked = opts.onBlocked;
    if (opts.blocked) {
      this.authRefused = opts.blocked.refused;
      this.loginBlocked = true;
      this.loginError = opts.blocked.message;
    }
  }

  /** Blocks every later login and reports it. */
  private block(refused: boolean, message: string): void {
    if (refused) this.authRefused = true;
    this.loginBlocked = true;
    this.loginError = message;
    try {
      this.onBlocked?.({ refused: this.authRefused, message });
    } catch {
      // reporting must never turn a block into another error
    }
  }

  private refuse(message: string): void {
    this.block(true, message);
  }

  /** The error that call and login reject with while blocked, or undefined. */
  private blocked(): VimFault | undefined {
    if (this.authRefused) return new VimFault("InvalidLogin");
    if (this.loginBlocked) {
      return new VimFault("LoginBlocked", `connexion bloquee apres un echec du login: ${this.loginError ?? "erreur"}`);
    }
    return undefined;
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

  /** Cookie header of the live session, for the transfer module only: no IPC returns it, no message contains it. */
  transferCookie(): string | undefined {
    return this.key ? this.t.cookieHeader?.() : undefined;
  }

  resetAuth(): void {
    this.authRefused = false;
    this.loginBlocked = false;
    this.loginError = undefined;
  }

  login(): Promise<void> {
    const b = this.blocked();
    if (b) return Promise.reject(b);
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
        { timeoutMs: this.loginTimeoutMs },
      );
    } catch (e) {
      // A fault other than InvalidLogin gets a fixed text: its faultstring may echo the password in a form the
      // scrub cannot find (control characters replaced, text cut at 300 characters).
      const err =
        e instanceof VimFault && e.fault !== "InvalidLogin"
          ? new VimFault(e.fault, `faute vCenter ${e.fault}`)
          : scrub(e, password);
      this.block(isFault(e, "InvalidLogin"), err instanceof Error ? err.message : "erreur");
      throw err;
    }
    const rv = child(resp, "returnval");
    this.key = (rv ? text(rv, "key") : undefined)?.trim() ?? "";
    this.generation++;
  }

  async call(body: string): Promise<XmlNode> {
    const b = this.blocked();
    if (b) throw b;
    if (this.loginInFlight) await this.loginInFlight;
    const gen = this.generation;
    try {
      return await this.t.call(body);
    } catch (e) {
      if (isFault(e, "InvalidLogin")) this.refuse(e.message);
      if (!isFault(e, "NotAuthenticated")) throw e;
    }
    if (this.generation === gen) await this.login();
    else if (this.loginInFlight) await this.loginInFlight;
    const b2 = this.blocked();
    if (b2) throw b2;
    try {
      return await this.t.call(body);
    } catch (e) {
      if (isFault(e, "InvalidLogin")) this.refuse(e.message);
      if (!isFault(e, "NotAuthenticated")) throw e;
    }
    // A login was done for this call and its session is refused at once: logging in again would only repeat it.
    this.block(false, SESSION_REFUSED);
    void this.logout();
    throw this.blocked();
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
