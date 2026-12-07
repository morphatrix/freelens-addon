import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { faultXml, fixture, startServer, xmlReply } from "../../../test/vim-server";
import { parseXml } from "../../common/xml";
import { VimSession } from "./session";
import { createSoapTransport, VimFault } from "./soap";

import type { TestServer } from "../../../test/vim-server";
import type { XmlNode } from "../../common/xml";
import type { SoapTransport } from "./soap";

const PASSWORD = `p&ss<"w'>d!\\é`;
const creds = async () => ({ username: "adm@corp.lan", password: PASSWORD });

let srv: TestServer;
let loginReply: "ok" | "invalid" | "echo" | "hang" | "reset";
let callReply: string[];

beforeAll(async () => {
  srv = await startServer();
  srv.setHandler((req, res, body) => {
    if (body.includes("<RetrieveServiceContent>")) return xmlReply(res, 200, fixture("RetrieveServiceContent.xml"));
    if (body.includes("<Login>")) {
      if (loginReply === "invalid") return xmlReply(res, 500, fixture("Login-InvalidLogin.xml"));
      if (loginReply === "hang") return;
      if (loginReply === "reset") return req.socket.destroy();
      if (loginReply === "echo") {
        const pw = /<password>(.*)<\/password>/.exec(body)?.[1] ?? "";
        return xmlReply(res, 500, faultXml("SystemError", `bad value ${pw}`));
      }
      return xmlReply(res, 200, fixture("Login.xml"), {
        "set-cookie": 'vmware_soap_session="cookie-1"; Path=/; HttpOnly; Secure;',
      });
    }
    if (body.includes("<Logout>")) return xmlReply(res, 200, fixture("CurrentTime.xml"));
    const next = callReply.shift() ?? "ok";
    if (next === "notauth") return xmlReply(res, 500, fixture("NotAuthenticated.xml"));
    if (req.headers.cookie !== 'vmware_soap_session="cookie-1"') {
      return xmlReply(res, 500, fixture("NotAuthenticated.xml"));
    }
    return xmlReply(res, 200, fixture("CurrentTime.xml"));
  });
});

afterAll(async () => {
  await srv.close();
});

beforeEach(() => {
  srv.resetCalls();
  loginReply = "ok";
  callReply = [];
});

const transport = () =>
  createSoapTransport({ address: "localhost", port: srv.port, apiVersion: "8.0.3.0", ca: [srv.caPem] });
const CT = `<CurrentTime><_this type="ServiceInstance">ServiceInstance</_this></CurrentTime>`;
const logins = () => srv.bodies.filter((b) => b.includes("<Login>")).length;

describe("VimSession sur serveur local", () => {
  it("serviceContent lit la fixture reelle", async () => {
    const s = new VimSession(transport(), creds);
    const sc = await s.serviceContent();
    expect(sc).toEqual({
      about: {
        fullName: "VMware vCenter Server 8.0.3 build-24322831",
        version: "8.0.3",
        build: "24322831",
        apiVersion: "8.0.3.0",
      },
      rootFolder: "group-d1",
      propertyCollector: "propertyCollector",
      viewManager: "ViewManager",
      sessionManager: "SessionManager",
      taskManager: "TaskManager",
      eventManager: "EventManager",
      authorizationManager: "AuthorizationManager",
      alarmManager: "AlarmManager",
      licenseManager: "LicenseManager",
      fileManager: "FileManager",
    });
  });

  it("Login envoie utilisateur et mot de passe echappes, sessionKey lue, cookie renvoye", async () => {
    const s = new VimSession(transport(), creds);
    await s.login();
    const body = srv.bodies.find((b) => b.includes("<Login>")) ?? "";
    expect(body).toContain('<_this type="SessionManager">SessionManager</_this>');
    expect(body).toContain("<userName>adm@corp.lan</userName>");
    expect(body).toContain("<password>p&amp;ss&lt;&quot;w&apos;&gt;d!\\é</password>");
    expect(parseXml(body).children[0].children[0].children.find((c) => c.name === "password")?.text).toBe(PASSWORD);
    expect(s.sessionKey()).toBe("52aaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    const node = await s.call(CT);
    expect(node.name).toBe("CurrentTimeResponse");
  });

  it("premier appel sans session: un login puis l appel rejoue", async () => {
    const s = new VimSession(transport(), creds);
    const node = await s.call(CT);
    expect(node.name).toBe("CurrentTimeResponse");
    expect(logins()).toBe(1);
  });

  it("InvalidLogin: authRefused, plus aucune requete jusqu a resetAuth", async () => {
    loginReply = "invalid";
    const s = new VimSession(transport(), creds);
    const err = await s.login().then(
      () => {
        throw new Error("expected rejection");
      },
      (e: VimFault) => e,
    );
    expect(err).toBeInstanceOf(VimFault);
    expect(err.fault).toBe("InvalidLogin");
    expect(err.message).not.toContain(PASSWORD);
    expect(s.authRefused).toBe(true);
    const before = srv.calls();
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "InvalidLogin" });
    await expect(s.login()).rejects.toMatchObject({ fault: "InvalidLogin" });
    expect(srv.calls()).toBe(before);
    s.resetAuth();
    loginReply = "ok";
    expect((await s.call(CT)).name).toBe("CurrentTimeResponse");
  });

  it("InvalidLogin pendant une reconnexion: une seule tentative", async () => {
    const s = new VimSession(transport(), creds);
    await s.login();
    loginReply = "invalid";
    callReply = ["notauth"];
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "InvalidLogin" });
    expect(logins()).toBe(2);
    expect(s.authRefused).toBe(true);
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "InvalidLogin" });
    expect(logins()).toBe(2);
  });

  it("NotAuthenticated: un login puis l appel rejoue", async () => {
    const s = new VimSession(transport(), creds);
    await s.login();
    callReply = ["notauth"];
    expect((await s.call(CT)).name).toBe("CurrentTimeResponse");
    expect(logins()).toBe(2);
  });

  it("NotAuthenticated persistant juste apres un login: bloque, Logout tente, plus aucun login", async () => {
    const blocks: unknown[] = [];
    const s = new VimSession(transport(), creds, { onBlocked: (b) => blocks.push(b) });
    await s.login();
    callReply = ["notauth", "notauth"];
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(logins()).toBe(2);
    expect(s.authRefused).toBe(false);
    expect(s.loginBlocked).toBe(true);
    expect(s.loginError).toBe("session refusee apres login");
    expect(blocks).toEqual([{ refused: false, message: "session refusee apres login" }]);
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.bodies.filter((b) => b.includes("<Logout>"))).toHaveLength(1);
    const before = srv.calls();
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(srv.calls()).toBe(before);
    expect(logins()).toBe(2);
  });

  it("premier appel: login puis rejeu toujours NotAuthenticated, un seul login", async () => {
    const s = new VimSession(transport(), creds);
    callReply = ["notauth", "notauth"];
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(s.loginError).toBe("session refusee apres login");
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(logins()).toBe(1);
  });

  it("onBlocked signale InvalidLogin et les autres echecs de login", async () => {
    const blocks: unknown[] = [];
    loginReply = "invalid";
    await new VimSession(transport(), creds, { onBlocked: (b) => blocks.push(b) }).login().catch(() => undefined);
    loginReply = "hang";
    await new VimSession(transport(), creds, { loginTimeoutMs: 100, onBlocked: (b) => blocks.push(b) })
      .login()
      .catch(() => undefined);
    expect(blocks).toEqual([
      { refused: true, message: "identifiants refuses" },
      { refused: false, message: "timeout apres 100 ms" },
    ]);
  });

  it("session creee bloquee: aucune requete, ni login ni appel, jusqu a resetAuth", async () => {
    const refused = new VimSession(transport(), creds, { blocked: { refused: true, message: "identifiants refuses" } });
    expect(refused.authRefused).toBe(true);
    expect(refused.loginBlocked).toBe(true);
    await expect(refused.login()).rejects.toMatchObject({ fault: "InvalidLogin" });
    await expect(refused.call(CT)).rejects.toMatchObject({ fault: "InvalidLogin" });
    const other = new VimSession(transport(), creds, { blocked: { refused: false, message: "timeout apres 1 ms" } });
    expect(other.authRefused).toBe(false);
    expect(other.loginError).toBe("timeout apres 1 ms");
    await expect(other.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(srv.calls()).toBe(0);
    refused.resetAuth();
    expect((await refused.call(CT)).name).toBe("CurrentTimeResponse");
    expect(logins()).toBe(1);
  });

  it("faute autre que InvalidLogin sur Login: message fixe, sans faultstring du serveur", async () => {
    loginReply = "echo";
    const s = new VimSession(transport(), creds);
    const err = await s.login().then(
      () => {
        throw new Error("expected rejection");
      },
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(VimFault);
    expect(err.message).toBe("faute vCenter SystemError");
    expect(s.authRefused).toBe(false);
    expect(s.loginError).toBe("faute vCenter SystemError");
  });

  it("mot de passe avec TAB renvoye dans la faultstring: rien ne fuit", async () => {
    loginReply = "echo";
    const tabbed = "ab\tcd-S3cretTab";
    const s = new VimSession(transport(), async () => ({ username: "adm@corp.lan", password: tabbed }));
    const err = await s.login().then(
      () => {
        throw new Error("expected rejection");
      },
      (e: Error) => e,
    );
    expect(err.message).toBe("faute vCenter SystemError");
    for (const m of [err.message, s.loginError ?? ""]) {
      expect(m).not.toContain("S3cretTab");
      expect(m).not.toContain("cd-");
    }
  });

  it("Login en timeout: bloque toute reconnexion jusqu a resetAuth", async () => {
    loginReply = "hang";
    const s = new VimSession(transport(), creds, { loginTimeoutMs: 150 });
    await expect(s.call(CT)).rejects.toThrow("timeout apres 150 ms");
    expect(s.loginBlocked).toBe(true);
    expect(s.authRefused).toBe(false);
    expect(s.loginError).toBe("timeout apres 150 ms");
    const before = srv.calls();
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    await expect(s.login()).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(srv.calls()).toBe(before);
    expect(logins()).toBe(1);
    s.resetAuth();
    expect(s.loginBlocked).toBe(false);
    loginReply = "ok";
    expect((await s.call(CT)).name).toBe("CurrentTimeResponse");
    expect(logins()).toBe(2);
  });

  it("Login en erreur reseau: meme blocage", async () => {
    loginReply = "reset";
    const s = new VimSession(transport(), creds);
    await expect(s.call(CT)).rejects.toThrow(/^connexion impossible/);
    expect(s.loginBlocked).toBe(true);
    const before = srv.calls();
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(srv.calls()).toBe(before);
    expect(logins()).toBe(1);
  });

  it("faute autre que InvalidLogin sur Login: meme blocage", async () => {
    loginReply = "echo";
    const s = new VimSession(transport(), creds);
    await expect(s.login()).rejects.toThrow(/SystemError/);
    expect(s.loginBlocked).toBe(true);
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(logins()).toBe(1);
  });

  it("logout appelle Logout puis oublie cookie et cle", async () => {
    const s = new VimSession(transport(), creds);
    await s.login();
    await s.logout();
    expect(srv.bodies.some((b) => b.includes("<Logout>"))).toBe(true);
    expect(s.sessionKey()).toBe("");
  });
});

describe("VimSession, reconnexion concurrente", () => {
  const ok: XmlNode = { name: "CurrentTimeResponse", attrs: {}, children: [], text: "" };
  const sc = parseXml(fixture("RetrieveServiceContent.xml")).children[0].children[0];
  const loginNode = parseXml(fixture("Login.xml")).children[0].children[0];

  const fake = () => {
    let session = 0;
    let loginCount = 0;
    let releaseLogin: (() => void) | undefined;
    let cleared = 0;
    const t: SoapTransport = {
      async call(body: string) {
        if (body.includes("<RetrieveServiceContent>")) return sc;
        if (body.includes("<Login>")) {
          loginCount++;
          await new Promise<void>((r) => {
            releaseLogin = r;
          });
          session++;
          return loginNode;
        }
        const mine = session;
        await new Promise((r) => setTimeout(r, 5));
        if (mine === 0) throw new VimFault("NotAuthenticated");
        return ok;
      },
      clearCookie() {
        cleared++;
      },
    };
    return {
      t,
      logins: () => loginCount,
      cleared: () => cleared,
      release: () => releaseLogin?.(),
    };
  };

  it("N appels en NotAuthenticated partagent un seul login", async () => {
    const f = fake();
    const s = new VimSession(f.t, creds);
    const ps = [s.call(CT), s.call(CT), s.call(CT), s.call(CT)];
    while (f.logins() === 0) await new Promise((r) => setTimeout(r, 2));
    await new Promise((r) => setTimeout(r, 20));
    f.release();
    const res = await Promise.all(ps);
    expect(res.every((n) => n === ok)).toBe(true);
    expect(f.logins()).toBe(1);
    expect(f.cleared()).toBe(1);
  });

  it("appels concurrents pendant un login qui echoue: une seule requete Login", async () => {
    let loginCount = 0;
    let otherCount = 0;
    const t: SoapTransport = {
      async call(body: string) {
        if (body.includes("<RetrieveServiceContent>")) return sc;
        if (body.includes("<Login>")) {
          loginCount++;
          await new Promise((r) => setTimeout(r, 30));
          throw new Error("timeout apres 60000 ms");
        }
        otherCount++;
        await new Promise((r) => setTimeout(r, 5));
        throw new VimFault("NotAuthenticated");
      },
      clearCookie() {},
    };
    const s = new VimSession(t, creds);
    const rs = await Promise.allSettled([s.call(CT), s.call(CT), s.call(CT), s.call(CT)]);
    expect(rs.every((r) => r.status === "rejected")).toBe(true);
    expect(loginCount).toBe(1);
    const others = otherCount;
    await expect(s.call(CT)).rejects.toMatchObject({ fault: "LoginBlocked" });
    expect(otherCount).toBe(others);
    expect(loginCount).toBe(1);
  });

  it("Login recoit son propre timeout de 60 s, les autres appels aucun", async () => {
    const seen: (number | undefined)[] = [];
    const t: SoapTransport = {
      async call(body: string, o?: { timeoutMs?: number }) {
        seen.push(o?.timeoutMs);
        if (body.includes("<RetrieveServiceContent>")) return sc;
        if (body.includes("<Login>")) return loginNode;
        return ok;
      },
      clearCookie() {},
    };
    const s = new VimSession(t, creds);
    await s.login();
    await s.call(CT);
    expect(seen).toEqual([undefined, 60000, undefined]);
  });

  it("un appel parti avant le login et revenu apres ne relance pas de login", async () => {
    const pending: { body: string; resolve: (n: XmlNode) => void; reject: (e: Error) => void }[] = [];
    let loginCount = 0;
    const t: SoapTransport = {
      async call(body: string) {
        if (body.includes("<RetrieveServiceContent>")) return sc;
        if (body.includes("<Login>")) {
          loginCount++;
          return loginNode;
        }
        return new Promise<XmlNode>((resolve, reject) => pending.push({ body, resolve, reject }));
      },
      clearCookie() {},
    };
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const s = new VimSession(t, creds);
    const p1 = s.call(CT);
    const p2 = s.call(CT);
    await tick();
    expect(pending).toHaveLength(2);
    pending.shift()?.reject(new VimFault("NotAuthenticated"));
    await tick();
    expect(loginCount).toBe(1);
    pending.pop()?.resolve(ok);
    expect(await p1).toBe(ok);
    pending.shift()?.reject(new VimFault("NotAuthenticated"));
    await tick();
    expect(loginCount).toBe(1);
    pending.shift()?.resolve(ok);
    expect(await p2).toBe(ok);
  });
});
