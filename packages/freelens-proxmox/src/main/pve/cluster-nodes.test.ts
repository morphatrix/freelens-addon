import { describe, expect, it, vi } from "vitest";
import { PveError } from "./client";
import { learnFallbacks } from "./cluster-nodes";

import type { HostFallback } from "../../common/types";
import type { PveTransport } from "./client";

const fp = (b: string) => Array.from({ length: 32 }, () => b).join(":");
const cert = (filename: string, b: string) => ({ filename, fingerprint: fp(b).toLowerCase() });

type Routes = Record<string, unknown>;

/** The address entered for the host: pve1 itself. */
const ENTERED = "10.0.0.1";

function fake(routes: Routes): PveTransport {
  return {
    request: async (_m: string, path: string) => {
      const r = routes[path];
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error(`no route ${path}`);
      return r;
    },
  } as unknown as PveTransport;
}

const status = (...nodes: Array<[string, string, 0 | 1, (0 | 1)?]>) => [
  { type: "cluster", name: "c" },
  ...nodes.map(([name, ip, online, local], i) => ({ type: "node", name, ip, online, local: local ?? 0, nodeid: i })),
];

describe("learnFallbacks", () => {
  it("learns the other online nodes with their proxy fingerprint", async () => {
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve3", "10.0.0.3", 1], ["pve2", "10.0.0.2", 1]),
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "AA"), cert("pveproxy-ssl.pem", "BB")],
      "/nodes/pve3/certificates/info": [cert("pve-ssl.pem", "CC")],
    });
    expect(await learnFallbacks(t, [], { address: ENTERED })).toEqual({
      primaryNode: "pve1",
      fallbacks: [
        { node: "pve2", address: "10.0.0.2", fingerprint: fp("BB") },
        { node: "pve3", address: "10.0.0.3", fingerprint: fp("CC") },
      ],
    });
  });

  it("returns undefined when /cluster/status fails", async () => {
    const t = fake({ "/cluster/status": new PveError("down", undefined, "connect") });
    expect(await learnFallbacks(t, [], { address: ENTERED })).toBeUndefined();
  });

  it("keeps the previous entry of an offline node or a failed fingerprint read", async () => {
    const prev: HostFallback[] = [
      { node: "pve2", address: "10.0.0.2", fingerprint: fp("11") },
      { node: "pve3", address: "10.0.0.3", fingerprint: fp("22") },
    ];
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 0], ["pve3", "10.0.0.3", 1]),
      "/nodes/pve3/certificates/info": new Error("boom"),
    });
    expect((await learnFallbacks(t, prev, { address: ENTERED }))?.fallbacks).toEqual(prev);
  });

  it("drops a node with a malformed fingerprint and no previous entry", async () => {
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1]),
      "/nodes/pve2/certificates/info": [{ filename: "pve-ssl.pem", fingerprint: "zz" }],
    });
    expect((await learnFallbacks(t, [], { address: ENTERED }))?.fallbacks).toEqual([]);
  });

  it("removes a node no longer in the cluster", async () => {
    const prev: HostFallback[] = [{ node: "pve9", address: "10.0.0.9", fingerprint: fp("99") }];
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1]) });
    expect(await learnFallbacks(t, prev, { address: ENTERED })).toEqual({ primaryNode: "pve1", fallbacks: [] });
  });

  it("replaces a changed fingerprint", async () => {
    const prev: HostFallback[] = [{ node: "pve2", address: "10.0.0.2", fingerprint: fp("11") }];
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1]),
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "EE")],
    });
    expect((await learnFallbacks(t, prev, { address: ENTERED }))?.fallbacks).toEqual([
      { node: "pve2", address: "10.0.0.2", fingerprint: fp("EE") },
    ]);
  });

  it("a single node gives an empty list", async () => {
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1]) });
    expect(await learnFallbacks(t, [], { address: ENTERED })).toEqual({ primaryNode: "pve1", fallbacks: [] });
  });

  it("ignores a node name that is not a valid path segment", async () => {
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["../x", "10.0.0.2", 1]) });
    expect((await learnFallbacks(t, [], { address: ENTERED }))?.fallbacks).toEqual([]);
  });

  it("dedupes node names, first entry wins", async () => {
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1], ["pve2", "10.0.0.99", 1]),
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "AA")],
    });
    expect((await learnFallbacks(t, [], { address: ENTERED }))?.fallbacks).toEqual([
      { node: "pve2", address: "10.0.0.2", fingerprint: fp("AA") },
    ]);
  });

  it("reads at most 64 certificates from a huge node list", async () => {
    const routes: Routes = {
      "/cluster/status": status(
        ["pve1", "10.0.0.1", 1, 1],
        ...Array.from({ length: 100 }, (_, i): [string, string, 0 | 1] => [`n${i}`, `10.1.0.${i}`, 1]),
      ),
    };
    let reads = 0;
    for (let i = 0; i < 100; i++) routes[`/nodes/n${i}/certificates/info`] = [cert("pve-ssl.pem", "AA")];
    const base = fake(routes);
    const t = {
      request: (m: string, path: string) => {
        if (path.endsWith("/certificates/info")) reads++;
        return (base.request as (m: string, p: string) => Promise<unknown>)(m, path);
      },
    } as unknown as PveTransport;
    const learned = await learnFallbacks(t, [], { address: ENTERED });
    expect(reads).toBe(64);
    expect(learned?.fallbacks).toHaveLength(64);
  });

  describe("behind a load balancer", () => {
    const certs = {
      "/nodes/pve1/certificates/info": [cert("pve-ssl.pem", "A1")],
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "A2")],
      "/nodes/pve3/certificates/info": [cert("pve-ssl.pem", "A3")],
    };
    const all = [
      { node: "pve1", address: "10.0.0.1", fingerprint: fp("A1") },
      { node: "pve2", address: "10.0.0.2", fingerprint: fp("A2") },
      { node: "pve3", address: "10.0.0.3", fingerprint: fp("A3") },
    ];
    const behind = (local: 1 | 2 | 3) =>
      fake({
        "/cluster/status": status(
          ["pve1", "10.0.0.1", 1, local === 1 ? 1 : 0],
          ["pve2", "10.0.0.2", 1, local === 2 ? 1 : 0],
          ["pve3", "10.0.0.3", 1, local === 3 ? 1 : 0],
        ),
        ...certs,
      });

    it("keeps every node, local one included, and no primaryNode when the local ip is not the entered address", async () => {
      const learned = await learnFallbacks(behind(2), [], { address: "10.0.0.100" });
      expect(learned).toEqual({ fallbacks: all });
      expect(learned).not.toHaveProperty("primaryNode");
    });

    it("gives the same list whatever node answers", async () => {
      const lb = { address: "lb.example.lan", lookup: async () => ["10.0.0.100"] };
      const first = await learnFallbacks(behind(1), [], lb);
      const second = await learnFallbacks(behind(3), first?.fallbacks ?? [], lb);
      expect(first).toEqual({ fallbacks: all });
      expect(second).toEqual(first);
    });

    it("detects the entered node through a DNS name resolving to the local ip", async () => {
      const names: string[] = [];
      const lookup = async (name: string) => {
        names.push(name);
        return ["10.0.0.9", "10.0.0.2"];
      };
      expect(await learnFallbacks(behind(2), [], { address: "PVE2.example.lan", lookup })).toEqual({
        primaryNode: "pve2",
        fallbacks: [all[0], all[2]],
      });
      expect(names).toEqual(["PVE2.example.lan"]);
    });

    it("compares addresses case-insensitively with IPv6 brackets stripped", async () => {
      const t = fake({
        "/cluster/status": status(["pve1", "fd00::1", 1, 1], ["pve2", "fd00::2", 1]),
        "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "A2")],
      });
      expect(await learnFallbacks(t, [], { address: "[FD00::1]" })).toEqual({
        primaryNode: "pve1",
        fallbacks: [{ node: "pve2", address: "fd00::2", fingerprint: fp("A2") }],
      });
    });

    it("treats a failed lookup as not the entered node", async () => {
      const lookup = async (): Promise<string[]> => {
        throw new Error("ENOTFOUND");
      };
      expect(await learnFallbacks(behind(1), [], { address: "pve1.example.lan", lookup })).toEqual({ fallbacks: all });
    });

    it("treats a lookup slower than 3 s as not the entered node", async () => {
      vi.useFakeTimers();
      try {
        const lookup = () => new Promise<string[]>((r) => setTimeout(() => r(["10.0.0.1"]), 10_000));
        const run = learnFallbacks(behind(1), [], { address: "pve1.example.lan", lookup });
        await vi.advanceTimersByTimeAsync(3000);
        expect(await run).toEqual({ fallbacks: all });
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not take the local node as entered when the name also resolves to another node (round-robin DNS)", async () => {
      const lookup = async () => ["10.0.0.1", "10.0.0.2"];
      const first = await learnFallbacks(behind(1), [], { address: "pve.example.lan", lookup });
      const second = await learnFallbacks(behind(2), first?.fallbacks ?? [], {
        address: "pve.example.lan",
        lookup,
      });
      expect(first).toEqual({ fallbacks: all });
      expect(second).toEqual(first);
    });

    it("keeps the previous entered node when the lookup gives nothing", async () => {
      const lookup = async (): Promise<string[]> => [];
      expect(
        await learnFallbacks(behind(1), [all[1], all[2]], { address: "pve1.example.lan", lookup, primaryNode: "pve1" }),
      ).toEqual({
        primaryNode: "pve1",
        fallbacks: [all[1], all[2]],
      });
      // The previous entered node is no longer the local one: not kept.
      expect(await learnFallbacks(behind(2), [], { address: "pve1.example.lan", lookup, primaryNode: "pve1" })).toEqual(
        {
          fallbacks: all,
        },
      );
    });
  });
});
