import { X509Certificate } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildZip, makeCa, startServer } from "../../../test/vim-server";
import { fetchVmcaRoots, readZip } from "./vmca";

import type { TestServer } from "../../../test/vim-server";

let srv: TestServer;
let foreignCa: string;
let zip: Buffer;

beforeAll(async () => {
  srv = await startServer();
  foreignCa = makeCa(srv.dir, "Foreign CA").cert;
  srv.setHandler((req, res) => {
    if (req.url !== "/certs/download.zip") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/zip" });
    res.end(zip);
  });
});

afterAll(async () => {
  await srv.close();
});

beforeEach(() => srv.resetCalls());

const pem = (s: string) => Buffer.from(s, "utf8");

describe("readZip", () => {
  it("lit les entrees stored et deflate filtrees", () => {
    const z = buildZip([
      { name: "certs/lin/a.0", data: pem("AAA"), method: 0 },
      { name: "certs/win/b.0.crt", data: pem("BBB") },
      { name: "certs/c.0", data: pem("CCC") },
      { name: "certs/lin/a.r0", data: pem("CRL") },
    ]);
    const out = readZip(z, (n) => n.endsWith(".0"));
    expect(out.map((e) => [e.name, e.data.toString()])).toEqual([
      ["certs/lin/a.0", "AAA"],
      ["certs/c.0", "CCC"],
    ]);
  });

  it("refuse une archive invalide", () => {
    expect(() => readZip(Buffer.from("not a zip"), () => true)).toThrow("archive invalide");
  });

  it("refuse une archive de plus de 1 Mio", () => {
    expect(() => readZip(Buffer.alloc(1024 * 1024 + 1), () => true)).toThrow("archive trop volumineuse");
  });

  it("refuse une entree de plus de 1 Mio decompressee", () => {
    const z = buildZip([{ name: "certs/big.0", data: Buffer.alloc(1024 * 1024 + 1) }]);
    expect(() => readZip(z, () => true)).toThrow("entree trop volumineuse");
  });

  it("refuse un repertoire central qui repete le meme en-tete local (amplification)", () => {
    const one = buildZip([{ name: "certs/a.0", data: Buffer.alloc(1024 * 1024) }]);
    const cdStart = one.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const eocdStart = one.length - 22;
    const rec = one.subarray(cdStart, eocdStart);
    const n = 300;
    const eocd = Buffer.from(one.subarray(eocdStart));
    eocd.writeUInt16LE(n, 8);
    eocd.writeUInt16LE(n, 10);
    eocd.writeUInt32LE(rec.length * n, 12);
    const z = Buffer.concat([one.subarray(0, cdStart), ...Array.from({ length: n }, () => rec), eocd]);
    expect(z.length).toBeLessThan(64 * 1024);
    expect(() => readZip(z, () => true)).toThrow("archive invalide");
  });

  it("plafonne le total decompresse a 4 Mio", () => {
    const z = buildZip(
      Array.from({ length: 5 }, (_, i) => ({ name: `certs/${i}.0`, data: Buffer.alloc(1024 * 1024) })),
    );
    expect(z.length).toBeLessThan(64 * 1024);
    expect(() => readZip(z, () => true)).toThrow("archive trop volumineuse");
  });

  it("plafonne le nombre d entrees retenues a 64", () => {
    const z = buildZip(Array.from({ length: 65 }, (_, i) => ({ name: `certs/${i}.0`, data: pem("x"), method: 0 })));
    expect(() => readZip(z, () => true)).toThrow("archive trop volumineuse");
    expect(readZip(z, (n) => n !== "certs/0.0")).toHaveLength(64);
  });

  it("mode stored sans copie", () => {
    const z = buildZip([{ name: "certs/a.0", data: Buffer.alloc(16 * 1024, 1), method: 0 }]);
    const d = readZip(z, () => true)[0].data;
    expect(d.buffer).toBe(z.buffer);
    expect(d.byteOffset - z.byteOffset).toBe(30 + "certs/a.0".length);
  });

  it("refuse une taille declaree mensongere", () => {
    const z = buildZip([{ name: "certs/a.0", data: pem("AAAA"), method: 0 }]);
    const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    z.writeUInt32LE(2, cd + 24);
    expect(() => readZip(z, () => true)).toThrow("archive invalide");
  });
});

describe("fetchVmcaRoots", () => {
  it("renvoie la CA qui signe la feuille epinglee", async () => {
    zip = buildZip([
      { name: "certs/lin/aaaa.0", data: pem(srv.caPem) },
      { name: "certs/mac/aaaa.0", data: pem(srv.caPem), method: 0 },
      { name: "certs/lin/ffff.0", data: pem(foreignCa) },
      { name: "certs/lin/leaf.0", data: pem(srv.leafPem) },
      { name: "certs/lin/aaaa.r0", data: pem("crl") },
    ]);
    const roots = await fetchVmcaRoots("localhost", srv.port, srv.fingerprint);
    expect(roots).toHaveLength(1);
    expect(new X509Certificate(roots[0]).fingerprint256).toBe(new X509Certificate(srv.caPem).fingerprint256);
    expect(srv.calls()).toBe(1);
  });

  it("CA etrangere seule refusee", async () => {
    zip = buildZip([{ name: "certs/lin/ffff.0", data: pem(foreignCa) }]);
    await expect(fetchVmcaRoots("localhost", srv.port, srv.fingerprint)).rejects.toThrow(
      "aucune autorite du vCenter ne signe ce certificat",
    );
  });

  it("entrees hors certs/*.0 ignorees", async () => {
    zip = buildZip([
      { name: "other/aaaa.0", data: pem(srv.caPem) },
      { name: "certs/a/b/aaaa.0", data: pem(srv.caPem) },
    ]);
    await expect(fetchVmcaRoots("localhost", srv.port, srv.fingerprint)).rejects.toThrow(
      "aucune autorite du vCenter ne signe ce certificat",
    );
  });

  it("empreinte differente refusee avant la requete", async () => {
    zip = buildZip([{ name: "certs/lin/aaaa.0", data: pem(srv.caPem) }]);
    const bad = srv.fingerprint.replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    await expect(fetchVmcaRoots("localhost", srv.port, bad)).rejects.toThrow("certificat change");
    await new Promise((r) => setTimeout(r, 100));
    expect(srv.calls()).toBe(0);
  });

  it("empreinte invalide refusee", async () => {
    await expect(fetchVmcaRoots("localhost", srv.port, "zz")).rejects.toThrow("empreinte invalide");
    expect(srv.calls()).toBe(0);
  });
});
