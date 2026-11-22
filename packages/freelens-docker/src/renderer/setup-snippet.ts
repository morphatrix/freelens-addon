const USERNAME = /^[a-z_][a-z0-9_-]*$/;
// One line, no quote (without the `m` flag `$` is the end of the string): the key is pasted into a root shell inside single quotes.
const PUBLIC_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+( [^'\n]*)?$/;
/** System and default admin accounts: a snippet for them could lock out whoever pastes it. */
const RESERVED = new Set([
  "root",
  "daemon",
  "bin",
  "sys",
  "sync",
  "games",
  "man",
  "lp",
  "mail",
  "news",
  "uucp",
  "proxy",
  "www-data",
  "backup",
  "list",
  "irc",
  "nobody",
  "sshd",
  "docker",
  "admin",
  "ubuntu",
  "debian",
  "pi",
]);
const DIAL_STDIO = 'command="docker system dial-stdio"';

function validate(username: string, publicKey: string): void {
  if (!USERNAME.test(username)) throw new Error("invalid username");
  if (RESERVED.has(username)) throw new Error("reserved username");
  if (!PUBLIC_KEY.test(publicKey)) throw new Error("invalid public key");
}

/** Writes the restricted key line, then owner and mode; each step runs only if the previous one succeeded. */
function writeKey(u: string, publicKey: string): string[] {
  return [
    `echo 'restrict,${DIAL_STDIO} ${publicKey}' > /home/${u}/.ssh/authorized_keys`,
    `chown ${u}:${u} /home/${u}/.ssh/authorized_keys`,
    `chmod 600 /home/${u}/.ssh/authorized_keys`,
  ];
}

const chain = (commands: string[]) => commands.map((c) => `  ${c}`).join(" && \\\n");

/**
 * Commands to paste as root on the host: a locked user in `docker` whose key may only run
 * `docker system dial-stdio`. An existing user is left untouched; no `exit`, which would close the
 * root shell it is pasted into.
 */
export function hostSetupCommands(username: string, publicKey: string): string {
  validate(username, publicKey);
  const u = username;
  return [
    `if id -u ${u} >/dev/null 2>&1; then`,
    `  echo 'User ${u} already exists: nothing changed. To replace its key, use the key rotation commands.'`,
    "else",
    chain([
      `useradd -m -s /bin/bash -G docker ${u}`,
      `passwd -l ${u}`,
      `install -d -m 700 -o ${u} -g ${u} /home/${u}/.ssh`,
      ...writeKey(u, publicKey),
    ]),
    "fi",
  ].join("\n");
}

/** Commands to replace the key of a user set up by hostSetupCommands; any other account is left untouched. */
export function hostKeyRotationCommands(username: string, publicKey: string): string {
  validate(username, publicKey);
  const u = username;
  return [
    `if grep -qF '${DIAL_STDIO}' /home/${u}/.ssh/authorized_keys 2>/dev/null; then`,
    chain(writeKey(u, publicKey)),
    "else",
    `  echo 'No freelens-docker key in /home/${u}/.ssh/authorized_keys: nothing changed.'`,
    "fi",
  ].join("\n");
}

/** The block the host wizard shows for a new key: setup for a new host, rotation for an edited one. */
export function wizardCommands(editing: boolean, username: string, publicKey: string): string {
  return editing ? hostKeyRotationCommands(username, publicKey) : hostSetupCommands(username, publicKey);
}
