# freelens-docker

Freelens extension (API v2, Freelens 2.1.0) that lists Docker hosts reached over SSH: containers, details, live logs, exec terminal, start/stop/restart.

## Install

1. Build the package: `pnpm install && pnpm build && pnpm pack` produces `freelens-docker-0.1.2.tgz`.
2. In Freelens, open the Extensions page, then drag the `.tgz` file onto it, or paste its absolute path in the install field and click Install.
3. Updating: install a `.tgz` of a higher version the same way.

After installing or updating the extension, restart Freelens completely (quit and reopen) so the Docker entry appears in the Catalog; enabling alone loads the page but not the Catalog entry.

4. Pin the entry: open the Catalog, find the Docker entry, and pin it to the hotbar (right-click, Pin to hotbar). Clicking it opens the Docker page.

## Add a host

The Docker page shows "Aucun hôte Docker." until a host is added. Click "Ajouter un hôte" and follow the wizard:

1. Address, SSH port and username of the host.
2. SSH key: generate a dedicated ed25519 key, or import one without passphrase. The private key is stored through the Freelens credentials store (macOS Keychain), never in a file of the extension.
3. Host preparation: the wizard shows the commands below, with your public key. Paste them as root on the host.
4. Connection test and host key: compare the displayed fingerprint with the one of the host before confirming.

### Host preparation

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

## Memory shows n/a on a Raspberry Pi

When the memory cgroup is disabled (`cgroup_disable=memory` on the kernel command line, the default on Raspberry Pi OS), Docker reports no memory figures and the extension shows `n/a` instead of an error. To enable it, append to the single line of `/boot/firmware/cmdline.txt` (`/boot/cmdline.txt` on older releases), then reboot:

```text
cgroup_enable=memory cgroup_memory=1
```

## Limits of v1

- SSH transport only. The key is dedicated to the extension: generated (ed25519) or imported without passphrase.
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
