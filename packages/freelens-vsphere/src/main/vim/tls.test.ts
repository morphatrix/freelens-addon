import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer } from "../../../test/vim-server";
import { caList, normalizeFingerprint, probeTls, serverName } from "./tls";
import type { AddressInfo } from "node:net";

import type { TestServer } from "../../../test/vim-server";

let srv: TestServer;

beforeAll(async () => {
  srv = await startServer();
});

afterAll(async () => {
  await srv.close();
});

describe("tls", () => {
  it("normalizeFingerprint", () => {
    expect(normalizeFingerprint("ab cd:EF")).toBe("AB:CD:EF");
  });

  it("serverName omet les IP", () => {
    expect(serverName("127.0.0.1")).toBeUndefined();
    expect(serverName("vc.lan")).toBe("vc.lan");
  });

  it("caList ajoute extraCa aux CA de base", () => {
    expect(caList(["a"], "b")).toEqual(["a", "b"]);
    expect(caList(["a"])).toEqual(["a"]);
    expect(caList(undefined, "b").at(-1)).toBe("b");
  });

  it("probeTls: non fiable, puis fiable avec la CA, puis avec extraCa", async () => {
    const a = await probeTls("localhost", srv.port);
    expect(a.trusted).toBe(false);
    expect(a.fingerprint).toBe(srv.fingerprint);
    expect(a.issuer).toContain("Test VMCA");
    const b = await probeTls("localhost", srv.port, { ca: [srv.caPem] });
    expect(b.trusted).toBe(true);
    const c = await probeTls("localhost", srv.port, { extraCa: srv.caPem });
    expect(c.trusted).toBe(true);
    const d = await probeTls("127.0.0.1", srv.port, { ca: [srv.caPem] });
    expect(d.trusted).toBe(false);
    expect(srv.calls()).toBe(0);
  });

  it("probeTls timeout sur un serveur muet", async () => {
    const sockets: net.Socket[] = [];
    const mute = net.createServer((sock) => {
      sockets.push(sock);
    });
    await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
    const port = (mute.address() as AddressInfo).port;
    try {
      await expect(probeTls("localhost", port, { timeoutMs: 100 })).rejects.toThrow("timeout");
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((r) => mute.close(() => r()));
    }
  });
});
