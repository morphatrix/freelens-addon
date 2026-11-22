import { DEFAULT_DOCKER_COMMAND } from "../common/types";

import type { ConnectionTest, HostConfig, HostDraft, HostState } from "../common/types";

/** What a connection test was run with; a result counts only while they are unchanged. */
export interface TestParams {
  address: string;
  port: number;
  username: string;
  /** The new key, or undefined for the key the host already has. */
  keyId?: string;
}

/**
 * Decision state of the host wizard, plain data. The private key never appears here:
 * main keeps it and the wizard knows its key id only.
 */
export interface HostWizardState {
  /** Step to open the wizard at, 1-based: 3 to review the fingerprint of a host. */
  step: number;
  /** True when editing: the host's stored key is used unless a new one is chosen. */
  editing: boolean;
  draft: HostDraft;
  /** Key generated or imported in this wizard, held by main. */
  keyId?: string;
  test: { params: TestParams; result: ConnectionTest } | null;
  /** The user checked "J'ai vérifié cette empreinte" for the current test. */
  confirmed: boolean;
}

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
        dockerCommand: host.dockerCommand,
      }
    : {
        name: "",
        transport: "ssh",
        address: "",
        port: 22,
        username: "freelens",
        auth: "key",
        dockerCommand: DEFAULT_DOCKER_COMMAND,
      };
  return { step: host && reviewFingerprint ? 3 : 1, editing: host !== undefined, draft, test: null, confirmed: false };
}

export function draftComplete(d: HostDraft): boolean {
  return (
    d.name.trim() !== "" &&
    d.address.trim() !== "" &&
    d.username.trim() !== "" &&
    Number.isInteger(d.port) &&
    d.port >= 1 &&
    d.port <= 65535
  );
}

export function hasKey(w: HostWizardState): boolean {
  return w.keyId !== undefined || w.editing;
}

export function testParams(w: HostWizardState): TestParams {
  const { address, port, username } = w.draft;
  return { address, port, username, ...(w.keyId !== undefined ? { keyId: w.keyId } : {}) };
}

function sameParams(a: TestParams, b: TestParams): boolean {
  return a.address === b.address && a.port === b.port && a.username === b.username && a.keyId === b.keyId;
}

/** Drops the test and its confirmation once what it tested has changed. */
function revalidate(w: HostWizardState): HostWizardState {
  if (w.test && !sameParams(w.test.params, testParams(w))) return { ...w, test: null, confirmed: false };
  return w;
}

export function setDraft(w: HostWizardState, patch: Partial<Omit<HostDraft, "id">>): HostWizardState {
  return revalidate({ ...w, draft: { ...w.draft, ...patch } });
}

export function setKey(w: HostWizardState, keyId: string): HostWizardState {
  return revalidate({ ...w, keyId });
}

/** Records a result for `params`; dropped when the draft or key changed while the test ran. */
export function recordTest(w: HostWizardState, params: TestParams, result: ConnectionTest): HostWizardState {
  if (!sameParams(params, testParams(w))) return w;
  return { ...w, test: { params, result }, confirmed: false };
}

/** The successful test of the current parameters with a fingerprint, if any. */
function goodTest(w: HostWizardState): ConnectionTest | undefined {
  const r = w.test?.result;
  return r?.ok && r.fingerprint ? r : undefined;
}

export function needsTest(w: HostWizardState): boolean {
  return goodTest(w) === undefined;
}

/** known_hosts compares one key type only, so a miss asks for confirmation, not an alarm. */
export function needsConfirmation(w: HostWizardState): boolean {
  const r = goodTest(w);
  return r !== undefined && !r.knownHostsMatch;
}

export function confirmFingerprint(w: HostWizardState, confirmed: boolean): HostWizardState {
  return { ...w, confirmed: confirmed && goodTest(w) !== undefined };
}

/** The fingerprint to pin with the host, or null while saving is not allowed. */
export function fingerprintToSave(w: HostWizardState): string | null {
  const r = goodTest(w);
  if (!r?.fingerprint) return null;
  return r.knownHostsMatch || w.confirmed ? r.fingerprint : null;
}

export function canSave(w: HostWizardState): boolean {
  return draftComplete(w.draft) && hasKey(w) && fingerprintToSave(w) !== null;
}

/** A host that the pool refused because its key differs from the pinned one (`HostKeyMismatchError`). */
export function isHostKeyMismatch(state: HostState | undefined): boolean {
  return state?.status === "down" && (state.error ?? "").includes("host key mismatch");
}
