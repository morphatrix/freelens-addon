import { describe, expect, it } from "vitest";
import { type CredentialStore, HostSecrets } from "./secrets";

class MemoryStore implements CredentialStore {
  readonly data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key);
  }
  async set(key: string, v: string) {
    this.data.set(key, v);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}

describe("HostSecrets", () => {
  it("roundtrips a private key under host:<id>:privateKey", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPrivateKey("h1", "PEM");
    expect(store.data.get("host:h1:privateKey")).toBe("PEM");
    expect(await s.getPrivateKey("h1")).toBe("PEM");
    await s.delete("h1");
    await expect(s.getPrivateKey("h1")).rejects.toThrow("no key for host h1");
  });

  it("rejects when absent", async () => {
    await expect(new HostSecrets(new MemoryStore()).getPrivateKey("x")).rejects.toThrow("no key for host x");
  });
});
