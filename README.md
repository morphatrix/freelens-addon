# freelens-addon

Extensions [Freelens](https://freelens.app) (API d'extension v2, Freelens 2.x) pour gérer de l'infrastructure hors Kubernetes depuis Freelens.

| Paquet | Version | Rôle |
|---|---|---|
| [`packages/freelens-proxmox`](packages/freelens-proxmox) | 0.8.0 | Hôtes et clusters Proxmox VE par jeton API : inventaire, actions, consoles, snapshots, sauvegardes, création et édition de VM/CT, stockage, réseau, administration, recherche de VM |
| [`packages/freelens-vsphere`](packages/freelens-vsphere) | 0.8.0 | vCenter VMware vSphere : inventaire, actions, console, snapshots, création et édition de VM, datastores, réseaux, rôles et permissions, recherche de VM par nom ou IP |
| [`packages/freelens-docker`](packages/freelens-docker) | 0.1.8 | Hôtes Docker distants par SSH |

Chaque paquet est autonome et a son propre README (fonctionnalités, droits requis, TLS).

## Construire

Prérequis : Node.js 24 (voir `.nvmrc`) et pnpm, activé par corepack.

```bash
corepack enable
cd packages/freelens-proxmox
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm pack
```

`pnpm pack` produit `freelens-proxmox-<version>.tgz` dans le dossier du paquet. Même procédure pour `freelens-vsphere` et `freelens-docker`.

Autres commandes utiles : `pnpm type:check`, `pnpm biome:check`, `pnpm knip`, `pnpm dev` (build en mode watch).

## Installer dans Freelens

Dans Freelens, ouvrir Extensions et installer le `.tgz` depuis son chemin.

Pour mettre à jour une extension, ne pas la désinstaller : la désinstallation efface les identifiants enregistrés (jetons, mots de passe). Installer la nouvelle version par-dessus.

Les hôtes, adresses et secrets ne sont jamais dans ce dépôt ni dans le `.tgz` : chaque poste les saisit dans Freelens, qui les garde dans son dossier de données ; les secrets passent par le magasin d'identifiants des extensions Freelens (`Common.Credentials`).

## Licence

MIT, voir le fichier `LICENSE` de chaque paquet.
