/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Installs this checkout in place in Freelens dev, runs the Proxmox entity of
// the Catalog, and checks that the extension's page shows its empty state.
// The empty state needs a profile without Proxmox hosts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appReady, connectApp, installExtension, runProxmoxEntity, waitForProxmoxPage } from "./extension-helpers";

import type { AppSession } from "./extension-helpers";

describe.skipIf(!(await appReady()))("freelens-proxmox integration", () => {
  let session: AppSession | undefined;

  beforeAll(async () => {
    session = await connectApp();
    await installExtension(session, { reinstall: true });
  }, 120 * 1000);

  afterAll(async () => {
    expect((await session?.close()) ?? []).toEqual([]);
  });

  const app = () => {
    if (!session) {
      throw new Error("The app is not connected");
    }

    return session;
  };

  it("installs the extension without errors", () => {
    expect(app().errors()).toEqual([]);
  });

  it("publishes the Proxmox entity in the Catalog", async () => {
    expect(await runProxmoxEntity(app())).toBe("Proxmox");
  });

  it("opens the extension's page and shows the empty state", async () => {
    await waitForProxmoxPage(app());
    await app()
      .window.getByText("Aucun hôte Proxmox", { exact: true })
      .waitFor({ timeout: 60 * 1000 });
  });
});
