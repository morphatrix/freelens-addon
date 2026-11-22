import type { HostConfig, HostId } from "../../common/types";
import type { SshAuth } from "../ssh/pool";

/** Structurally compatible with Common.Credentials.forExtension(ext). */
export interface CredentialStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, v: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** One credential entry per kind and host. */
export type SecretKind = "privateKey" | "password";

const keyOf = (id: HostId, kind: SecretKind) => `host.${id}.${kind}`;

/** Host credentials, never in hosts.json: the private key and the password, each under its own key. */
export class HostSecrets {
  constructor(private readonly store: CredentialStore) {}

  getSecret(id: HostId, kind: SecretKind): Promise<string | undefined> {
    return this.store.get(keyOf(id, kind));
  }

  async setSecret(id: HostId, kind: SecretKind, value: string): Promise<void> {
    await this.store.set(keyOf(id, kind), value);
  }

  async deleteSecret(id: HostId, kind: SecretKind): Promise<void> {
    await this.store.delete(keyOf(id, kind));
  }

  async getPrivateKey(id: HostId): Promise<string> {
    const pem = await this.getSecret(id, "privateKey");
    if (pem === undefined) throw new Error(`no key for host ${id}`);
    return pem;
  }

  setPrivateKey(id: HostId, pem: string): Promise<void> {
    return this.setSecret(id, "privateKey", pem);
  }

  async getPassword(id: HostId): Promise<string> {
    const password = await this.getSecret(id, "password");
    if (password === undefined) throw new Error(`no password for host ${id}`);
    return password;
  }

  setPassword(id: HostId, password: string): Promise<void> {
    return this.setSecret(id, "password", password);
  }

  /** The credential of the host's auth method. */
  async authFor(host: Pick<HostConfig, "id" | "auth">): Promise<SshAuth> {
    return host.auth === "password"
      ? { password: await this.getPassword(host.id) }
      : { privateKey: await this.getPrivateKey(host.id) };
  }

  /** Deletes every entry of the host, each attempted even if another fails; rejects with the first failure. */
  async delete(id: HostId): Promise<void> {
    const results = await Promise.allSettled([this.deleteSecret(id, "privateKey"), this.deleteSecret(id, "password")]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}
