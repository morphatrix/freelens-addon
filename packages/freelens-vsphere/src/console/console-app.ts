/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Entry of the detached console page. A plain sandboxed window, not Freelens:
// no host modules, no Node, only `window.consoleBridge`.

const app = document.getElementById("app");

if (app) {
  app.textContent = "Connexion…";
}
