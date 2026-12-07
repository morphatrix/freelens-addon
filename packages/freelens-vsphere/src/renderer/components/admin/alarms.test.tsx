// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const confirmOpen = vi.fn();
const notifyError = vi.fn();
const notifyOk = vi.fn();

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({
        label,
        disabled,
        title,
        onClick,
      }: {
        label?: string;
        disabled?: boolean;
        title?: string;
        onClick?: () => void;
      }) => (
        <button type="button" disabled={disabled} title={title} onClick={onClick}>
          {label}
        </button>
      ),
      Notifications: { error: (m: string) => notifyError(m), ok: (m: string) => notifyOk(m) },
      ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
    },
  },
}));

import { ALARM_PRIVILEGE, IPC } from "../../../common/types";
import { AdminPage } from "./admin-page";
import { AlarmsSection, filterAlarms } from "./alarms";
import { HealthSection, summarize } from "./health";
import { formatEvaluation, LicensesSection, maskedKey } from "./licenses";

import type { VsAlarm, VsObject } from "../../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const A = (key: string, status: VsAlarm["status"], extra: Partial<VsAlarm> = {}): VsAlarm => ({
  key,
  alarm: `alarm-${key}`,
  alarmName: `Alarme ${key}`,
  entity: "vm-5",
  entityName: "web",
  status,
  time: "2026-12-06T10:00:00Z",
  acknowledged: false,
  ...extra,
});
const ALARMS = [
  A("1", "red"),
  A("2", "yellow", { entity: "host-9", entityName: "esx1" }),
  A("3", "gray", { acknowledged: true }),
];
const store = { selectedHostId: "h", selectedHost: { id: "h", username: "u" }, objects: [] as VsObject[] };

function setupAlarms(opts: { missing?: boolean; fail?: string } = {}) {
  const invoke = vi.fn(async (ch: string, ..._a: unknown[]) => {
    if (ch === IPC.alarmsTriggered) return ALARMS;
    if (ch === IPC.privileges)
      return Object.fromEntries(
        ["vm-5", "host-9"].map((id) => [
          id,
          { [ALARM_PRIVILEGE.acknowledge]: !opts.missing, [ALARM_PRIVILEGE.setStatus]: !opts.missing },
        ]),
      );
    if (opts.fail) throw new Error(opts.fail);
    return undefined;
  });
  render(<AlarmsSection store={store as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />);
  return { invoke };
}

describe("alarms", () => {
  it("filters on alarm, object and status label", () => {
    expect(filterAlarms(ALARMS, "")).toHaveLength(3);
    expect(filterAlarms(ALARMS, "esx1").map((a) => a.key)).toEqual(["2"]);
    expect(filterAlarms(ALARMS, "critique").map((a) => a.key)).toEqual(["1"]);
    expect(filterAlarms(ALARMS, "alarme 3")).toHaveLength(1);
  });

  it("lists the alarms and refreshes on demand", async () => {
    const t = setupAlarms();
    await screen.findByText("Alarme 1");
    expect(screen.getAllByTestId("alarm-row")).toHaveLength(3);
    fireEvent.click(screen.getByText("Actualiser"));
    await waitFor(() => expect(t.invoke.mock.calls.filter((c) => c[0] === IPC.alarmsTriggered)).toHaveLength(2));
  });

  it("disables the actions without the privilege, tooltip naming it", async () => {
    setupAlarms({ missing: true });
    await screen.findByText("Alarme 1");
    const ack = screen.getAllByText("Acquitter")[0] as HTMLButtonElement;
    expect(ack.disabled).toBe(true);
    expect(ack.title).toBe(`droit manquant : ${ALARM_PRIVILEGE.acknowledge}`);
    expect((screen.getAllByText("Remettre au vert")[0] as HTMLButtonElement).title).toBe(
      `droit manquant : ${ALARM_PRIVILEGE.setStatus}`,
    );
  });

  it("acknowledges directly and not twice", async () => {
    const t = setupAlarms();
    await screen.findByText("Alarme 1");
    expect((screen.getAllByText("Acquitter")[2] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getAllByText("Acquitter")[0] as HTMLElement);
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    expect(t.invoke.mock.calls.find((c) => c[0] === IPC.alarmAcknowledge)?.slice(1)).toEqual(["h", "alarm-1", "vm-5"]);
  });

  it("asks before resetting to green", async () => {
    const t = setupAlarms();
    await screen.findByText("Alarme 1");
    fireEvent.click(screen.getAllByText("Remettre au vert")[0] as HTMLElement);
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.alarmReset)).toBe(false);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    expect(t.invoke.mock.calls.find((c) => c[0] === IPC.alarmReset)?.slice(1)).toEqual(["h", "alarm-1", "vm-5"]);
  });

  it("shows the refusal", async () => {
    setupAlarms({ fail: "faute vCenter NoPermission: refuse" });
    fireEvent.click((await screen.findAllByText("Acquitter"))[0] as HTMLElement);
    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(notifyError.mock.calls[0]?.[0]).toContain("NoPermission");
  });
});

describe("licenses", () => {
  it("masks keys and formats the evaluation", () => {
    expect(maskedKey("EFGH1")).toBe("•••••-EFGH1");
    expect(maskedKey("")).toBe("-");
    expect(formatEvaluation(1419)).toBe("59 j 3 h (1419 h)");
    expect(formatEvaluation(5)).toBe("5 h");
    expect(formatEvaluation(0)).toBe("expirée");
  });

  it("shows the evaluation banner only when an evaluation licence is present", async () => {
    const invoke = vi.fn(async () => ({
      licenses: [{ name: "vCenter Server", edition: "vc.standard", keyTail: "EFGH1", total: 0 }],
      evaluationHours: 0,
    }));
    render(<LicensesSection store={store as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />);
    await screen.findByText("vCenter Server");
    expect(screen.queryByTestId("evaluation")).toBeNull();
    expect(screen.queryByText(/illimité/)).toBeNull();
  });

  it("shows licenses read only", async () => {
    const invoke = vi.fn(async () => ({
      licenses: [
        { name: "vCenter Server", edition: "vc.standard", keyTail: "EFGH1", total: 4, used: 2, costUnit: "cpuPackage" },
        { name: "Product Evaluation", edition: "eval", keyTail: "00000", total: 0 },
      ],
      evaluationHours: 1419,
    }));
    render(<LicensesSection store={store as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />);
    await screen.findByText("vCenter Server");
    expect(screen.getByText("•••••-EFGH1")).toBeTruthy();
    expect(screen.getByTestId("evaluation").textContent).toContain("59 j 3 h");
    expect(screen.getByText("2 / 4")).toBeTruthy();
    expect(screen.getByText("évaluation")).toBeTruthy();
    expect(screen.queryByText(/illimité/)).toBeNull();
    expect(screen.queryByRole("button", { name: /modifier|supprimer|ajouter/i })).toBeNull();
  });
});

describe("health", () => {
  const O = (id: string, kind: "host" | "datastore", status?: string): VsObject => ({
    id,
    kind,
    name: id,
    ...(status ? { overallStatus: status } : {}),
  });

  it("counts per color and lists red and yellow, red first", () => {
    const { counts, bad } = summarize([
      O("a", "host", "green"),
      O("b", "host", "yellow"),
      O("c", "host", "red"),
      O("d", "host"),
    ]);
    expect(counts).toEqual({ red: 1, yellow: 1, green: 1, gray: 1 });
    expect(bad.map((o) => o.id)).toEqual(["c", "b"]);
  });

  it("shows the root status and the groups from the inventory, without extra reads", async () => {
    const invoke = vi.fn(async () => "red");
    const s = { ...store, objects: [O("esx1", "host", "red"), O("ds1", "datastore", "green")] };
    render(<HealthSection store={s as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />);
    await waitFor(() => expect(screen.getByTestId("health-root").textContent).toContain("Rouge"));
    expect(screen.getAllByTestId("health-bad")).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("admin tabs", () => {
  it("offers alarms, licenses and health", () => {
    const invoke = vi.fn(async () => []);
    render(<AdminPage store={store as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />);
    for (const l of ["Alarmes", "Licences", "Santé"]) expect(screen.getByRole("tab", { name: l })).toBeTruthy();
  });
});
