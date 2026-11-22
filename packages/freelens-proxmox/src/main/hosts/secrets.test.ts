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
  it("stores the token secret under host.<id>.tokenSecret", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setTokenSecret("h1", "abc");
    expect(store.data.get("host.h1.tokenSecret")).toBe("abc");
    expect(await s.getTokenSecret("h1")).toBe("abc");
    await s.delete("h1");
    expect(store.data.size).toBe(0);
  });

  it("throws without echoing a secret when absent", async () => {
    await expect(new HostSecrets(new MemoryStore()).getTokenSecret("h1")).rejects.toThrow(
      "no token secret for host h1",
    );
  });
});
