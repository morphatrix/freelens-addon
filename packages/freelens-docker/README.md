# freelens-docker

Freelens extension (API v2, Freelens 2.1.0) that lists Docker hosts reached over SSH: containers, details, live logs, exec terminal, start/stop/restart.

## Install

1. Download `freelens-docker-0.1.8.tgz` from the [`freelens-docker-v0.1.8` release](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-docker-v0.1.8), or build it: `pnpm install && pnpm build && pnpm pack`.
2. In Freelens, open the Extensions page, then drag the `.tgz` file onto it, or paste its absolute path in the install field and click Install.
3. Updating: install a `.tgz` of a higher version the same way.

After installing or updating the extension, restart Freelens completely (quit and reopen) so the Docker entry appears in the Catalog; enabling alone loads the page but not the Catalog entry.

4. Pin the entry: open the Catalog, find the Docker entry, and pin it to the hotbar (right-click, Pin to hotbar). Clicking it opens the Docker page.

## Add a host

The Docker page shows "Aucun hôte Docker." until a host is added. Click "Ajouter un hôte" and follow the wizard. The first step picks the method; it cannot be changed on an existing host.

### Method: agent (recommended)

A small container on the host runs an SSH server restricted to `docker system dial-stdio`; the extension connects to it as user `agent` (fixed) with a dedicated ed25519 key. Nothing is created on the host system itself and no sudo rule is needed, so it suits Synology DSM and other hosts where the Docker socket is root-only.

Prerequisites: Docker (or Container Manager) on the host, a free TCP port (2222 by default).

1. Wizard: name, address, agent port (2222). Generate the key: the private key stays in the main process of Freelens and goes to the Freelens credentials store (macOS Keychain) on save; only the public key is placed in the compose file.
2. The wizard shows the compose file for that key and port. Paste it in Container Manager (Projet), Portainer (Stack), or save it as `compose.yaml` on the host and run `docker compose up -d --build`. Example, with `<publicKey>` standing for the generated public key:

```yaml
services:
  freelens-agent:
    build:
      dockerfile_inline: |
        FROM alpine:3.22
        RUN apk add --no-cache openssh-server openssh-keygen docker-cli
        RUN adduser -D -s /bin/sh agent && sed -i 's/^agent:!/agent:*/' /etc/shadow
        RUN mkdir -p /etc/ssh/keys
        RUN printf '%s\n' 'Port 2222' 'HostKey /etc/ssh/keys/ssh_host_ed25519_key' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'PermitRootLogin no' 'PubkeyAuthentication yes' 'AllowUsers agent' 'AuthorizedKeysFile /home/agent/.ssh/authorized_keys' 'UsePAM no' 'AllowTcpForwarding no' 'X11Forwarding no' > /etc/ssh/sshd_config
        RUN printf '%s\n' '#!/bin/sh' 'set -e' 'K=/etc/ssh/keys/ssh_host_ed25519_key' 'if [ ! -f "$$K" ]; then ssh-keygen -q -t ed25519 -N "" -f "$$K"; fi' 'G=$$(stat -c %g /var/run/docker.sock)' 'N=$$(getent group "$$G" | cut -d: -f1 || true)' 'if [ -z "$$N" ]; then addgroup -g "$$G" dockersock; N=dockersock; fi' 'addgroup agent "$$N" 2>/dev/null || id -nG agent | grep -qw "$$N" || echo "agent: cannot join group $$N" >&2' 'mkdir -p /home/agent/.ssh' 'P="restrict,command=\"docker system dial-stdio\""' 'echo "$$P $$AGENT_PUBKEY" > /home/agent/.ssh/authorized_keys' 'chown -R agent:agent /home/agent/.ssh' 'chmod 700 /home/agent/.ssh' 'chmod 600 /home/agent/.ssh/authorized_keys' 'exec /usr/sbin/sshd -D -e' > /entrypoint.sh
        RUN chmod 755 /entrypoint.sh
        ENTRYPOINT ["/entrypoint.sh"]
    image: freelens-agent:local
    ports:
      - "2222:2222"
    environment:
      AGENT_PUBKEY: ssh-ed25519 <publicKey>
    volumes:
      - "/var/run/docker.sock:/var/run/docker.sock"
      - "freelens-agent-keys:/etc/ssh/keys"
    restart: unless-stopped
volumes:
  freelens-agent-keys:
```

3. Test the connection and compare the displayed fingerprint with the one of the agent (`ssh-keygen -lf /etc/ssh/keys/ssh_host_ed25519_key.pub` inside the container) before confirming. The host key lives in the `freelens-agent-keys` volume and survives updates.

The agent mounts the Docker socket: reaching it is root-equivalent on the host, which is why the key is restricted (`restrict,command="docker system dial-stdio"`) and sshd allows only user `agent`, with no password, no forwarding.

Updating the agent: `docker compose build --pull && docker compose up -d` in the project directory (or rebuild the project/stack from Container Manager or Portainer). Rotating the key: generate a new key when editing the host, redeploy the new compose file.

### Method: direct connection

The extension connects as an existing SSH user with its password. Wizard: name, address, SSH port (22), user, password (see [Password authentication](#password-authentication)). The account must be a member of the `docker` group on the host (root-equivalent, and the password gives a full shell): prefer the agent. The Docker command is always `docker system dial-stdio`.

### Hosts added before 0.1.6

Hosts saved before the methods existed are shown as "Clé dédiée (existant)" and keep their user, key or password and Docker command as stored, including `sudo -n /usr/local/bin/docker system dial-stdio`; see [Docker command](#docker-command), [Host preparation](#host-preparation) and [Synology DSM](#synology-dsm), which now apply to these hosts only. New hosts never use sudo.

Migrating a Synology host to the agent: add it again with the agent method, check it works, delete the old host entry, then on the NAS you can remove the user `cptfreelens` and `/etc/sudoers.d/freelens` (plus `/etc/sudoers.d/freelens-docker` if you followed the recipe below).

Changing the address, port, user, authentication method or its secret requires a new connection test before saving, and saving closes every open connection of the host.

### Password authentication

The SSH user can log in with its password instead of a dedicated key. The password is sent to the main process of Freelens only for the connection test and the save, and stored through the Freelens credentials store (macOS Keychain) under its own entry; it is never written to `hosts.json`, never sent back to the renderer, never logged. When editing a password host, leaving the field empty keeps the stored password. The password is never sent to an unverified host key. The connection test first reads the host key without authenticating: for a new host, or a pinned host whose key changed, it shows the fingerprint and stops; once you check "J'ai vérifié cette empreinte", the test resumes and sends the password to that key only. A saved host connects only to its pinned key, checked before authentication. The password is tried with the `password` method, then answered to the hidden password prompts of `keyboard-interactive`, which many servers (Synology DSM among them) offer instead; other prompts get an empty answer. A refused password or key is reported as `authentification refusée`. The extension then stops connecting to that host, so that retries cannot lock the account or get the address banned: save the host again to retry (restarting Freelens also allows one new attempt).

Isolation is weaker than with the dedicated key: a password gives a full shell on the account, where the key line in `authorized_keys` is restricted to `docker system dial-stdio`. Use it for hosts where installing a key is not possible, with an account dedicated to this use.

### Docker command

Each Docker channel runs one command on the host. New hosts (agent and direct) always run `docker system dial-stdio`. A host saved before 0.1.6 keeps its command, one of:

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
