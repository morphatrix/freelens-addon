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

import { DS_PRIVILEGE, IPC } from "../../common/types";
import { resetTransfers, startTransferListener } from "../transfers-store";
import { DatastoreBrowser, IsoPicker, isoPathOf, sortEntries } from "./datastore-browser";

import type { DsEntry, DsListing } from "../../common/types";

afterEach(() => {
  cleanup();
  resetTransfers();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const e = (name: string, kind: DsEntry["kind"], dir = "", size?: number): DsEntry => ({
  name,
  kind,
  path: dir === "" ? name : `${dir}/${name}`,
  ...(size === undefined ? {} : { size }),
});

const ROOT: DsListing = {
  entries: [e("b.iso", "iso", "", 2048), e("zeta", "folder"), e("alpha", "folder"), e("a.txt", "file", "", 10)],
  truncated: false,
};
const SUB: DsListing = { entries: [e("deb.iso", "iso", "alpha", 4096)], truncated: false };

type Handler = (ch: string, ...a: unknown[]) => unknown;

function setup(handler: Handler, privs: Record<string, boolean> = {}) {
  const listeners: ((ev: unknown, t: unknown) => void)[] = [];
  const invoke = vi.fn(async (ch: string, ...a: unknown[]) => {
    if (ch === IPC.privileges) return { "datastore-1": privs };
    return handler(ch, ...a);
  });
  const ipc = {
    invoke,
    listen: (_c: string, l: (ev: unknown, t: unknown) => void) => {
      listeners.push(l);
      return () => {
        listeners.splice(listeners.indexOf(l), 1);
      };
    },
    emit: (ev: unknown) => {
      for (const l of listeners) l({}, ev);
    },
  };
  return { invoke, listeners, ipc };
}

const browse: Handler = (ch, _h, _d, path) => {
  if (ch === IPC.dsBrowse) return path === "alpha" ? SUB : ROOT;
  return null;
};

const ds = { id: "datastore-1", name: "ds1" };

describe("sortEntries", () => {
  it("puts folders first, then sorts by name", () => {
    expect(sortEntries(ROOT.entries).map((x) => x.name)).toEqual(["alpha", "zeta", "a.txt", "b.iso"]);
  });
});

describe("DatastoreBrowser", () => {
  it("lists the root with folders first, sizes and kinds, then navigates and returns by the breadcrumb", async () => {
    const { invoke, ipc } = setup(browse);
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    const rows = screen.getAllByTestId(/^ds-/).map((r) => r.getAttribute("data-testid"));
    expect(rows).toEqual(["ds-alpha", "ds-zeta", "ds-a.txt", "ds-b.iso"]);
    expect(screen.getByTestId("ds-b.iso").textContent).toContain("2,0 Kio");
    expect(screen.getByTestId("ds-b.iso").textContent).toContain("Image ISO");
    fireEvent.click(screen.getByTestId("ds-alpha").querySelector("button") as HTMLButtonElement);
    await screen.findByText("deb.iso");
    expect(invoke).toHaveBeenCalledWith(IPC.dsBrowse, "h", "datastore-1", "alpha");
    const crumb = screen.getByRole("navigation");
    expect(crumb.textContent).toContain("ds1");
    expect(crumb.textContent).toContain("alpha");
    fireEvent.click(screen.getByText("ds1"));
    await screen.findByText("zeta");
    expect(invoke).toHaveBeenLastCalledWith(IPC.dsBrowse, "h", "datastore-1", "");
  });

  it("shows the truncation notice", async () => {
    const { ipc } = setup(() => ({ entries: [], truncated: true }));
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("Liste tronquée à 2000 entrées");
  });

  it("greys the actions without privilege, with the tooltip", async () => {
    const { ipc } = setup(browse, { [DS_PRIVILEGE.fileManagement]: false, [DS_PRIVILEGE.browse]: true });
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    await waitFor(() => expect((screen.getByText("Téléverser") as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByText("Téléverser") as HTMLButtonElement).title).toBe(
      `droit manquant : ${DS_PRIVILEGE.fileManagement}`,
    );
    expect((screen.getByText("Nouveau dossier") as HTMLButtonElement).disabled).toBe(true);
    for (const b of screen.getAllByText("Supprimer")) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getAllByText("Télécharger")[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it("greys the download without the browse privilege", async () => {
    const { ipc } = setup(browse, { [DS_PRIVILEGE.browse]: false });
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    await waitFor(() => expect((screen.getAllByText("Télécharger")[0] as HTMLButtonElement).disabled).toBe(true));
  });

  it("confirms before deleting, then calls main and shows its refusal", async () => {
    const { invoke, ipc } = setup((ch, ...a) => {
      if (ch === IPC.dsDelete)
        throw new Error("suppression refusee: une VM enregistree utilise ce fichier ou ce dossier");
      return browse(ch, ...a);
    });
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByTestId("ds-a.txt").querySelectorAll("button")[1] as HTMLButtonElement);
    expect(invoke).not.toHaveBeenCalledWith(IPC.dsDelete, expect.anything(), expect.anything(), expect.anything());
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
    await opts.ok();
    expect(invoke).toHaveBeenCalledWith(IPC.dsDelete, "h", "datastore-1", "a.txt");
    expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("une VM enregistrée utilise ce fichier"));
  });

  it("says a folder is deleted with its content, a file is not", async () => {
    const { ipc } = setup(browse);
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByTestId("ds-alpha").querySelectorAll("button")[1] as HTMLButtonElement);
    fireEvent.click(screen.getByTestId("ds-a.txt").querySelectorAll("button")[1] as HTMLButtonElement);
    const text = (i: number) => JSON.stringify(confirmOpen.mock.calls[i]?.[0]);
    expect(text(0)).toContain("et tout son contenu");
    expect(text(1)).not.toContain("tout son contenu");
  });

  it("validates the new folder name and creates it under the current path", async () => {
    const { invoke, ipc } = setup(browse);
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByTestId("ds-alpha").querySelector("button") as HTMLButtonElement);
    await screen.findByText("deb.iso");
    fireEvent.click(screen.getByText("Nouveau dossier"));
    const input = screen.getByLabelText("Nom du dossier");
    fireEvent.change(input, { target: { value: "a/b" } });
    expect((screen.getByText("Créer") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: ".." } });
    expect((screen.getByText("Créer") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "new" } });
    fireEvent.click(screen.getByText("Créer"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.dsMkdir, "h", "datastore-1", "alpha/new"));
  });

  it("asks before replacing, then confirms by token without choosing the file again; cancel sends nothing", async () => {
    const { invoke, ipc } = setup((ch, ...a) => {
      if (ch === IPC.dsUpload) return { exists: "x.iso", token: "tok" };
      if (ch === IPC.dsUploadConfirm) return { id: "t1", name: "x.iso" };
      return browse(ch, ...a);
    });
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByText("Téléverser"));
    await waitFor(() => expect(confirmOpen).toHaveBeenCalled());
    const opts = confirmOpen.mock.calls[0]?.[0] as {
      message: { props: { children: string } };
      ok: () => Promise<void>;
    };
    expect(opts.message.props.children).toBe(
      "Remplacer x.iso ? Si le téléversement est annulé ou échoue, le fichier existant est perdu.",
    );
    expect(notifyError).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith(IPC.dsUploadConfirm, "tok");
    await opts.ok();
    expect(invoke).toHaveBeenLastCalledWith(IPC.dsUploadConfirm, "tok");
    expect(invoke.mock.calls.filter((c) => c[0] === IPC.dsUpload)).toHaveLength(1);
    expect(invoke.mock.calls.filter((c) => c[0] === IPC.dsUpload)[0]).toEqual([IPC.dsUpload, "h", "datastore-1", ""]);
  });

  it("reloads when an upload it started is done, also when the end came before the reply", async () => {
    const { invoke, ipc } = setup((ch, ...a) => (ch === IPC.dsUpload ? { id: "t9", name: "x" } : browse(ch, ...a)));
    const stop = startTransferListener(ipc);
    const count = () => invoke.mock.calls.filter((c) => c[0] === IPC.dsBrowse).length;
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByText("Téléverser"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.dsUpload, "h", "datastore-1", ""));
    const before = count();
    ipc.emit({ id: "other", name: "o", done: 1, total: 1, state: "done" });
    ipc.emit({ id: "t9", name: "x", done: 1, total: 1, state: "done" });
    await waitFor(() => expect(count()).toBe(before + 1));
    stop();
  });

  it("reloads when the done event preceded the upload reply", async () => {
    let ipcRef: ReturnType<typeof setup>["ipc"] | undefined;
    const { invoke, ipc } = setup((ch, ...a) => {
      if (ch === IPC.dsUpload) {
        ipcRef?.emit({ id: "t8", name: "x", done: 1, total: 1, state: "done" });
        return { id: "t8", name: "x" };
      }
      return browse(ch, ...a);
    });
    ipcRef = ipc;
    const stop = startTransferListener(ipc);
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    const before = invoke.mock.calls.filter((c) => c[0] === IPC.dsBrowse).length;
    fireEvent.click(screen.getByText("Téléverser"));
    await waitFor(() => expect(invoke.mock.calls.filter((c) => c[0] === IPC.dsBrowse).length).toBe(before + 1));
    stop();
  });

  it("downloads a file and not a folder", async () => {
    const { invoke, ipc } = setup((ch, ...a) =>
      ch === IPC.dsDownload ? { id: "d1", name: "a.txt" } : browse(ch, ...a),
    );
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    expect(screen.getAllByText("Télécharger")).toHaveLength(2);
    fireEvent.click(screen.getAllByText("Télécharger")[0] as HTMLButtonElement);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.dsDownload, "h", "datastore-1", "a.txt"));
  });

  it("ignores the answer of a path left meanwhile", async () => {
    let release: (l: DsListing) => void = () => undefined;
    const slow = new Promise<DsListing>((r) => {
      release = r;
    });
    const { ipc } = setup((ch, _h, _d, path) => {
      if (ch !== IPC.dsBrowse) return null;
      if (path === "alpha") return slow;
      return ROOT;
    });
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} />);
    await screen.findByText("alpha");
    fireEvent.click(screen.getByTestId("ds-alpha").querySelector("button") as HTMLButtonElement);
    fireEvent.click(screen.getByText("ds1"));
    await screen.findByText("zeta");
    release(SUB);
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText("deb.iso")).toBeNull();
  });

  it("pick mode lists folders and ISO only, and returns [ds] path", async () => {
    const onPick = vi.fn();
    const { ipc } = setup(browse);
    render(<DatastoreBrowser ipc={ipc} hostId="h" ds={ds} onPick={onPick} />);
    await screen.findByText("alpha");
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.queryByText("Téléverser")).toBeNull();
    expect(screen.queryByText("Supprimer")).toBeNull();
    fireEvent.click(screen.getByTestId("ds-alpha").querySelector("button") as HTMLButtonElement);
    await screen.findByText("deb.iso");
    fireEvent.click(screen.getByText("Choisir"));
    expect(onPick).toHaveBeenCalledWith("[ds1] alpha/deb.iso");
    expect(isoPathOf("ds1", "x.iso")).toBe("[ds1] x.iso");
  });
});

describe("IsoPicker", () => {
  it("offers only the datastores the host sees, by inventory name", async () => {
    const { invoke, ipc } = setup((ch, ...a) =>
      ch === IPC.hostVisible ? { datastores: ["datastore-1", "datastore-9"], networks: [] } : browse(ch, ...a),
    );
    const onPick = vi.fn();
    const map = new Map([
      ["datastore-1", ds],
      ["datastore-2", { id: "datastore-2", name: "hidden" }],
    ]);
    render(<IsoPicker ipc={ipc} hostId="h" hostRef="host-9" datastores={map} onPick={onPick} />);
    await screen.findByText("Choisir un datastore");
    expect(invoke).toHaveBeenCalledWith(IPC.hostVisible, "h", "host-9");
    expect(screen.queryByText("hidden")).toBeNull();
    fireEvent.change(screen.getByLabelText("Datastore"), { target: { value: "datastore-1" } });
    await screen.findByText("alpha");
    fireEvent.click(screen.getByTestId("ds-b.iso").querySelector("button") as HTMLButtonElement);
    expect(onPick).toHaveBeenCalledWith("[ds1] b.iso");
  });

  it("clears its error and list when the host changes", async () => {
    const { ipc } = setup((ch, _h, ref) => {
      if (ch !== IPC.hostVisible) return null;
      if (ref === "host-1") throw new Error("session fermee");
      return { datastores: ["datastore-1"], networks: [] };
    });
    const map = new Map([["datastore-1", ds]]);
    const r = render(<IsoPicker ipc={ipc} hostId="h" hostRef="host-1" datastores={map} onPick={vi.fn()} />);
    await screen.findByText("Session fermée, réessayez.");
    r.rerender(<IsoPicker ipc={ipc} hostId="h" hostRef="host-2" datastores={map} onPick={vi.fn()} />);
    await screen.findByText("Choisir un datastore");
    expect(screen.queryByText("Session fermée, réessayez.")).toBeNull();
  });
});
