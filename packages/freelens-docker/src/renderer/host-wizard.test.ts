import { describe, expect, it } from "vitest";
import { DEFAULT_DOCKER_COMMAND } from "../common/types";
import {
  canSave,
  confirmedForTest,
  confirmFingerprint,
  draftComplete,
  fingerprintToSave,
  hasCredential,
  initialWizard,
  isConfirmed,
  isHostKeyMismatch,
  needsConfirmation,
  needsTest,
  recordTest,
  setDraft,
  setKey,
  setMethod,
  setPassword,
  testParams,
  wizardMethod,
} from "./host-wizard";

import type { ConnectionTest, HostConfig } from "../common/types";

const host: HostConfig = {
  id: "h1",
  name: "eventhorizon",
  transport: "ssh",
  address: "10.0.0.5",
  port: 22,
  username: "freelens",
  auth: "key",
  dockerCommand: "docker system dial-stdio",
  hostKeyFingerprint: "SHA256:old",
};

const ok = (over: Partial<ConnectionTest> = {}): ConnectionTest => ({
  ok: true,
  fingerprint: "SHA256:new",
  knownHostsMatch: false,
  dockerVersion: "27.0.1",
  ...over,
});

/** A new host on the legacy key method, to exercise the generic state machine with port 22 and user freelens. */
const legacyNew = () => setDraft(initialWizard(), { port: 22, username: "freelens", method: "key" });

/** A wizard whose current parameters were tested with `result`. */
function tested(w: ReturnType<typeof initialWizard>, result: ConnectionTest) {
  return recordTest(w, testParams(w), result);
}

describe("initialWizard", () => {
  it("new host defaults to agent", () => {
    const w = initialWizard();
    expect(w.draft).toEqual({
      name: "",
      transport: "ssh",
      address: "",
      port: 2222,
      username: "agent",
      auth: "key",
      method: "agent",
      dockerCommand: "docker system dial-stdio",
    });
    expect(wizardMethod(w)).toBe("agent");
    expect(w.step).toBe(1);
    expect(hasCredential(w)).toBe(false);
    expect(w.password).toBe("");
  });

  it("edits a host with its id and keeps its key", () => {
    const w = initialWizard(host);
    expect(w.draft).toEqual({
      id: "h1",
      name: "eventhorizon",
      transport: "ssh",
      address: "10.0.0.5",
      port: 22,
      username: "freelens",
      auth: "key",
      dockerCommand: "docker system dial-stdio",
    });
    expect(hasCredential(w)).toBe(true);
    expect(w.step).toBe(1);
  });

  it("opens the review of the fingerprint at the connection step", () => {
    expect(initialWizard(host, true).step).toBe(4);
  });
});

describe("methods", () => {
  const named = (w: ReturnType<typeof initialWizard>) => setDraft(w, { name: "a", address: "10.0.0.5" });

  it("setMethod direct: port 22, password auth, default command, retest required", () => {
    const base = setKey(tested(setKey(named(initialWizard()), "k1"), ok({ knownHostsMatch: true })), "k1");
    const w = setMethod(base, "direct");
    expect(w.draft).toMatchObject({
      method: "direct",
      port: 22,
      auth: "password",
      dockerCommand: DEFAULT_DOCKER_COMMAND,
    });
    expect(wizardMethod(w)).toBe("direct");
    expect(needsTest(w)).toBe(true);
    expect(w.draft.username).not.toBe("agent");
  });

  it("setMethod agent: port 2222, key auth, user agent, password cleared", () => {
    let w = setMethod(initialWizard(), "direct");
    w = setPassword(setDraft(w, { username: "bob" }), "s3cret");
    const back = setMethod(w, "agent");
    expect(back.draft).toMatchObject({ method: "agent", port: 2222, auth: "key", username: "agent" });
    expect(back.password).toBe("");
    expect(back.draft.dockerCommand).toBe(DEFAULT_DOCKER_COMMAND);
  });

  it("keeps a custom port when the method changes", () => {
    const w = setDraft(initialWizard(), { port: 2299 });
    expect(setMethod(w, "direct").draft.port).toBe(2299);
    expect(setMethod(setMethod(w, "direct"), "agent").draft.port).toBe(2299);
  });

  it("legacy key host: method key, fields unchanged, savable without changing method", () => {
    const sudo = { ...host, dockerCommand: "sudo -n /usr/local/bin/docker system dial-stdio" };
    const w = initialWizard(sudo, true);
    expect(wizardMethod(w)).toBe("key");
    expect(w.draft).not.toHaveProperty("method");
    expect(w.draft).toMatchObject({ username: "freelens", port: 22, dockerCommand: sudo.dockerCommand });
    expect(draftComplete(w.draft)).toBe(true);
    expect(canSave(confirmFingerprint(tested(w, ok()), true))).toBe(true);
  });

  it("an edited direct or agent host keeps its method", () => {
    expect(wizardMethod(initialWizard({ ...host, method: "agent", username: "agent" }))).toBe("agent");
    expect(wizardMethod(initialWizard({ ...host, method: "direct", auth: "password" }))).toBe("direct");
  });

  it("new hosts never sudo: no wizard path gives direct or agent another command", () => {
    const sudo = "sudo -n docker system dial-stdio";
    for (const method of ["direct", "agent"] as const) {
      const w = setDraft(setMethod(initialWizard(), method), { dockerCommand: sudo });
      expect(w.draft.dockerCommand).toBe(DEFAULT_DOCKER_COMMAND);
      expect(draftComplete({ ...w.draft, dockerCommand: sudo })).toBe(false);
    }
  });

  it("an agent host is complete only with user agent", () => {
    const w = named(initialWizard());
    expect(draftComplete(w.draft)).toBe(true);
    expect(draftComplete({ ...w.draft, username: "root" })).toBe(false);
  });
});

describe("draftComplete", () => {
  it("requires name, address, user and a valid port", () => {
    const w = legacyNew();
    expect(draftComplete(w.draft)).toBe(false);
    const full = setDraft(w, { name: "a", address: "b" }).draft;
    expect(draftComplete(full)).toBe(true);
    expect(draftComplete({ ...full, port: 0 })).toBe(false);
    expect(draftComplete({ ...full, port: 65536 })).toBe(false);
    expect(draftComplete({ ...full, port: 22.5 })).toBe(false);
    expect(draftComplete({ ...full, username: " " })).toBe(false);
    expect(draftComplete({ ...full, dockerCommand: "sudo -n /usr/local/bin/docker system dial-stdio" })).toBe(true);
    expect(draftComplete({ ...full, dockerCommand: "docker system dial-stdio; id" })).toBe(false);
    expect(draftComplete({ ...full, dockerCommand: "" })).toBe(false);
  });
});

describe("save decision", () => {
  const fresh = () => setKey(setDraft(legacyNew(), { name: "a", address: "10.0.0.5" }), "k1");

  it("cannot save before a test", () => {
    expect(canSave(fresh())).toBe(false);
    expect(needsTest(fresh())).toBe(true);
    // Editing too: the pinned fingerprint is not reused without a test.
    expect(canSave(initialWizard(host))).toBe(false);
  });

  it("saves the tested fingerprint when known_hosts has it", () => {
    const w = tested(fresh(), ok({ knownHostsMatch: true }));
    expect(needsConfirmation(w)).toBe(false);
    expect(canSave(w)).toBe(true);
    expect(fingerprintToSave(w)).toBe("SHA256:new");
  });

  it("requires the explicit confirmation when known_hosts does not have it", () => {
    let w = tested(fresh(), ok());
    expect(needsConfirmation(w)).toBe(true);
    expect(canSave(w)).toBe(false);
    w = confirmFingerprint(w, true);
    expect(canSave(w)).toBe(true);
    expect(fingerprintToSave(w)).toBe("SHA256:new");
    expect(canSave(confirmFingerprint(w, false))).toBe(false);
  });

  it("cannot save after a failed test, even with a fingerprint", () => {
    const w = confirmFingerprint(tested(fresh(), ok({ ok: false, error: "permission denied" })), true);
    expect(canSave(w)).toBe(false);
    expect(needsConfirmation(w)).toBe(false);
  });

  it("cannot save without a fingerprint (failure before key exchange)", () => {
    const w = tested(fresh(), { ok: false, knownHostsMatch: false, error: "ECONNREFUSED" });
    expect(needsConfirmation(w)).toBe(false);
    expect(canSave(w)).toBe(false);
    expect(fingerprintToSave(w)).toBeNull();
  });

  it.each([
    ["the address", { address: "10.0.0.6" }],
    ["the port", { port: 2222 }],
    ["the user", { username: "other" }],
    ["the docker command", { dockerCommand: "sudo -n docker system dial-stdio" }],
    ["the auth method", { auth: "password" as const }],
  ])("changing %s invalidates the test and the confirmation", (_label, patch) => {
    const w = confirmFingerprint(tested(fresh(), ok()), true);
    const changed = setDraft(w, patch);
    expect(needsTest(changed)).toBe(true);
    expect(canSave(changed)).toBe(false);
  });

  it.each([
    ["the address", { address: "10.0.0.6" }],
    ["the port", { port: 2222 }],
  ])("changing %s drops the confirmed fingerprint", (_label, patch) => {
    const w = confirmFingerprint(tested(fresh(), ok()), true);
    expect(w.confirmedFingerprint).toBe("SHA256:new");
    expect(setDraft(w, patch).confirmedFingerprint).toBeUndefined();
  });

  it("changing the user keeps the confirmed fingerprint, valid again for a test presenting the same key", () => {
    const w = setDraft(confirmFingerprint(tested(fresh(), ok()), true), { username: "other" });
    expect(w.confirmedFingerprint).toBe("SHA256:new");
    expect(canSave(tested(w, ok()))).toBe(true);
  });

  it("changing the name keeps the test", () => {
    const w = confirmFingerprint(tested(fresh(), ok()), true);
    expect(canSave(setDraft(w, { name: "renamed" }))).toBe(true);
  });

  it("a new key invalidates the test", () => {
    const w = tested(fresh(), ok({ knownHostsMatch: true }));
    expect(canSave(setKey(w, "k2"))).toBe(false);
  });

  it("ignores a test result for parameters that changed while it ran", () => {
    const w = fresh();
    const params = testParams(w);
    const moved = setDraft(w, { address: "10.0.0.9" });
    const after = recordTest(moved, params, ok({ knownHostsMatch: true }));
    expect(after.test).toBeNull();
    expect(canSave(after)).toBe(false);
  });

  it("a new test clears the previous confirmation", () => {
    const w = confirmFingerprint(tested(fresh(), ok()), true);
    const other = tested(w, ok({ fingerprint: "SHA256:other" }));
    expect(needsConfirmation(other)).toBe(true);
    expect(canSave(other)).toBe(false);
  });

  it("edits with the existing key: the test runs without key id and the fingerprint comes from it", () => {
    const w = initialWizard(host, true);
    expect(testParams(w).keyId).toBeUndefined();
    const t = confirmFingerprint(tested(w, ok()), true);
    expect(fingerprintToSave(t)).toBe("SHA256:new");
  });

  it("cannot confirm without a current test", () => {
    expect(confirmFingerprint(fresh(), true).confirmedFingerprint).toBeUndefined();
  });
});

describe("password auth", () => {
  const pwHost: HostConfig = { ...host, auth: "password", dockerCommand: "sudo -n docker system dial-stdio" };
  const fresh = () => setDraft(setDraft(legacyNew(), { name: "a", address: "10.0.0.5" }), { auth: "password" });

  it("a new password host needs a typed password", () => {
    const w = fresh();
    expect(hasCredential(w)).toBe(false);
    expect(hasCredential(setPassword(w, "s3cret"))).toBe(true);
  });

  it("tests with the typed password and not with a key chosen before", () => {
    const w = setPassword(setKey(fresh(), "k1"), "s3cret");
    expect(testParams(w)).toEqual({
      address: "10.0.0.5",
      port: 22,
      username: "freelens",
      auth: "password",
      dockerCommand: "docker system dial-stdio",
      password: "s3cret",
    });
  });

  it("a key host tests with its key and never sends the password", () => {
    const w = setDraft(setPassword(setKey(fresh(), "k1"), "s3cret"), { auth: "key" });
    expect(testParams(w)).toMatchObject({ auth: "key", keyId: "k1" });
    expect(testParams(w)).not.toHaveProperty("password");
  });

  it("changing the password invalidates the test", () => {
    const w = confirmFingerprint(tested(setPassword(fresh(), "s3cret"), ok()), true);
    expect(canSave(w)).toBe(true);
    const changed = setPassword(w, "other");
    expect(needsTest(changed)).toBe(true);
    expect(canSave(changed)).toBe(false);
  });

  it("editing a password host keeps the stored password while the field is empty", () => {
    const w = initialWizard(pwHost);
    expect(w.storedAuth).toBe("password");
    expect(hasCredential(w)).toBe(true);
    expect(testParams(w)).not.toHaveProperty("password");
    expect(canSave(confirmFingerprint(tested(w, ok()), true))).toBe(true);
  });

  it("switching an edited key host to password requires a password, and back to key a new key", () => {
    const toPassword = setDraft(initialWizard(host), { auth: "password" });
    expect(hasCredential(toPassword)).toBe(false);
    expect(hasCredential(setPassword(toPassword, "s3cret"))).toBe(true);
    const toKey = setDraft(initialWizard(pwHost), { auth: "key" });
    expect(hasCredential(toKey)).toBe(false);
    expect(hasCredential(setKey(toKey, "k1"))).toBe(true);
  });

  it("a test that did not authenticate asks to confirm the fingerprint before the password is sent", () => {
    const w = setPassword(fresh(), "s3cret");
    const pending = tested(w, { ok: false, fingerprint: "SHA256:new", knownHostsMatch: true, authPending: true });
    expect(needsConfirmation(pending)).toBe(true);
    expect(needsTest(pending)).toBe(true);
    expect(canSave(confirmFingerprint(pending, true))).toBe(false);
    expect(confirmedForTest(pending)).toBeUndefined();
    const confirmed = confirmFingerprint(pending, true);
    expect(confirmedForTest(confirmed)).toBe("SHA256:new");
    // The second test authenticates against that key: no second confirmation.
    const done = tested(confirmed, ok());
    expect(isConfirmed(done)).toBe(true);
    expect(canSave(done)).toBe(true);
    expect(fingerprintToSave(done)).toBe("SHA256:new");
  });

  it("a pinned key mismatch shows the new fingerprint for confirmation", () => {
    const w = initialWizard(pwHost, true);
    const mismatch = tested(w, {
      ok: false,
      fingerprint: "SHA256:new",
      knownHostsMatch: false,
      authPending: true,
      error: "host key mismatch: expected SHA256:old, got SHA256:new",
    });
    expect(needsConfirmation(mismatch)).toBe(true);
    expect(confirmedForTest(confirmFingerprint(mismatch, true))).toBe("SHA256:new");
  });

  it("retyping the password keeps the confirmed fingerprint", () => {
    const pending = tested(setPassword(fresh(), "typo"), {
      ok: false,
      fingerprint: "SHA256:new",
      knownHostsMatch: false,
      authPending: true,
    });
    const retyped = setPassword(confirmFingerprint(pending, true), "s3cret");
    expect(retyped.test).toBeNull();
    expect(confirmedForTest(retyped)).toBe("SHA256:new");
  });

  it("a key host sends no confirmed fingerprint", () => {
    const w = confirmFingerprint(tested(setKey(setDraft(fresh(), { auth: "key" }), "k1"), ok()), true);
    expect(confirmedForTest(w)).toBeUndefined();
  });

  it("cannot save without the credential, even with a good test", () => {
    const w = confirmFingerprint(tested(fresh(), ok()), true);
    expect(canSave(w)).toBe(false);
  });
});

describe("isHostKeyMismatch", () => {
  const down = (error?: string) => ({ hostId: "h1", status: "down" as const, error, running: 0, total: 0 });

  it("matches a down host with the pool's mismatch error", () => {
    expect(isHostKeyMismatch(down("host key mismatch: expected SHA256:a, got SHA256:b"))).toBe(true);
  });

  it("ignores other errors and states", () => {
    expect(isHostKeyMismatch(down("ECONNREFUSED"))).toBe(false);
    expect(isHostKeyMismatch(down())).toBe(false);
    expect(isHostKeyMismatch({ ...down("host key mismatch: x"), status: "up" })).toBe(false);
    expect(isHostKeyMismatch(undefined)).toBe(false);
  });
});
