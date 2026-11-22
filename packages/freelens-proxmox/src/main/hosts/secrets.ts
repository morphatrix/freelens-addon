/** Structurally compatible with Common.Credentials.forExtension(ext). */
export interface CredentialStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, v: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const keyOf = (id: string) => `host.${id}.tokenSecret`;

/** API token secrets, never in hosts.json and never leaving main. */
export class HostSecrets {
  constructor(private readonly store: CredentialStore) {}

  async getTokenSecret(id: string): Promise<string> {
    const secret = await this.store.get(keyOf(id));
    if (secret === undefined) throw new Error(`no token secret for host ${id}`);
    return secret;
  }

  async setTokenSecret(id: string, secret: string): Promise<void> {
    await this.store.set(keyOf(id), secret);
  }

  async delete(id: string): Promise<void> {
    await this.store.delete(keyOf(id));
  }
}
