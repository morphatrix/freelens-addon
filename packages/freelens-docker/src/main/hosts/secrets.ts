import type { HostId } from "../../common/types";

/** Structurally compatible with Common.Credentials.forExtension(ext). */
export interface CredentialStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, v: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const keyOf = (id: HostId) => `host:${id}:privateKey`;

export class HostSecrets {
  constructor(private readonly store: CredentialStore) {}

  async getPrivateKey(id: HostId): Promise<string> {
    const pem = await this.store.get(keyOf(id));
    if (pem === undefined) throw new Error(`no key for host ${id}`);
    return pem;
  }

  async setPrivateKey(id: HostId, pem: string): Promise<void> {
    await this.store.set(keyOf(id), pem);
  }

  async delete(id: HostId): Promise<void> {
    await this.store.delete(keyOf(id));
  }
}
