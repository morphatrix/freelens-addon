# freelens-addon

Extensions [Freelens](https://freelens.app) (API d'extension v2, Freelens 2.x) pour gérer de l'infrastructure hors Kubernetes depuis Freelens.

| Paquet | Version | Rôle |
|---|---|---|
| [`packages/freelens-proxmox`](packages/freelens-proxmox) | 0.9.1 | Hôtes et clusters Proxmox VE par jeton API : inventaire, actions, consoles, snapshots, sauvegardes, création et édition de VM/CT, stockage, réseau, administration, recherche de VM, bascule automatique entre nœuds du cluster |
| [`packages/freelens-vsphere`](packages/freelens-vsphere) | 0.8.1 | vCenter VMware vSphere : inventaire, actions, console, snapshots, création et édition de VM, datastores, réseaux, rôles et permissions, recherche de VM par nom ou IP |
| [`packages/freelens-docker`](packages/freelens-docker) | 0.1.9 | Hôtes Docker distants par SSH |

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

À chaque nouvelle version, publier une release : `pnpm pack` dans le paquet, puis `shasum -a 256 <paquet>-<version>.tgz > SHA256SUMS` et `gh release create <paquet>-v<version> <paquet>-<version>.tgz SHA256SUMS`, et mettre à jour le tableau ci-dessous.

Autres commandes utiles : `pnpm type:check`, `pnpm biome:check`, `pnpm knip`, `pnpm dev` (build en mode watch).

## Installer dans Freelens

Les paquets prêts à installer (`.tgz`) sont publiés dans les [Releases GitHub](https://github.com/morphatrix/freelens-addon/releases) : une release par paquet et par version, tag `<paquet>-v<version>`, avec le `.tgz` et son fichier `SHA256SUMS`.

| Paquet | Dernière version | Release |
|---|---|---|
| Proxmox | [`freelens-proxmox-0.9.1.tgz`](https://github.com/morphatrix/freelens-addon/releases/download/freelens-proxmox-v0.9.1/freelens-proxmox-0.9.1.tgz) | [`freelens-proxmox-v0.9.1`](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-proxmox-v0.9.1) |
| vSphere | [`freelens-vsphere-0.8.1.tgz`](https://github.com/morphatrix/freelens-addon/releases/download/freelens-vsphere-v0.8.1/freelens-vsphere-0.8.1.tgz) | [`freelens-vsphere-v0.8.1`](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-vsphere-v0.8.1) |
| Docker | [`freelens-docker-0.1.9.tgz`](https://github.com/morphatrix/freelens-addon/releases/download/freelens-docker-v0.1.9/freelens-docker-0.1.9.tgz) | [`freelens-docker-v0.1.9`](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-docker-v0.1.9) |

Prérequis : Freelens 2.x (API d'extension v2).

1. Télécharger le `.tgz` et ses empreintes, par exemple pour Proxmox :

   ```bash
   curl -fLO https://github.com/morphatrix/freelens-addon/releases/download/freelens-proxmox-v0.9.1/freelens-proxmox-0.9.1.tgz
   curl -fLO https://github.com/morphatrix/freelens-addon/releases/download/freelens-proxmox-v0.9.1/SHA256SUMS
   ```

   ou avec la CLI GitHub :

   ```bash
   gh release download freelens-proxmox-v0.9.1 -R morphatrix/freelens-addon
   ```

2. Vérifier l'empreinte :

   ```bash
   shasum -a 256 -c SHA256SUMS
   ```

3. Dans Freelens, ouvrir **Extensions**, puis glisser le `.tgz` sur la page, ou coller son chemin absolu dans le champ d'installation et cliquer sur **Install**.
4. Cliquer sur **Enable** si l'extension n'est pas activée (tarball local, sans checksum côté Freelens).
5. Quitter et relancer Freelens complètement : les entrées du Catalog (Docker notamment) n'apparaissent qu'au redémarrage.

Le `.tgz` peut aussi être construit depuis les sources, voir [Construire](#construire).

### Mettre à jour

Installer le `.tgz` de la nouvelle version par-dessus, de la même façon. Ne pas désinstaller l'extension avant : la désinstallation efface les identifiants enregistrés (jetons, mots de passe).

### Données et secrets

Les hôtes, adresses et secrets ne sont jamais dans ce dépôt ni dans le `.tgz` : chaque poste les saisit dans Freelens, qui les garde dans son dossier de données ; les secrets passent par le magasin d'identifiants des extensions Freelens (`Common.Credentials`).

## Licence

MIT, voir le fichier `LICENSE` de chaque paquet.
