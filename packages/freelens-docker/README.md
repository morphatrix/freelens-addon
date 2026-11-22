# freelens-docker

Freelens extension (API v2, Freelens 2.1.0) that lists Docker hosts reached over SSH: containers, details, live logs, exec terminal, start/stop/restart.

## Install

1. Build the package: `pnpm install && pnpm build && pnpm pack` produces `freelens-docker-0.1.5.tgz`.
2. In Freelens, open the Extensions page, then drag the `.tgz` file onto it, or paste its absolute path in the install field and click Install.
3. Updating: install a `.tgz` of a higher version the same way.

After installing or updating the extension, restart Freelens completely (quit and reopen) so the Docker entry appears in the Catalog; enabling alone loads the page but not the Catalog entry.

4. Pin the entry: open the Catalog, find the Docker entry, and pin it to the hotbar (right-click, Pin to hotbar). Clicking it opens the Docker page.

## Add a host

The Docker page shows "Aucun hôte Docker." until a host is added. Click "Ajouter un hôte" and follow the wizard:

1. Address, SSH port, username of the host, and the Docker command run for each channel (see [Docker command](#docker-command)).
2. Authentication:
   - Dedicated key (recommended): generate an ed25519 key, or import one without passphrase. The private key is stored through the Freelens credentials store (macOS Keychain), never in a file of the extension.
   - Password: see [Password authentication](#password-authentication).
3. Host preparation (key only): the wizard shows the commands below, with your public key. Paste them as root on the host.
4. Connection test and host key: compare the displayed fingerprint with the one of the host before confirming.

Changing the address, port, user, Docker command, authentication method or its secret requires a new connection test before saving, and saving closes every open connection of the host.

### Password authentication

The SSH user can log in with its password instead of a dedicated key. The password is sent to the main process of Freelens only for the connection test and the save, and stored through the Freelens credentials store (macOS Keychain) under its own entry; it is never written to `hosts.json`, never sent back to the renderer, never logged. When editing a password host, leaving the field empty keeps the stored password. The password is never sent to an unverified host key. The connection test first reads the host key without authenticating: for a new host, or a pinned host whose key changed, it shows the fingerprint and stops; once you check "J'ai vérifié cette empreinte", the test resumes and sends the password to that key only. A saved host connects only to its pinned key, checked before authentication. The password is tried with the `password` method, then answered to the hidden password prompts of `keyboard-interactive`, which many servers (Synology DSM among them) offer instead; other prompts get an empty answer. A refused password or key is reported as `authentification refusée`.

Isolation is weaker than with the dedicated key: a password gives a full shell on the account, where the key line in `authorized_keys` is restricted to `docker system dial-stdio`. Use it for hosts where installing a key is not possible, with an account dedicated to this use.

### Docker command

Each Docker channel runs one command on the host. The wizard offers:

- `docker system dial-stdio` (default): the user reaches the Docker socket itself, through the `docker` group.
- `sudo -n docker system dial-stdio`: for hosts whose Docker socket is root-only, with a sudoers rule that allows only this command (Synology DSM, below).
- Another command, accepted only when it matches `^(sudo -n )?(/[A-Za-z0-9._/-]+/)?docker system dial-stdio$`: optional `sudo -n `, then `docker` bare or by absolute path, e.g. `sudo -n /usr/local/bin/docker system dial-stdio`.

With a key restricted by `command="..."` in `authorized_keys`, sshd runs that forced command whatever the extension asks for: keep both the same.

### Host preparation

These commands target Debian, Ubuntu and similar hosts (`useradd`, a `docker` group, homes under `/home`). For Synology DSM, see [Synology DSM](#synology-dsm).

The commands for a user named `freelens`, with `<publicKey>` standing for the public key line (ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa). They create the user only when it does not exist yet, and stop at the first failing step:

```sh
if id -u freelens >/dev/null 2>&1; then
  echo 'User freelens already exists: nothing changed. To replace its key, use the key rotation commands.'
else
  useradd -m -s /bin/bash -G docker freelens && \
  passwd -l freelens && \
  install -d -m 700 -o freelens -g freelens /home/freelens/.ssh && \
  echo 'restrict,command="docker system dial-stdio" <publicKey>' > /home/freelens/.ssh/authorized_keys && \
  chown freelens:freelens /home/freelens/.ssh/authorized_keys && \
  chmod 600 /home/freelens/.ssh/authorized_keys
fi
```

When the key of an existing host is replaced (edit the host, then generate or import a key), the wizard shows instead commands that only rewrite the key of a user set up as above, and change nothing for any other account:

```sh
if grep -qF 'command="docker system dial-stdio"' /home/freelens/.ssh/authorized_keys 2>/dev/null; then
  echo 'restrict,command="docker system dial-stdio" <publicKey>' > /home/freelens/.ssh/authorized_keys && \
  chown freelens:freelens /home/freelens/.ssh/authorized_keys && \
  chmod 600 /home/freelens/.ssh/authorized_keys
else
  echo 'No freelens-docker key in /home/freelens/.ssh/authorized_keys: nothing changed.'
fi
```

The wizard refuses `root` and common system or default admin accounts (`daemon`, `bin`, `nobody`, `admin`, `ubuntu`, `debian`, `pi` and the like). Neither block uses `exit`, so pasting it never closes the root shell.

Membership of the `docker` group is root-equivalent on the host: anyone who can talk to the Docker socket can start a privileged container that mounts `/`. That is why the key is restricted: `restrict` disables forwarding, pty and agent, and `command="docker system dial-stdio"` makes the key able to run only the Docker stdio bridge, nothing else. Keep the key dedicated to this extension, and remove the user to revoke access.

### Synology DSM

On DSM the Docker socket of Container Manager is root-only, SSH logins are allowed to members of `administrators` only, and the server offers passwords through `keyboard-interactive`. A setup restricted to Docker, for a user named `freelens`:

1. In Control Panel, create the user `freelens` with a strong password and add it to `administrators`. Enable the SSH service (Terminal & SNMP) and the user home service (User & Group > Advanced).
2. As root (`sudo -i` from an administrator session), allow that user to run only the Docker stdio bridge as root, without password, and check the file:

   ```sh
   echo 'freelens ALL=(root) NOPASSWD: /usr/local/bin/docker system dial-stdio' > /etc/sudoers.d/freelens-docker && \
     chmod 440 /etc/sudoers.d/freelens-docker && \
     visudo -cf /etc/sudoers.d/freelens-docker
   ```

3. Key authentication (recommended): restrict the key to that command, with `<publicKey>` standing for the public key line from the wizard:

   ```sh
   install -d -m 700 -o freelens -g users /var/services/homes/freelens/.ssh && \
     echo 'restrict,command="sudo -n /usr/local/bin/docker system dial-stdio" <publicKey>' > /var/services/homes/freelens/.ssh/authorized_keys && \
     chown freelens:users /var/services/homes/freelens/.ssh/authorized_keys && \
     chmod 600 /var/services/homes/freelens/.ssh/authorized_keys && \
     chmod 755 /var/services/homes/freelens
   ```

   sshd refuses the key when the home directory is group or world writable, hence the last `chmod`.
4. In the wizard, choose the command "Autre" and enter `sudo -n /usr/local/bin/docker system dial-stdio`, the same as in sudoers and `authorized_keys` (sudo's `secure_path` may not contain `/usr/local/bin`). With password authentication, skip step 3: the account then keeps a full shell, and its rights in `administrators`.

A major DSM update may reset `/etc/sudoers.d`: the connection then fails with `sudo refusé : autorisez la commande Docker sans mot de passe (sudoers)`, and step 2 has to be done again.

## Memory shows n/a on a Raspberry Pi

When the memory cgroup is disabled (`cgroup_disable=memory` on the kernel command line, the default on Raspberry Pi OS), Docker reports no memory figures and the extension shows `n/a` instead of an error. To enable it, append to the single line of `/boot/firmware/cmdline.txt` (`/boot/cmdline.txt` on older releases), then reboot:

```text
cgroup_enable=memory cgroup_memory=1
```

## Limits of v1

- SSH transport only. A key is dedicated to the extension: generated (ed25519) or imported without passphrase. Password authentication is possible, with the weaker isolation described above.
- No ssh-agent (`SSH_AUTH_SOCK` is not used), no passphrase-protected keys, no ProxyJump or bastion, `~/.ssh/config` is not read.
- No native Docker API over TLS (port 2376), no Docker Swarm, Podman or Windows hosts.
- Read-mostly: no creation or deletion of containers, no management of compose stacks, images, volumes or networks as objects (they appear read-only in a container's details).
- No secret export: after reinstalling on another Mac, generate the keys again.
- The agent transport, for hosts without SSH or with restricted rights, is planned for v2.

## Development

```sh
pnpm install
pnpm type:check
pnpm test:unit
pnpm build
```

`pnpm test:integration` attaches to a Freelens dev instance (checkout of freelensapp/freelens started with `pnpm dev`, CDP on port 9223, or `FREELENS_CDP_URL`) and expects a profile without Docker hosts.

## License

MIT
