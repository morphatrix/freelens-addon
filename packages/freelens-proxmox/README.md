# freelens-proxmox

Freelens extension (API v2, Freelens 2.1.0) for Proxmox VE hosts. Version 0.1.0: package skeleton, the Proxmox entry of the Catalog and an empty page ("Aucun hôte Proxmox").

## Install

1. `pnpm install && pnpm build && pnpm pack` produces `freelens-proxmox-0.1.0.tgz`.
2. In Freelens, Extensions, install the tarball, then restart Freelens completely so the Proxmox entry appears in the Catalog.

## Development

`pnpm test:unit`, `pnpm type:check`, `pnpm biome:check`, `pnpm build`.
