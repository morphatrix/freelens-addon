import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_AUTHORIZED_PREFIX, agentCompose } from "./agent-compose";

const K = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl freelens@host";
const out = () => agentCompose({ port: 2222, publicKey: K });

describe("agentCompose", () => {
  it("uses the given port", () => {
    expect(agentCompose({ port: 2299, publicKey: K })).toContain('"2299:2222"');
  });

  it("rejects bad port", () => {
    for (const port of [0, 70000, 22.5]) expect(() => agentCompose({ port, publicKey: K })).toThrow();
  });

  it("rejects key with newline or quote", () => {
    for (const publicKey of [`${K}\nfoo`, `${K}"`, "ssh-rsa AAAA"]) {
      expect(() => agentCompose({ port: 2222, publicKey })).toThrow();
    }
  });

  it("rejects a bad service name", () => {
    expect(() => agentCompose({ port: 2222, publicKey: K, serviceName: "a\nb" })).toThrow();
  });

  it("embeds key once as AGENT_PUBKEY", () => {
    const s = out();
    expect(s.split(K).length - 1).toBe(1);
    expect(s).toContain(`AGENT_PUBKEY: ${K}`);
  });

  it("escapes shell dollars", () => {
    expect(out()).not.toMatch(/(?<!\$)\$(?!\$)/);
    expect(out()).toContain("$$K");
  });

  it("mounts socket and volume", () => {
    const s = out();
    expect(s).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(s).toContain("freelens-agent-keys:/etc/ssh/keys");
    expect(s).toContain("restart: unless-stopped");
    expect(s).toContain("dockerfile_inline");
  });

  it("sshd hardening", () => {
    const s = out();
    for (const l of [
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitRootLogin no",
      "AllowUsers agent",
      "HostKey /etc/ssh/keys/ssh_host_ed25519_key",
      "Port 2222",
    ]) {
      expect(s).toContain(l);
    }
  });

  it("unlocks the agent account for key login", () => {
    expect(out()).toContain("sed -i 's/^agent:!/agent:*/' /etc/shadow");
  });

  it("authorized prefix", () => {
    expect(AGENT_AUTHORIZED_PREFIX).toBe('restrict,command="docker system dial-stdio"');
    expect(out()).toContain('P="restrict,command=\\"docker system dial-stdio\\""');
    expect(out()).toContain('echo "$$P $$AGENT_PUBKEY" > /home/agent/.ssh/authorized_keys');
  });

  it("socket gid", () => {
    const s = out();
    expect(s).toContain("stat -c %g /var/run/docker.sock");
    expect(s).toContain(
      'addgroup agent "$$N" 2>/dev/null || id -nG agent | grep -qw "$$N" || echo "agent: cannot join group $$N" >&2',
    );
    expect(s).not.toContain("|| true' 'mkdir");
    expect(s).toContain('addgroup -g "$$G" dockersock');
  });

  it("installs openssh-keygen explicitly", () => {
    expect(out()).toContain("RUN apk add --no-cache openssh-server openssh-keygen docker-cli");
  });

  it("README example equals the generated compose", () => {
    const readme = readFileSync(resolve(__dirname, "../../README.md"), "utf8");
    const block = /```yaml\n(services:[\s\S]*?)```/.exec(readme)![1]!;
    expect(block.replace("ssh-ed25519 <publicKey>", K)).toBe(out());
  });

  it("host keys generated once", () => {
    const s = out();
    expect(s.split("ssh-keygen -q").length - 1).toBe(1);
    expect(s).toContain('if [ ! -f "$$K" ]; then ssh-keygen');
  });
});
