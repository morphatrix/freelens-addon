import { yamlScalar } from "./compose-yaml";
import { DEFAULT_DOCKER_COMMAND } from "./types";

/** Forced command and restrictions written before the public key in the agent authorized_keys. */
export const AGENT_AUTHORIZED_PREFIX = `restrict,command="${DEFAULT_DOCKER_COMMAND}"`;

const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [A-Za-z0-9._@-]+)?$/;
const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const SOCKET = "/var/run/docker.sock";
const KEY_DIR = "/etc/ssh/keys";
const HOST_KEY = `${KEY_DIR}/ssh_host_ed25519_key`;
const SSHD_PORT = 2222;

const SSHD_CONFIG = [
  `Port ${SSHD_PORT}`,
  `HostKey ${HOST_KEY}`,
  "PasswordAuthentication no",
  "KbdInteractiveAuthentication no",
  "PermitRootLogin no",
  "PubkeyAuthentication yes",
  "AllowUsers agent",
  "AuthorizedKeysFile /home/agent/.ssh/authorized_keys",
  "UsePAM no",
  "AllowTcpForwarding no",
  "X11Forwarding no",
];

/**
 * Lines of /entrypoint.sh. They are passed to printf as arguments of `%s\n` inside single quotes, so
 * they hold no single quote, and every shell dollar is doubled because Compose interpolates the file.
 */
const ENTRYPOINT = [
  "#!/bin/sh",
  "set -e",
  `K=${HOST_KEY}`,
  `if [ ! -f "$$K" ]; then ssh-keygen -q -t ed25519 -N "" -f "$$K"; fi`,
  `G=$$(stat -c %g ${SOCKET})`,
  'N=$$(getent group "$$G" | cut -d: -f1 || true)',
  'if [ -z "$$N" ]; then addgroup -g "$$G" dockersock; N=dockersock; fi',
  'addgroup agent "$$N" 2>/dev/null || id -nG agent | grep -qw "$$N" || echo "agent: cannot join group $$N" >&2',
  "mkdir -p /home/agent/.ssh",
  `P="${AGENT_AUTHORIZED_PREFIX.replaceAll('"', '\\"')}"`,
  'echo "$$P $$AGENT_PUBKEY" > /home/agent/.ssh/authorized_keys',
  "chown -R agent:agent /home/agent/.ssh",
  "chmod 700 /home/agent/.ssh",
  "chmod 600 /home/agent/.ssh/authorized_keys",
  "exec /usr/sbin/sshd -D -e",
];

function printfLines(lines: string[], target: string): string {
  return `RUN printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")} > ${target}`;
}

function dockerfile(): string {
  return [
    "FROM alpine:3.22",
    "RUN apk add --no-cache openssh-server openssh-keygen docker-cli",
    // adduser -D leaves "!" in the password field, which makes sshd refuse key logins: "*" only blocks passwords.
    "RUN adduser -D -s /bin/sh agent && sed -i 's/^agent:!/agent:*/' /etc/shadow",
    `RUN mkdir -p ${KEY_DIR}`,
    printfLines(SSHD_CONFIG, "/etc/ssh/sshd_config"),
    printfLines(ENTRYPOINT, "/entrypoint.sh"),
    "RUN chmod 755 /entrypoint.sh",
    'ENTRYPOINT ["/entrypoint.sh"]',
  ].join("\n");
}

/** Compose file running the agent: sshd + docker-cli with the host Docker socket, key login only. */
export function agentCompose(opts: { port: number; publicKey: string; serviceName?: string }): string {
  const { port, publicKey } = opts;
  const name = opts.serviceName ?? "freelens-agent";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  if (!PUBLIC_KEY.test(publicKey)) throw new Error("Invalid public key: expected one ssh-ed25519 key");
  if (!SERVICE_NAME.test(name)) throw new Error("Invalid service name");
  const volume = `${name}-keys`;
  const build = dockerfile()
    .split("\n")
    .map((l) => `        ${l}`)
    .join("\n");
  return [
    "services:",
    `  ${name}:`,
    "    build:",
    "      dockerfile_inline: |",
    build,
    "    image: freelens-agent:local",
    "    ports:",
    `      - ${yamlScalar(`${port}:${SSHD_PORT}`)}`,
    "    environment:",
    `      AGENT_PUBKEY: ${yamlScalar(publicKey)}`,
    "    volumes:",
    `      - ${yamlScalar(`${SOCKET}:${SOCKET}`)}`,
    `      - ${yamlScalar(`${volume}:${KEY_DIR}`)}`,
    "    restart: unless-stopped",
    "volumes:",
    `  ${volume}:`,
    "",
  ].join("\n");
}
