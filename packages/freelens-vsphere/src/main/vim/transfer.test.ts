import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeCa, makeLeaf } from "../../../test/vim-server";
import { IPC } from "../../common/types";
import { EXPIRED, TransferManager, transferPath } from "./transfer";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { TransferEvent } from "../../common/types";
import type { TransferJob, TransferOwner } from "./transfer";

const COOKIE = 'vmware_soap_session="52abcdef-secret-cookie"';
let dir: string;
let ca: { cert: string; key: string };
let server: https.Server;
let port = 0;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
const seen: { method?: string; url?: string; headers: IncomingMessage["headers"] }[] = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transfer-test-"));
  ca = makeCa(dir, "Test VMCA");
  const leaf = makeLeaf(dir, ca);
  server = https.createServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
  handler = (_q, res) => {
    res.writeHead(500);
    res.end();
  };
});

function owner() {
  const events: TransferEvent[] = [];
  const o: TransferOwner = {
    send: (ch, ev) => {
      expect(ch).toBe(IPC.evTransfer);
      events.push(ev as TransferEvent);
    },
  };
  return { o, events };
}

const job = (o: TransferOwner, extra: Partial<TransferJob>): TransferJob => ({
  id: "t1",
  name: "a b.iso",
  hostId: "h1",
  owner: o,
  endpoint: { address: "localhost", port, ca: [ca.cert] },
  cookie: COOKIE,
  path: transferPath("dir/a b.iso", "Folder/Datacenter", "Data store"),
  method: "GET",
  localPath: path.join(dir, "out.bin"),
  ...extra,
});

const last = (events: TransferEvent[]) => events[events.length - 1];
const settle = async (events: TransferEvent[]) => {
  for (let i = 0; i < 200 && last(events)?.state === "running"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
};
const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("transferPath", () => {
  it("encodes each segment and puts the datacenter and datastore in the query", () => {
    expect(transferPath("dir/a b/é#?.iso", "Folder/Datacenter", "Data store")).toBe(
      "/folder/dir/a%20b/%C3%A9%23%3F.iso?dcPath=Folder%2FDatacenter&dsName=Data%20store",
    );
  });
});

describe("download", () => {
  it("streams to a part file, renames it, sends the URL and cookie, and reports the total", async () => {
    const data = Buffer.alloc(300_000, 7);
    handler = (_q, res) => {
      res.writeHead(200, { "content-length": data.length });
      res.end(data);
    };
    const { o, events } = owner();
    const dest = path.join(dir, "dl.bin");
    new TransferManager().start(job(o, { localPath: dest }));
    await settle(events);
    expect(last(events)).toEqual({ id: "t1", name: "a b.iso", done: data.length, total: data.length, state: "done" });
    expect(fs.readFileSync(dest).equals(data)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(seen[0].method).toBe("GET");
    expect(seen[0].url).toBe("/folder/dir/a%20b.iso?dcPath=Folder%2FDatacenter&dsName=Data%20store");
    expect(seen[0].headers.cookie).toBe(COOKIE);
  });

  it("throttles progress to one event per interval", async () => {
    handler = (_q, res) => {
      res.writeHead(200, { "content-length": 40 });
      let i = 0;
      const t = setInterval(() => {
        res.write(Buffer.alloc(10, 1));
        if (++i === 4) {
          clearInterval(t);
          res.end();
        }
      }, 20);
    };
    const { o, events } = owner();
    let clock = 0;
    new TransferManager({ now: () => clock, progressMs: 500 }).start(job(o, { localPath: path.join(dir, "th.bin") }));
    await settle(events);
    expect(events.filter((e) => e.state === "running")).toHaveLength(1);
    expect(last(events).state).toBe("done");
  });

  it("emits progress after the interval has elapsed", async () => {
    handler = (_q, res) => {
      res.writeHead(200, { "content-length": 30 });
      res.write(Buffer.alloc(10));
      setTimeout(() => res.write(Buffer.alloc(10)), 30);
      setTimeout(() => res.end(Buffer.alloc(10)), 60);
    };
    const { o, events } = owner();
    let clock = 0;
    new TransferManager({ now: () => (clock += 400), progressMs: 500 }).start(
      job(o, { localPath: path.join(dir, "th2.bin") }),
    );
    await settle(events);
    expect(events.filter((e) => e.state === "running").length).toBeGreaterThan(1);
  });

  it("maps 401 and 403 to the expiry message, and other codes to the code, without the cookie", async () => {
    for (const [status, msg] of [
      [401, EXPIRED],
      [403, EXPIRED],
      [404, "erreur HTTP 404"],
    ] as const) {
      handler = (_q, res) => {
        res.writeHead(status);
        res.end(`body echoes ${COOKIE}`);
      };
      const { o, events } = owner();
      const dest = path.join(dir, `e${status}.bin`);
      new TransferManager().start(job(o, { localPath: dest }));
      await settle(events);
      expect(last(events).state).toBe("error");
      expect(last(events).error).toBe(msg);
      expect(JSON.stringify(events)).not.toContain("52abcdef");
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.existsSync(`${dest}.part`)).toBe(false);
    }
    expect(seen).toHaveLength(3);
  });

  it("cancel aborts the request and removes the part file", async () => {
    let closed = false;
    handler = (q, res) => {
      q.on("close", () => {
        closed = true;
      });
      res.writeHead(200, { "content-length": 1_000_000 });
      res.write(Buffer.alloc(1000));
    };
    const { o, events } = owner();
    const dest = path.join(dir, "cancel.bin");
    const m = new TransferManager();
    m.start(job(o, { localPath: dest }));
    await waitFor(() => fs.existsSync(`${dest}.part`));
    await new Promise((r) => setTimeout(r, 50));
    m.cancel("t1", { send: () => undefined });
    m.cancel("t1", undefined);
    expect(m.count).toBe(1);
    m.cancel("t1", o);
    await settle(events);
    expect(last(events).state).toBe("cancelled");
    expect(m.count).toBe(0);
    await waitFor(() => closed);
    expect(closed).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it("refuses a fifth concurrent transfer", async () => {
    handler = () => undefined;
    const { o } = owner();
    const m = new TransferManager();
    for (let i = 0; i < 4; i++) m.start(job(o, { id: `c${i}`, localPath: path.join(dir, `c${i}.bin`) }));
    expect(() => m.start(job(o, { id: "c5", localPath: path.join(dir, "c5.bin") }))).toThrow(
      "trop de transferts en cours",
    );
    m.cancelAll();
    await new Promise((r) => setTimeout(r, 50));
    expect(m.count).toBe(0);
  });

  it("does not leak the cookie when the certificate is refused", async () => {
    const { o, events } = owner();
    new TransferManager().start(job(o, { endpoint: { address: "localhost", port, ca: [] } }));
    await settle(events);
    expect(last(events).state).toBe("error");
    expect(JSON.stringify(events)).not.toContain("52abcdef");
  });
});

describe("upload", () => {
  it("streams the file with Content-Length and the cookie", async () => {
    const data = Buffer.alloc(500_000, 3);
    const src = path.join(dir, "up.bin");
    fs.writeFileSync(src, data);
    let got = 0;
    handler = (q, res) => {
      q.on("data", (d: Buffer) => {
        got += d.length;
      });
      q.on("end", () => {
        res.writeHead(201);
        res.end();
      });
    };
    const { o, events } = owner();
    new TransferManager().start(job(o, { method: "PUT", localPath: src, size: data.length }));
    await settle(events);
    expect(last(events)).toEqual({ id: "t1", name: "a b.iso", done: data.length, total: data.length, state: "done" });
    expect(got).toBe(data.length);
    expect(seen[0].method).toBe("PUT");
    expect(seen[0].headers["content-length"]).toBe(String(data.length));
    expect(seen[0].headers.cookie).toBe(COOKIE);
    expect(fs.existsSync(src)).toBe(true);
  });

  it("maps 401 to the expiry message", async () => {
    const src = path.join(dir, "up2.bin");
    fs.writeFileSync(src, Buffer.alloc(1000));
    handler = (_q, res) => {
      res.writeHead(401);
      res.end();
    };
    const { o, events } = owner();
    new TransferManager().start(job(o, { method: "PUT", localPath: src, size: 1000 }));
    await settle(events);
    expect(last(events)).toMatchObject({ state: "error", error: EXPIRED });
  });

  it("cancel stops the upload", async () => {
    const src = path.join(dir, "up3.bin");
    fs.writeFileSync(src, Buffer.alloc(20_000_000));
    handler = (_q, _res) => undefined;
    const { o, events } = owner();
    const m = new TransferManager();
    m.start(job(o, { method: "PUT", localPath: src, size: 20_000_000 }));
    await new Promise((r) => setTimeout(r, 100));
    m.cancel("t1", o);
    await settle(events);
    expect(last(events).state).toBe("cancelled");
    expect(last(events).done).toBeLessThan(20_000_000);
  });

  it("fails at once when the local file shrinks below the declared size", async () => {
    const src = path.join(dir, "up4.bin");
    fs.writeFileSync(src, Buffer.alloc(1000));
    handler = () => undefined;
    const { o, events } = owner();
    new TransferManager().start(job(o, { method: "PUT", localPath: src, size: 5000 }));
    await settle(events);
    expect(last(events)).toMatchObject({ state: "error", error: "fichier local modifie pendant l envoi" });
  });
});

describe("robustness", () => {
  it("opens the part file exclusively with mode 0600 and never deletes an existing one", async () => {
    const dest = path.join(dir, "ex.bin");
    fs.writeFileSync(`${dest}.part`, "mine");
    const { o, events } = owner();
    new TransferManager().start(job(o, { localPath: dest }));
    await settle(events);
    expect(last(events)).toMatchObject({ state: "error", error: "un fichier .part existe deja a cet endroit" });
    expect(fs.readFileSync(`${dest}.part`, "utf8")).toBe("mine");
  });

  it("creates the downloaded file with mode 0600", async () => {
    handler = (_q, res) => {
      res.writeHead(200, { "content-length": 3 });
      res.end("abc");
    };
    const { o, events } = owner();
    const dest = path.join(dir, "mode.bin");
    new TransferManager().start(job(o, { localPath: dest }));
    await settle(events);
    expect(last(events).state).toBe("done");
    expect(fs.statSync(dest).mode & 0o077).toBe(0);
  });

  it("cancels when the webContents is destroyed", async () => {
    handler = (_q, res) => {
      res.writeHead(200, { "content-length": 1000 });
      res.write("a");
    };
    const events: TransferEvent[] = [];
    let gone: (() => void) | undefined;
    const o: TransferOwner = {
      send: (_c, ev) => events.push(ev as TransferEvent),
      once: (_e, l) => {
        gone = l;
      },
    };
    const m = new TransferManager();
    m.start(job(o, { localPath: path.join(dir, "gone.bin") }));
    await new Promise((r) => setTimeout(r, 100));
    gone?.();
    await settle(events);
    expect(last(events).state).toBe("cancelled");
    expect(m.count).toBe(0);
  });

  it("cancelHost cancels only the transfers of that host", async () => {
    handler = () => undefined;
    const { o } = owner();
    const m = new TransferManager();
    m.start(job(o, { id: "a", hostId: "h1", localPath: path.join(dir, "ha.bin") }));
    m.start(job(o, { id: "b", hostId: "h2", localPath: path.join(dir, "hb.bin") }));
    m.cancelHost("h1");
    await new Promise((r) => setTimeout(r, 50));
    expect(m.count).toBe(1);
    m.cancelAll();
    await new Promise((r) => setTimeout(r, 50));
  });
});
