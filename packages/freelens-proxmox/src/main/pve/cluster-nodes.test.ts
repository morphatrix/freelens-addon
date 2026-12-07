import { describe, expect, it } from "vitest";
import { PveError } from "./client";
import { learnFallbacks } from "./cluster-nodes";

import type { HostFallback } from "../../common/types";
import type { PveTransport } from "./client";

const fp = (b: string) => Array.from({ length: 32 }, () => b).join(":");
const cert = (filename: string, b: string) => ({ filename, fingerprint: fp(b).toLowerCase() });

type Routes = Record<string, unknown>;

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
    expect(await learnFallbacks(t, [])).toEqual({
      primaryNode: "pve1",
      fallbacks: [
        { node: "pve2", address: "10.0.0.2", fingerprint: fp("BB") },
        { node: "pve3", address: "10.0.0.3", fingerprint: fp("CC") },
      ],
    });
  });

  it("returns undefined when /cluster/status fails", async () => {
    const t = fake({ "/cluster/status": new PveError("down", undefined, "connect") });
    expect(await learnFallbacks(t, [])).toBeUndefined();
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
    expect((await learnFallbacks(t, prev))?.fallbacks).toEqual(prev);
  });

  it("drops a node with a malformed fingerprint and no previous entry", async () => {
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1]),
      "/nodes/pve2/certificates/info": [{ filename: "pve-ssl.pem", fingerprint: "zz" }],
    });
    expect((await learnFallbacks(t, []))?.fallbacks).toEqual([]);
  });

  it("removes a node no longer in the cluster", async () => {
    const prev: HostFallback[] = [{ node: "pve9", address: "10.0.0.9", fingerprint: fp("99") }];
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1]) });
    expect(await learnFallbacks(t, prev)).toEqual({ primaryNode: "pve1", fallbacks: [] });
  });

  it("replaces a changed fingerprint", async () => {
    const prev: HostFallback[] = [{ node: "pve2", address: "10.0.0.2", fingerprint: fp("11") }];
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1]),
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "EE")],
    });
    expect((await learnFallbacks(t, prev))?.fallbacks).toEqual([
      { node: "pve2", address: "10.0.0.2", fingerprint: fp("EE") },
    ]);
  });

  it("a single node gives an empty list", async () => {
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1]) });
    expect(await learnFallbacks(t, [])).toEqual({ primaryNode: "pve1", fallbacks: [] });
  });

  it("ignores a node name that is not a valid path segment", async () => {
    const t = fake({ "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["../x", "10.0.0.2", 1]) });
    expect((await learnFallbacks(t, []))?.fallbacks).toEqual([]);
  });

  it("dedupes node names, first entry wins", async () => {
    const t = fake({
      "/cluster/status": status(["pve1", "10.0.0.1", 1, 1], ["pve2", "10.0.0.2", 1], ["pve2", "10.0.0.99", 1]),
      "/nodes/pve2/certificates/info": [cert("pve-ssl.pem", "AA")],
    });
    expect((await learnFallbacks(t, []))?.fallbacks).toEqual([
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
    const learned = await learnFallbacks(t, []);
    expect(reads).toBe(64);
    expect(learned?.fallbacks).toHaveLength(64);
  });
});
