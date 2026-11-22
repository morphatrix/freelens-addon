import { describe, expect, it } from "vitest";
import { hostSetupCommands } from "./setup-snippet";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq9Z1n7bW0a3y0bUu1nK2t0n7kXJqQpS1o8wK0F6c4d freelens-docker";

describe("hostSetupCommands", () => {
  it("prints the exact root commands for freelens and a fixed key", () => {
    expect(hostSetupCommands("freelens", KEY)).toBe(
      [
        "useradd -m -s /bin/bash -G docker freelens",
        "passwd -l freelens",
        "install -d -m 700 -o freelens -g freelens /home/freelens/.ssh",
        `echo 'restrict,command="docker system dial-stdio" ${KEY}' > /home/freelens/.ssh/authorized_keys`,
        "chown freelens:freelens /home/freelens/.ssh/authorized_keys",
        "chmod 600 /home/freelens/.ssh/authorized_keys",
      ].join("\n"),
    );
  });

  it("accepts a key without comment and the other supported types", () => {
    expect(() => hostSetupCommands("freelens", "ssh-ed25519 AAAA")).not.toThrow();
    expect(() => hostSetupCommands("_svc-1", "ecdsa-sha2-nistp256 AAAA+/= me@host")).not.toThrow();
    expect(() => hostSetupCommands("freelens", "ssh-rsa AAAA")).not.toThrow();
  });

  it.each(["Freelens", "1abc", "free lens", "a;rm -rf /", "", "a$(id)", "a\nb"])(
    "rejects the username %j",
    (username) => {
      expect(() => hostSetupCommands(username, KEY)).toThrow("invalid username");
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
    expect(() => hostSetupCommands("freelens", key)).toThrow("invalid public key");
  });
});
