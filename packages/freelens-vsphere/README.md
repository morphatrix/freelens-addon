# freelens-vsphere

Extension Freelens (API v2, Freelens 2.1.0) pour VMware vCenter.

## Fonctionnalités 0.7.2

- Un ou plusieurs vCenter, avec arbre d'inventaire (datacenters, clusters, hôtes ESXi, VM) et tableau.
- Métriques : CPU, mémoire, état, rafraîchis toutes les 5 s pour le vCenter sélectionné uniquement. Les autres vCenter ne sont interrogés que toutes les 30 s, pour leur seul état de connexion (`CurrentTime`), sans métriques.
- Actions sur les VM : démarrer, arrêter (hard), suspendre, redémarrer (reset), arrêt et redémarrage de l'OS invité (VMware Tools requis). Confirmation demandée pour toutes sauf le démarrage.
- Actions sur les hôtes : entrer en maintenance, quitter la maintenance (confirmation pour l'entrée).
- Tâches récentes et événements.
- Tableau utilisable tiroir ouvert : colonne État de largeur fixe, défilement horizontal en dessous de 820 px.
- Fiche de détail (tiroir de 640 px) : en-tête avec état, grille d’informations compacte avec jauges CPU, mémoire et stockage, boutons d’action (rouges pour les suppressions), tableaux alignés (matériel, snapshots, groupes de ports, permissions) et formulaires aux champs bordés ; sections repliables (état mémorisé), seul « Cycle de vie » est ouvert au premier affichage.
- Une action dont le privilège manque au compte est grisée.
- Console des VM allumées : noVNC dans le panneau bas, console détachée dans sa propre fenêtre, ou console web du vCenter dans une fenêtre (voir Console).
- Snapshots : section « Snapshots » dans la fiche d'une VM (voir Snapshots).
- Cycle de vie d'une VM : renommer, supprimer (saisie du nom), notes, conversion en modèle et retour en VM (pool et hôte relus dans le vCenter).
- Matériel : CPU et cœurs par socket, mémoire, disques (agrandir, ajouter en allocation dynamique, retirer avec ou sans suppression du fichier), cartes réseau vmxnet3 (ajouter, changer de réseau standard ou distribué, retirer), ISO d'un datastore (monter, éjecter). VM allumée : CPU et mémoire seulement si l'ajout à chaud est actif, jamais de réduction ni de changement des cœurs par socket (0 s'affiche « auto » et n'est envoyé que si on le modifie). Si la VM pose une question (par exemple lecteur CD verrouillé par l'invité), elle s'affiche dans la section Matériel avec ses choix ; la réponse se donne dans le vSphere Client (pas de réponse depuis l'extension en 0.4).
- Cloner une VM, déployer un modèle, migrer (hôte et/ou datastore, VM éteinte ou allumée).
- Assistant « Nouvelle VM » : nom et système invité (liste fermée), hôte, datastore visible de cet hôte, CPU, mémoire, disque, carte réseau et ISO optionnels, résumé. Dossier des VM du datacenter, pool racine de l'hôte, contrôleur SCSI et carte réseau suivant la recommandation du vCenter pour l'invité (PVSCSI et vmxnet3, LSI Logic SAS et E1000e pour Windows 10 et Server 2019, LSI Logic et E1000e pour « Autre système » ; table de repli si le descripteur manque), firmware par défaut du vCenter, disque thin, lecteur CD SATA. Windows 11 n'est pas proposé (il exige EFI, démarrage sécurisé et vTPM, hors périmètre de la 0.4). La VM n'est pas allumée à la création.
- Navigateur de datastore : parcourir les dossiers, téléverser et télécharger des fichiers (progression et annulation, liste des transferts conservée), créer un dossier, supprimer. La suppression est refusée pour tout fichier appartenant à une VM enregistrée. Les datastore clusters sont gérés.
- Sélecteur d'ISO depuis la ligne CD d'une VM (voir Navigateur de datastore).
- Section « Réseau » d'un hôte ESXi : vSwitches standard, groupes de ports (ajouter, modifier, supprimer), cartes physiques, interfaces VMkernel. Changer le VLAN d'un groupe de ports utilisé par une interface VMkernel ou des VM demande une confirmation explicite ; les groupes de ports uplink sont exclus (heuristique sur le nom).
- Fiches de détail Network et groupe de ports distribué (DV portgroup).
- Onglet « Administration » (voir Administration) : rôles (créer, modifier, supprimer ; rôles système en lecture seule), permissions (par objet, avec héritage, et vue globale), alarmes déclenchées (acquitter, remettre au vert), licences (lecture seule, clés masquées) et santé (état global, hôtes et datastores par couleur).

## Prérequis

- vCenter 8.0 ou 9.x. ESXi seul, sans vCenter, n'est pas supporté.
- Compte : compte AD via la source d'identité du vCenter, ou compte local SSO. Formats acceptés : `utilisateur@domaine` et `DOMAINE\utilisateur`. SSO fédéré et MFA non supportés.

## Privilèges minimaux

Inventaire, métriques, tâches et événements : rôle en lecture seule (`System.View`, `Read-only`) sur la racine du vCenter, propagé.

| Action                                                            | Privilège                                    |
| ----------------------------------------------------------------- | -------------------------------------------- |
| Démarrer                                                          | `VirtualMachine.Interact.PowerOn`            |
| Arrêter, arrêt de l'OS invité                                     | `VirtualMachine.Interact.PowerOff`           |
| Suspendre                                                         | `VirtualMachine.Interact.Suspend`            |
| Redémarrer (reset), redémarrage de l'OS invité                    | `VirtualMachine.Interact.Reset`              |
| Entrer ou quitter la maintenance                                  | `Host.Config.Maintenance`                    |
| Console (noVNC et fenêtre vCenter)                                | `VirtualMachine.Interact.ConsoleInteract`    |
| Créer un snapshot                                                 | `VirtualMachine.State.CreateSnapshot`        |
| Revenir à un snapshot                                             | `VirtualMachine.State.RevertToSnapshot`      |
| Renommer un snapshot                                              | `VirtualMachine.State.RenameSnapshot`        |
| Supprimer, supprimer avec les enfants, tout supprimer, consolider | `VirtualMachine.State.RemoveSnapshot`        |
| Supprimer une VM                                                  | `VirtualMachine.Inventory.Delete`            |
| Renommer une VM                                                   | `VirtualMachine.Config.Rename`               |
| Notes                                                             | `VirtualMachine.Config.Annotation`           |
| Convertir en modèle                                               | `VirtualMachine.Provisioning.MarkAsTemplate` |
| Convertir en VM                                                   | `VirtualMachine.Provisioning.MarkAsVM`       |
| Modifier les CPU                                                  | `VirtualMachine.Config.CPUCount`             |
| Modifier la mémoire                                               | `VirtualMachine.Config.Memory`               |
| Agrandir un disque                                                | `VirtualMachine.Config.DiskExtend`           |
| Ajouter un disque                                                 | `VirtualMachine.Config.AddNewDisk`           |
| Retirer un disque                                                 | `VirtualMachine.Config.RemoveDisk`           |
| Ajouter ou retirer une carte réseau                               | `VirtualMachine.Config.AddRemoveDevice`      |
| Changer le réseau d'une carte                                     | `VirtualMachine.Config.EditDevice`           |
| Monter ou éjecter un ISO                                          | `VirtualMachine.Interact.SetCDMedia`         |
| Cloner une VM                                                     | `VirtualMachine.Provisioning.Clone`          |
| Déployer un modèle                                                | `VirtualMachine.Provisioning.DeployTemplate` |
| Migrer une VM allumée                                             | `Resource.HotMigrate`                        |
| Migrer une VM éteinte                                             | `Resource.ColdMigrate`                       |
| Créer une VM (vérifié sur le dossier des VM du datacenter)        | `VirtualMachine.Inventory.Create`            |
| Parcourir un datastore, téléverser, télécharger                   | `Datastore.Browse`                           |
| Créer un dossier, supprimer des fichiers d'un datastore           | `Datastore.FileManagement`                   |
| Gérer vSwitches, groupes de ports, VMkernel d'un hôte             | `Host.Config.Network`                        |
| Créer, modifier, supprimer un rôle (vérifié sur la racine)        | `Authorization.ModifyRoles`                  |
| Ajouter, modifier, retirer une permission (vérifié sur l'objet)   | `Authorization.ModifyPermissions`            |
| Acquitter une alarme (vérifié sur l'objet de l'alarme)            | `Alarm.Acknowledge`                          |
| Remettre une alarme au vert (vérifié sur l'objet de l'alarme)     | `Alarm.SetStatus`                            |

Un compte en lecture seule fonctionne : les actions sont simplement grisées.

Les privilèges de la 0.4, de la 0.5 et de la 0.6 s'ajoutent aux précédents. Au-delà de ce que l'extension vérifie, le vCenter exige aussi des droits sur les objets cibles (datastore : `Datastore.AllocateSpace`, réseau : `Network.Assign`, pool de ressources : `Resource.AssignVMToPool`) ; un refus apparaît dans la tâche.

Limite : les fonctions de la 0.4 (cycle de vie, matériel, clonage, migration, création) n'ont pas été testées sur un vrai vCenter, uniquement par les tests unitaires et les mesures de lecture du laboratoire.

## Administration

- Rôles et permissions : les rôles système (identifiant négatif) sont en lecture seule ; un rôle utilisé par des permissions ne peut pas être supprimé ; un changement qui retirerait au compte connecté le droit de modifier les permissions demande une confirmation, de même que retirer à un rôle personnalisé le droit de modifier les permissions ou les rôles.
- Alarmes : celles déclenchées sur le vCenter et ses descendants, triées rouge, jaune, inconnu puis par date décroissante, filtrables, actualisées à la demande (pas de rafraîchissement automatique). « Remettre au vert » demande une confirmation.
- Licences : lecture seule. Les clés sont masquées avant de quitter le processus principal : seuls les 5 derniers caractères sont affichés, la clé complète n'est ni transmise ni journalisée. Une licence d'évaluation est affichée « évaluation » avec sa date d'expiration.
- Santé : état global du vCenter (dossier racine), hôtes et datastores comptés par couleur, avec la liste des rouges et des jaunes.
- Hors périmètre : services de l'appliance (VAMI), sauvegarde, certificats.
- Limite : les écritures de l'administration (rôles, permissions, alarmes) n'ont pas été testées sur un vrai vCenter, uniquement par les tests unitaires et les mesures de lecture du laboratoire.

## Navigateur de datastore

- Parcourir, créer un dossier, supprimer (confirmation ; refusé pour tout fichier d'une VM enregistrée), téléverser, télécharger avec progression et annulation. La liste des transferts est conservée.
- Sur un datastore vSAN ou vVol, les VM sont nommées par UUID de namespace : la correspondance avec les VM enregistrées ne peut pas se faire. La suppression d'un dossier à la racine, ou d'un dossier contenant un `.vmx`, y est donc refusée (supprimer depuis le vSphere Client). Un dossier de VM imbriqué plus profondément n'est pas détecté.
- Écraser un fichier existant au téléversement demande une confirmation liée au fichier choisi (jeton à usage unique).
- Les transferts passent par le cookie de session vim25 en HTTPS, avec la même vérification TLS que le reste ; le cookie n'est jamais exposé à l'interface. Les fichiers `.part` sont créés en exclusif, mode 0600. Les transferts sont annulés à la désactivation de l'extension ou au changement d'hôte.
- Un téléversement interrompu peut laisser un fichier partiel sur le datastore.
- Sélecteur d'ISO : depuis la ligne CD d'une VM, choisir un ISO dans les datastores au lieu de saisir son chemin.

Limite : la lecture des DVS et les écritures sur les groupes de ports n'ont pas encore été testées sur un vrai vCenter.

## Console

Boutons « Console » et « Console vCenter » dans la fiche d'une VM allumée, grisés si la VM est éteinte ou si le privilège `VirtualMachine.Interact.ConsoleInteract` manque.

- « Console » : onglet « Console : <nom> » dans le panneau bas, un seul par VM. L'extension demande un ticket webmks au vCenter (`AcquireTicket`), puis ouvre `wss://<esxi>:<port>/ticket/<ticket>` (hôte et port viennent du ticket, 443 en pratique) depuis le process principal de Freelens ; noVNC tourne dans l'onglet, aucun ticket ni mot de passe n'arrive dans l'interface. Le poste doit joindre les ESXi sur le port du ticket, TCP 443 en pratique (pas seulement le vCenter). Le certificat de l'ESXi est accepté si son empreinte SHA-1 correspond à celle renvoyée par le vCenter avec le ticket, ou s'il est signé par la VMCA retenue pour ce vCenter (nom non vérifié : l'adresse vient du vCenter), ou s'il est signé par une autorité du système et porte le nom ou l'adresse utilisé pour la connexion. Un certificat public pour un autre nom est refusé.
- « Console vCenter » : fenêtre séparée sur la console web du vCenter, en secours (proposée aussi sur « ESXi injoignable » ou « certificat ESXi non reconnu »). Connexion SSO à saisir dans la fenêtre, session non conservée à la fermeture. La fenêtre ne navigue que vers le vCenter, refuse les téléchargements et les permissions (sauf l'écriture dans le presse-papier).
- « Détacher » (barre de l'onglet console) : ouvre la console dans une fenêtre séparée et redimensionnable, une par VM, puis ferme l'onglet. La fenêtre a sa barre d'outils (clavier, Ctrl+Alt+Suppr, plein écran), met l'écran à l'échelle de la fenêtre, et affiche la raison de la fin de session avec un bouton « Reconnecter ». Le mode clavier choisi dans cette fenêtre est retenu séparément de celui de l'onglet. Elle se ferme avec son hôte (vCenter supprimé ou modifié, désactivation de l'extension). Le ticket reste dans le process principal comme pour l'onglet.
- Mode clavier, retenu par VM : « position physique » (scancodes, la disposition du clavier invité décide) ou « caractères » (keysyms, invité en clavier US, accents possiblement perdus).
- Limites clavier mesurées (ESXi, invité Debian en AZERTY) : l'ESXi convertit les keysyms avec une disposition US, sans événements de touche QEMU ; en mode « position physique » l'extension envoie le keysym de la position US, ce qui donne les bonnes lettres, chiffres et ponctuation dans l'invité. La touche ISO `<>` n'a pas d'équivalent US et n'est pas transmise correctement ; Option droite agit comme AltGr.
- Les consoles d'un vCenter supprimé ou modifié se ferment ; désactiver l'extension les coupe.

## Snapshots

Section « Snapshots » dans la fiche d'une VM, masquée pour les modèles (templates).

- Arbre des snapshots, le snapshot courant est repéré.
- Créer : nom, description, avec la mémoire (VM allumée) et avec mise au repos du système de fichiers (quiesce, VMware Tools requis).
- Revenir : retour à un snapshot. Un snapshot pris avec la mémoire ramène la VM allumée ; sans la mémoire, la VM reste éteinte (comportement par défaut de vSphere, suppressPowerOn=false). Confirmation demandée.
- Renommer.
- Supprimer un snapshot, supprimer avec ses enfants, tout supprimer. Confirmation demandée.
- Consolider les disques, proposé seulement quand le vCenter signale que la consolidation est nécessaire. Confirmation demandée.
- Chaque bouton dont le privilège manque est grisé, avec le privilège manquant en infobulle.

Limite : l'analyse de l'arbre n'a pas encore été vérifiée sur un vrai vCenter avec des snapshots (couverte par les tests unitaires uniquement).

## TLS

Un certificat reconnu par les autorités du système (ou de Node) est accepté sans question. Le choix ci-dessous n'est proposé que si le certificat présenté n'est pas reconnu.

- Faire confiance à l'autorité du vCenter (VMCA) : l'extension télécharge `/certs/download.zip` sur une connexion épinglée au certificat feuille présenté, et ne retient que les autorités qui ont signé ce certificat feuille. La vérification du nom reste active.
- Épingler le certificat : seule l'empreinte SHA-256 du certificat feuille est acceptée. À reconfirmer à chaque renouvellement du certificat.

Limite 0.1 : une VMCA subordonnée (VMCA qui n'est pas une racine autosignée) n'est pas supportée en mode autorité, utiliser l'épinglage.

## Verrouillage de compte AD

Un compte AD se verrouille après quelques échecs. L'extension n'en tente qu'un :

- un vCenter bloqué après un échec de connexion (mot de passe refusé, délai dépassé, erreur réseau pendant le login, session refusée juste après le login) le reste, y compris après un redémarrage de Freelens (état conservé dans `auth-state.json`) ;
- il n'est débloqué que par « Reconnecter » (avec confirmation quand le mot de passe a été refusé, puisque le même mot de passe repart), par un « Tester » réussi avec le mot de passe enregistré, ou en enregistrant un nouveau mot de passe ou une nouvelle cible (adresse, port, utilisateur) ;
- ressaisir le même mot de passe ou ne changer que la confiance TLS (empreinte, autorité) ne débloque pas ;
- changer l'adresse, le port ou l'utilisateur d'un vCenter existant impose de retaper le mot de passe (le mot de passe stocké n'est jamais envoyé vers une autre cible ou un autre compte).

## Stockage des données

- `hosts.json` (dossier de données de l'extension) : nom, adresse, port, utilisateur, empreinte ou autorité de confiance. Aucun secret.
- `auth-state.json` (même dossier) : vCenter bloqués après un échec de connexion, avec le message d'erreur. Aucun secret. S'il est illisible, tous les vCenter enregistrés démarrent bloqués (« état de blocage illisible », « Reconnecter » demande confirmation comme pour un mot de passe refusé) et le fichier est conservé en `auth-state.json.corrupt`.
- Mot de passe : magasin d'identifiants de Freelens, jamais dans `hosts.json`, jamais renvoyé à l'interface.

## Installation

```bash
pnpm install
pnpm build
pnpm pack
```

Produit `freelens-vsphere-0.8.1.tgz`, aussi publié dans la [release `freelens-vsphere-v0.8.1`](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-vsphere-v0.8.1) (procédure complète : [README racine](../../README.md#installer-dans-freelens)). Dans Freelens, ouvrir Extensions, installer le tgz depuis son chemin, puis cliquer sur Enable (tarball local, sans checksum).
