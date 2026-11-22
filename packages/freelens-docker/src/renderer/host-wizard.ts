import { DEFAULT_AGENT_PORT, DEFAULT_DOCKER_COMMAND, isDockerCommandAllowed } from "../common/types";

import type { AuthMethod, ConnectionTest, HostConfig, HostDraft, HostMethod, HostState } from "../common/types";

/** What a connection test was run with; a result counts only while they are unchanged. */
export interface TestParams {
  address: string;
  port: number;
  username: string;
  auth: AuthMethod;
  dockerCommand: string;
  /** Key auth: the new key, or undefined for the key the host already has. */
  keyId?: string;
  /** Password auth: the typed password, or undefined for the password the host already has. */
  password?: string;
}

/** Fixed SSH user of the agent container. */
const AGENT_USER = "agent";
const DIRECT_PORT = 22;

/** Method of the draft; a host saved before the agent existed has none and is a dedicated-key host. */
export function wizardMethod(w: HostWizardState): HostMethod {
  return w.draft.method ?? "key";
}

/**
 * Decision state of the host wizard, plain data. The private key never appears here:
 * main keeps it and the wizard knows its key id only. A typed password stays here until
 * the wizard saves or closes, which clear it.
 */
export interface HostWizardState {
  /** Step to open the wizard at, 1-based: CONNECTION_STEP to review the fingerprint of a host. */
  step: number;
  /** True when editing: the host's stored secret is used unless a new one is given. */
  editing: boolean;
  /** Auth method the edited host was saved with: its stored secret is for that method only. */
  storedAuth?: AuthMethod;
  draft: HostDraft;
  /** Key generated or imported in this wizard, held by main. */
  keyId?: string;
  /** Password typed in this wizard; empty keeps the stored one of a password host. */
  password: string;
  test: { params: TestParams; result: ConnectionTest } | null;
  /** The user checked "J'ai vérifié cette empreinte" for the current test. */
  /**
   * The fingerprint the user checked "J'ai vérifié cette empreinte" for. Bound to the key, not to
   * one test: a retyped password or another user keeps it, a new address or port drops it.
   */
  confirmedFingerprint?: string;
}

/** Steps: method, host, access, connection, save. */
export const CONNECTION_STEP = 4;

export function initialWizard(host?: HostConfig, reviewFingerprint = false): HostWizardState {
  const draft: HostDraft = host
    ? {
        id: host.id,
        name: host.name,
        transport: host.transport,
        address: host.address,
        port: host.port,
        username: host.username,
        auth: host.auth,
        ...(host.method !== undefined ? { method: host.method } : {}),
        dockerCommand: host.dockerCommand,
      }
    : {
        name: "",
        transport: "ssh",
        address: "",
        port: DEFAULT_AGENT_PORT,
        username: AGENT_USER,
        auth: "key",
        method: "agent",
        dockerCommand: DEFAULT_DOCKER_COMMAND,
      };
  return {
    step: host && reviewFingerprint ? CONNECTION_STEP : 1,
    editing: host !== undefined,
    ...(host ? { storedAuth: host.auth } : {}),
    draft,
    password: "",
    test: null,
  };
}

export function draftComplete(d: HostDraft): boolean {
  return (
    d.name.trim() !== "" &&
    d.address.trim() !== "" &&
    d.username.trim() !== "" &&
    Number.isInteger(d.port) &&
    d.port >= 1 &&
    d.port <= 65535 &&
    isDockerCommandAllowed(d.dockerCommand) &&
    // Only legacy hosts may use sudo or another path; an agent host has a fixed user.
    ((d.method !== "direct" && d.method !== "agent") || d.dockerCommand === DEFAULT_DOCKER_COMMAND) &&
    (d.method !== "agent" || (d.username === AGENT_USER && d.auth === "key"))
  );
}

/** A credential for the draft's auth method: given in this wizard, or stored with the edited host. */
export function hasCredential(w: HostWizardState): boolean {
  const given = w.draft.auth === "password" ? w.password !== "" : w.keyId !== undefined;
  return given || w.storedAuth === w.draft.auth;
}

/** Also the secret arguments of hostsTest and hostsSave: only the one of the draft's auth method. */
export function testParams(w: HostWizardState): TestParams {
  const { address, port, username, auth, dockerCommand } = w.draft;
  const secret =
    auth === "password"
      ? w.password !== ""
        ? { password: w.password }
        : {}
      : w.keyId !== undefined
        ? { keyId: w.keyId }
        : {};
  return { address, port, username, auth, dockerCommand, ...secret };
}

function sameParams(a: TestParams, b: TestParams): boolean {
  return (
    a.address === b.address &&
    a.port === b.port &&
    a.username === b.username &&
    a.auth === b.auth &&
    a.dockerCommand === b.dockerCommand &&
    a.keyId === b.keyId &&
    a.password === b.password
  );
}

/** Drops the test once what it tested has changed, and the confirmed key once the host may be another. */
function revalidate(w: HostWizardState): HostWizardState {
  let next = w;
  const tested = w.test?.params;
  if (tested && (tested.address !== w.draft.address || tested.port !== w.draft.port)) {
    next = { ...next, confirmedFingerprint: undefined };
  }
  if (tested && !sameParams(tested, testParams(next))) next = { ...next, test: null };
  return next;
}

/** The fields a method fixes: direct and agent hosts run the plain command, an agent host is user agent with a key. */
function enforceMethod(d: HostDraft): HostDraft {
  if (d.method === "agent") return { ...d, dockerCommand: DEFAULT_DOCKER_COMMAND, username: AGENT_USER, auth: "key" };
  if (d.method === "direct") return { ...d, dockerCommand: DEFAULT_DOCKER_COMMAND };
  return d;
}

export function setDraft(w: HostWizardState, patch: Partial<Omit<HostDraft, "id">>): HostWizardState {
  return revalidate({ ...w, draft: enforceMethod({ ...w.draft, ...patch }) });
}

/**
 * Switches a new host between the two methods. The default port follows (22 direct, 2222 agent)
 * unless the user typed another; agent is key auth and drops any typed password, direct is
 * password auth. Whatever the test covered no longer holds, revalidate drops it.
 */
export function setMethod(w: HostWizardState, method: "direct" | "agent"): HostWizardState {
  const { port, username } = w.draft;
  const defaultPorts = [DEFAULT_AGENT_PORT, DIRECT_PORT];
  const next: Partial<HostDraft> = {
    method,
    port: defaultPorts.includes(port) ? (method === "agent" ? DEFAULT_AGENT_PORT : DIRECT_PORT) : port,
    auth: method === "agent" ? "key" : "password",
    username: method === "agent" ? AGENT_USER : username === AGENT_USER ? "" : username,
    dockerCommand: DEFAULT_DOCKER_COMMAND,
  };
  const cleared = method === "agent" ? { ...w, password: "" } : w;
  return setDraft(cleared, next);
}

export function setKey(w: HostWizardState, keyId: string): HostWizardState {
  return revalidate({ ...w, keyId });
}

/** Sets the typed password; the wizard sets it to "" once saved or closed. */
export function setPassword(w: HostWizardState, password: string): HostWizardState {
  return revalidate({ ...w, password });
}

/** Records a result for `params`; dropped when the draft or key changed while the test ran. */
export function recordTest(w: HostWizardState, params: TestParams, result: ConnectionTest): HostWizardState {
  if (!sameParams(params, testParams(w))) return w;
  return { ...w, test: { params, result } };
}

/** The successful test of the current parameters with a fingerprint, if any. */
function goodTest(w: HostWizardState): ConnectionTest | undefined {
  const r = w.test?.result;
  return r?.ok && r.fingerprint ? r : undefined;
}

export function needsTest(w: HostWizardState): boolean {
  return goodTest(w) === undefined;
}

/** A password test stopped before authenticating: its fingerprint awaits confirmation. */
function pendingFingerprint(w: HostWizardState): string | undefined {
  const r = w.test?.result;
  return r?.authPending && r.fingerprint ? r.fingerprint : undefined;
}

/** The fingerprint shown for confirmation: the one of a good test, or of a test awaiting it. */
function shownFingerprint(w: HostWizardState): string | undefined {
  return goodTest(w)?.fingerprint ?? pendingFingerprint(w);
}

/**
 * known_hosts compares one key type only, so a miss asks for confirmation, not an alarm. A password
 * test that stopped at the host key always asks: the password goes only to a confirmed key.
 */
export function needsConfirmation(w: HostWizardState): boolean {
  if (pendingFingerprint(w) !== undefined) return true;
  const r = goodTest(w);
  return r !== undefined && !r.knownHostsMatch;
}

/** The checkbox state: the fingerprint shown is the one confirmed. */
export function isConfirmed(w: HostWizardState): boolean {
  const fp = shownFingerprint(w);
  return fp !== undefined && fp === w.confirmedFingerprint;
}

export function confirmFingerprint(w: HostWizardState, confirmed: boolean): HostWizardState {
  const fp = shownFingerprint(w);
  return { ...w, confirmedFingerprint: confirmed && fp !== undefined ? fp : undefined };
}

/** The confirmed fingerprint to send with a password test (hostsTest's last argument). */
export function confirmedForTest(w: HostWizardState): string | undefined {
  return w.draft.auth === "password" ? w.confirmedFingerprint : undefined;
}

/** The fingerprint to pin with the host, or null while saving is not allowed. */
export function fingerprintToSave(w: HostWizardState): string | null {
  const r = goodTest(w);
  if (!r?.fingerprint) return null;
  return r.knownHostsMatch || r.fingerprint === w.confirmedFingerprint ? r.fingerprint : null;
}

export function canSave(w: HostWizardState): boolean {
  return draftComplete(w.draft) && hasCredential(w) && fingerprintToSave(w) !== null;
}

/** A host that the pool refused because its key differs from the pinned one (`HostKeyMismatchError`). */
export function isHostKeyMismatch(state: HostState | undefined): boolean {
  return state?.status === "down" && (state.error ?? "").includes("host key mismatch");
}
