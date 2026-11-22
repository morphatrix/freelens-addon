const USERNAME = /^[a-z_][a-z0-9_-]*$/;
// One line, no quote (without the `m` flag `$` is the end of the string): the key is pasted into a root shell inside single quotes.
const PUBLIC_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+( [^'\n]*)?$/;

/** Commands to paste as root on the host: a locked user in `docker` whose key may only run `docker system dial-stdio`. */
export function hostSetupCommands(username: string, publicKey: string): string {
  if (!USERNAME.test(username)) throw new Error("invalid username");
  if (!PUBLIC_KEY.test(publicKey)) throw new Error("invalid public key");
  const u = username;
  return [
    `useradd -m -s /bin/bash -G docker ${u}`,
    `passwd -l ${u}`,
    `install -d -m 700 -o ${u} -g ${u} /home/${u}/.ssh`,
    `echo 'restrict,command="docker system dial-stdio" ${publicKey}' > /home/${u}/.ssh/authorized_keys`,
    `chown ${u}:${u} /home/${u}/.ssh/authorized_keys`,
    `chmod 600 /home/${u}/.ssh/authorized_keys`,
  ].join("\n");
}
