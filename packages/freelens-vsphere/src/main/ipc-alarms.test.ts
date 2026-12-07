import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerAdminHandlers } from "./ipc-admin";
import { parseEvaluationExpiry, parseEvaluationHours, parseLicenses } from "./vim/admin";

const state = (key: string, alarm: string, entity: string, type: string, status: string, time: string, ack = false) =>
  `<AlarmState><key>${key}</key><entity type="${type}">${entity}</entity><alarm type="Alarm">${alarm}</alarm><overallStatus>${status}</overallStatus><time>${time}</time><acknowledged>${ack}</acknowledged></AlarmState>`;

const STATES =
  state("1.1", "alarm-1", "group-d1", "Folder", "green", "2026-12-06T10:00:00Z") +
  state("2.1", "alarm-2", "host-9", "HostSystem", "yellow", "2026-12-06T11:00:00Z") +
  state("3.1", "alarm-3", "vm-5", "VirtualMachine", "red", "2026-12-06T09:00:00Z") +
  state("3.2", "alarm-3", "vm-6", "VirtualMachine", "red", "2026-12-06T12:00:00Z", true) +
  state("4.1", "alarm-4", "group-d1", "Folder", "gray", "2026-12-06T13:00:00Z");

const LICENSES =
  `<LicenseManagerLicenseInfo><licenseKey>AAAAA-BBBBB-CCCCC-DDDDD-EEFGH</licenseKey><editionKey>vc.standard</editionKey><name>vCenter Server</name><total>4</total><used>2</used><costUnit>cpuPackage</costUnit>` +
  `<properties><key>expirationDate</key><value xsi:type="xsd:dateTime">2027-02-04T00:00:00Z</value></properties></LicenseManagerLicenseInfo>` +
  `<LicenseManagerLicenseInfo><licenseKey>00000-00000-00000-00000-00000</licenseKey><editionKey>eval</editionKey><name>Product Evaluation</name><total>0</total></LicenseManagerLicenseInfo>`;

function setup() {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const answer = (b: string): string => {
    if (b.includes("<pathSet>triggeredAlarmState</pathSet>"))
      return `<R><returnval><objects><obj type="Folder">group-d1</obj><propSet><name>triggeredAlarmState</name><val>${STATES}</val></propSet></objects></returnval></R>`;
    if (b.includes("<pathSet>info.name</pathSet>"))
      return `<R><returnval>${["alarm-2", "alarm-3", "alarm-4"].map((a) => `<objects><obj type="Alarm">${a}</obj><propSet><name>info.name</name><val>Name of ${a}</val></propSet></objects>`).join("")}</returnval></R>`;
    if (b.includes("<pathSet>name</pathSet>"))
      return `<R><returnval>${["host-9", "vm-5", "group-d1"].map((e) => `<objects><obj type="X">${e}</obj><propSet><name>name</name><val>ent ${e}</val></propSet></objects>`).join("")}</returnval></R>`;
    if (b.includes("<pathSet>licenses</pathSet>"))
      return `<R><returnval><objects><obj type="LicenseManager">LicenseManager</obj><propSet><name>evaluation</name><val><properties><key>expirationHours</key><value>1419</value></properties></val></propSet><propSet><name>licenses</name><val>${LICENSES}</val></propSet></objects></returnval></R>`;
    if (b.includes("<pathSet>overallStatus</pathSet>"))
      return `<R><returnval><objects><obj type="Folder">group-d1</obj><propSet><name>overallStatus</name><val>yellow</val></propSet></objects></returnval></R>`;
    return "<R/>";
  };
  registerAdminHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: {
      get: async () =>
        ({
          serviceContent: async () => ({
            propertyCollector: "pc",
            rootFolder: "group-d1",
            alarmManager: "AlarmManager",
            licenseManager: "LicenseManager",
          }),
          sessionKey: () => "k",
          call: async (b: string) => {
            bodies.push(b);
            return parseXml(answer(b));
          },
        }) as never,
    },
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  return { call, bodies };
}

describe("alarms handlers", () => {
  it("lists non green alarms sorted red, yellow, gray then newest first, with names", async () => {
    const t = setup();
    const list = (await t.call(IPC.alarmsTriggered, "h1")) as { key: string; alarmName: string; entityName: string }[];
    expect(list.map((a) => a.key)).toEqual(["3.2", "3.1", "2.1", "4.1"]);
    expect(list[1]?.alarmName).toBe("Name of alarm-3");
    expect(list[1]?.entityName).toBe("ent vm-5");
    expect(list[0]?.entityName).toBe("vm-6");
    expect(t.bodies.filter((b) => b.includes("<pathSet>info.name</pathSet>"))).toHaveLength(1);
  });

  it("acknowledges and resets to green with the exact bodies", async () => {
    const t = setup();
    await t.call(IPC.alarmAcknowledge, "h1", "alarm-3", "vm-5");
    await t.call(IPC.alarmReset, "h1", "alarm-3", "vm-5");
    expect(t.bodies).toContain(
      `<AcknowledgeAlarm><_this type="AlarmManager">AlarmManager</_this><alarm type="Alarm">alarm-3</alarm><entity type="VirtualMachine">vm-5</entity></AcknowledgeAlarm>`,
    );
    expect(t.bodies).toContain(
      `<SetAlarmStatus><_this type="AlarmManager">AlarmManager</_this><alarm type="Alarm">alarm-3</alarm><entity type="VirtualMachine">vm-5</entity><status>green</status></SetAlarmStatus>`,
    );
  });

  it("refuses malformed references and unknown hosts", async () => {
    const t = setup();
    await expect(t.call(IPC.alarmReset, "h1", "<x/>", "vm-5")).rejects.toThrow("identifiant d alarme invalide");
    await expect(t.call(IPC.alarmAcknowledge, "h1", "alarm-3", "../x")).rejects.toThrow("identifiant d objet invalide");
    await expect(t.call(IPC.alarmAcknowledge, "h2", "alarm-3", "vm-5")).rejects.toThrow("hote inconnu");
    expect(t.bodies.some((b) => b.startsWith("<Acknowledge") || b.startsWith("<SetAlarm"))).toBe(false);
  });
});

describe("licenses and health handlers", () => {
  it("masks the key before it leaves main and reports the evaluation", async () => {
    const t = setup();
    const got = (await t.call(IPC.licensesList, "h1")) as {
      licenses: Record<string, unknown>[];
      evaluationHours?: number;
    };
    expect(got.evaluationHours).toBe(1419);
    expect(got.licenses[0]).toMatchObject({
      name: "vCenter Server",
      edition: "vc.standard",
      keyTail: "EEFGH",
      total: 4,
      used: 2,
      costUnit: "cpuPackage",
      expires: "2027-02-04T00:00:00Z",
    });
    const json = JSON.stringify(got);
    expect(json).not.toContain("AAAAA");
    expect(json).not.toContain("DDDDD");
    expect(json).not.toContain("licenseKey");
  });

  it("reads the overall status of the root folder", async () => {
    expect(await setup().call(IPC.healthRoot, "h1")).toBe("yellow");
  });

  it("masks key-shaped strings in licence names and editions", () => {
    const v = parseXml(
      `<val><LicenseManagerLicenseInfo><licenseKey>x</licenseKey><editionKey>AAAAA-BBBBB-CCCCC-DDDDD-EEFGH</editionKey><name>Key AAAAA-BBBBB-CCCCC-DDDDD-EEFGH</name><total>1</total></LicenseManagerLicenseInfo></val>`,
    );
    const json = JSON.stringify(parseLicenses(v));
    expect(json).toContain("…EEFGH");
    expect(json).not.toMatch(/AAAAA|BBBBB|DDDDD/);
  });

  it("takes the evaluation expiry from expirationDate, else now plus the hours", () => {
    const d = parseXml(
      `<val><properties><key>expirationHours</key><value>1419</value></properties><properties><key>expirationDate</key><value>2027-02-04T00:00:00Z</value></properties></val>`,
    );
    expect(parseEvaluationExpiry(d, 0)).toBe("2027-02-04T00:00:00Z");
    const h = parseXml(`<val><properties><key>expirationHours</key><value>2</value></properties></val>`);
    expect(parseEvaluationExpiry(h, 0)).toBe("1970-01-01T02:00:00.000Z");
    expect(parseEvaluationExpiry(undefined, 0)).toBeUndefined();
  });

  it("parses evaluation minutes when hours are absent, and absent data", () => {
    const v = parseXml(`<val><properties><key>expirationMinutes</key><value>61</value></properties></val>`);
    expect(parseEvaluationHours(v)).toBe(2);
    expect(parseEvaluationHours(undefined)).toBeUndefined();
    expect(parseLicenses(undefined)).toEqual([]);
  });
});
