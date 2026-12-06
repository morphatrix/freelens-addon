# freelens-vsphere

Extension Freelens (API v2, Freelens 2.1.0) pour VMware vCenter.

## Fonctionnalités 0.1.0

- Un ou plusieurs vCenter, avec arbre d'inventaire (datacenters, clusters, hôtes ESXi, VM) et tableau.
- Métriques : CPU, mémoire, état, rafraîchis toutes les 5 s pour le vCenter sélectionné, 30 s pour les autres.
- Actions sur les VM : démarrer, arrêter (hard), suspendre, redémarrer (reset), arrêt et redémarrage de l'OS invité (VMware Tools requis). Confirmation demandée pour toutes sauf le démarrage.
- Actions sur les hôtes : entrer en maintenance, quitter la maintenance (confirmation pour l'entrée).
- Tâches récentes et événements.
- Une action dont le privilège manque au compte est grisée.

## Prérequis

- vCenter 8.0 ou 9.x. ESXi seul, sans vCenter, n'est pas supporté.
- Compte : compte AD via la source d'identité du vCenter, ou compte local SSO. Formats acceptés : `utilisateur@domaine` et `DOMAINE\utilisateur`. SSO fédéré et MFA non supportés.

## Privilèges minimaux

Inventaire, métriques, tâches et événements : rôle en lecture seule (`System.View`, `Read-only`) sur la racine du vCenter, propagé.

| Action                                         | Privilège                          |
| ---------------------------------------------- | ---------------------------------- |
| Démarrer                                       | `VirtualMachine.Interact.PowerOn`  |
| Arrêter, arrêt de l'OS invité                  | `VirtualMachine.Interact.PowerOff` |
| Suspendre                                      | `VirtualMachine.Interact.Suspend`  |
| Redémarrer (reset), redémarrage de l'OS invité | `VirtualMachine.Interact.Reset`    |
| Entrer ou quitter la maintenance               | `Host.Config.Maintenance`          |

Un compte en lecture seule fonctionne : les actions sont simplement grisées.

## TLS

Deux modes, au choix à l'ajout du vCenter.

- Faire confiance à l'autorité du vCenter (VMCA) : l'extension télécharge `/certs/download.zip` sur une connexion épinglée au certificat feuille présenté, et ne retient que les autorités qui ont signé ce certificat feuille. La vérification du nom reste active.
- Épingler le certificat : seule l'empreinte SHA-256 du certificat feuille est acceptée. À reconfirmer à chaque renouvellement du certificat.

Limite 0.1 : une VMCA subordonnée (VMCA qui n'est pas une racine autosignée) n'est pas supportée en mode autorité, utiliser l'épinglage.

## Verrouillage de compte AD

Un compte AD se verrouille après quelques échecs. L'extension n'en tente qu'un :

- après un échec de connexion, plus aucune tentative automatique tant que vous n'avez pas cliqué sur « Reconnecter » ou enregistré un nouveau mot de passe ;
- saisir à nouveau le même mot de passe ne débloque pas ;
- changer l'adresse, le port ou l'utilisateur d'un vCenter existant impose de retaper le mot de passe (le mot de passe stocké n'est jamais envoyé vers une autre cible ou un autre compte).

## Stockage des données

- `hosts.json` (dossier de données de l'extension) : nom, adresse, port, utilisateur, empreinte ou autorité de confiance. Aucun secret.
- Mot de passe : magasin d'identifiants de Freelens, jamais dans `hosts.json`, jamais renvoyé à l'interface.

## Installation

```bash
pnpm install
pnpm build
pnpm pack
```

Produit `freelens-vsphere-0.1.0.tgz`. Dans Freelens, ouvrir Extensions, installer le tgz depuis son chemin, puis cliquer sur Enable (tarball local, sans checksum).
