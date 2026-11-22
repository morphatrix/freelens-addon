import { describe, expect, it } from "vitest";
import { hostKeyRotationCommands, hostSetupCommands, wizardCommands } from "./setup-snippet";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq9Z1n7bW0a3y0bUu1nK2t0n7kXJqQpS1o8wK0F6c4d freelens-docker";
const LINE = `restrict,command="docker system dial-stdio" ${KEY}`;

const SETUP = [
  "if id -u freelens >/dev/null 2>&1; then",
  "  echo 'User freelens already exists: nothing changed. To replace its key, use the key rotation commands.'",
  "else",
  "  useradd -m -s /bin/bash -G docker freelens && \\",
  "  passwd -l freelens && \\",
  "  install -d -m 700 -o freelens -g freelens /home/freelens/.ssh && \\",
  `  echo '${LINE}' > /home/freelens/.ssh/authorized_keys && \\`,
  "  chown freelens:freelens /home/freelens/.ssh/authorized_keys && \\",
  "  chmod 600 /home/freelens/.ssh/authorized_keys",
  "fi",
].join("\n");

const ROTATION = [
  "if grep -qF 'command=\"docker system dial-stdio\"' /home/freelens/.ssh/authorized_keys 2>/dev/null; then",
  `  echo '${LINE}' > /home/freelens/.ssh/authorized_keys && \\`,
  "  chown freelens:freelens /home/freelens/.ssh/authorized_keys && \\",
  "  chmod 600 /home/freelens/.ssh/authorized_keys",
  "else",
  "  echo 'No freelens-docker key in /home/freelens/.ssh/authorized_keys: nothing changed.'",
  "fi",
].join("\n");

const builders = [
  ["hostSetupCommands", hostSetupCommands],
  ["hostKeyRotationCommands", hostKeyRotationCommands],
] as const;

describe("hostSetupCommands", () => {
  it("prints one guarded block: a message for an existing user, else the six commands chained", () => {
    expect(hostSetupCommands("freelens", KEY)).toBe(SETUP);
  });
});

describe("hostKeyRotationCommands", () => {
  it("rewrites only the authorized_keys of a user that already holds a dial-stdio key", () => {
    expect(hostKeyRotationCommands("freelens", KEY)).toBe(ROTATION);
  });
});

describe("wizardCommands", () => {
  it("shows the setup block for a new host and the rotation block when editing one", () => {
    expect(wizardCommands(false, "freelens", KEY)).toBe(SETUP);
    expect(wizardCommands(true, "freelens", KEY)).toBe(ROTATION);
  });
});

describe.each(builders)("%s validation", (_name, build) => {
  it("never closes the shell it is pasted into", () => {
    expect(build("freelens", KEY)).not.toMatch(/\bexit\b/);
  });

  it("accepts a key without comment and the other supported types", () => {
    expect(() => build("freelens", "ssh-ed25519 AAAA")).not.toThrow();
    expect(() => build("_svc-1", "ecdsa-sha2-nistp256 AAAA+/= me@host")).not.toThrow();
    expect(() => build("freelens", "ssh-rsa AAAA")).not.toThrow();
  });

  it.each(["Freelens", "1abc", "free lens", "a;rm -rf /", "", "a$(id)", "a\nb"])("rejects the username %j", (u) => {
    expect(() => build(u, KEY)).toThrow("invalid username");
  });

  it.each(["root", "daemon", "bin", "sys", "sync", "nobody", "admin", "ubuntu", "debian", "pi"])(
    "refuses the reserved username %s",
    (u) => {
      expect(() => build(u, KEY)).toThrow("reserved username");
    },
  );

  it.each([
    ["a single quote", `${KEY}'; touch /tmp/x; echo '`],
    ["a newline", `${KEY}\nrm -rf /`],
    ["a trailing newline", `${KEY}\n`],
    ["an unknown type", "ssh-dss AAAA"],
    ["no blob", "ssh-ed25519"],
    ["a quote in the blob", "ssh-ed25519 AA'AA"],
    ["an empty key", ""],
  ])("rejects a public key with %s", (_label, key) => {
    expect(() => build("freelens", key)).toThrow("invalid public key");
  });
});
