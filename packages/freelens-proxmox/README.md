# freelens-proxmox

Extension Freelens (API v2, Freelens 2.1.0) pour hotes Proxmox VE.

## Fonctionnalites 0.7.1

- Hotes Proxmox ajoutes par jeton API.
- Arbre et tableau : noeuds, VM, CT, stockages, avec CPU, memoire, disque et uptime (rafraichis toutes les 5 s).
- Actions sur VM et CT : demarrer, arreter proprement, redemarrer, suspendre, reprendre, forcer l arret (confirmation demandee).
- Taches et journal.
- Snapshots, sauvegardes, restauration et jobs planifies (voir ci-dessous).
- Consoles : shell du noeud et VNC des VM et des CT.
- Creation de VM et de CT (assistants), clonage, conversion en modele, migration et suppression (confirmations).
- Edition de la configuration d un invite : processeur, memoire, disques, cartes reseau et options, avec controle du digest.
- Contenu d un stockage : liste groupee (ISO, templates CT, disques, sauvegardes...), televersement d ISO avec progression, telechargement depuis une URL (somme de controle facultative), templates CT, suppression avec confirmation.
- Reseau d un noeud : interfaces, creation, modification et suppression de bridge, VLAN et bond, diff des changements en attente, « Appliquer » et « Annuler les changements » avec confirmation et avertissement si l interface de l adresse de l hote est touchee.
- Fiche de detail (tiroir de 640 px) : en-tete avec etat, grille d informations compacte avec jauges CPU, memoire et disque, boutons d action (rouges pour les suppressions), listes alignees (materiel, options, snapshots, sauvegardes, contenu de stockage, interfaces reseau) et formulaires aux champs bordes ; sections repliables (etat memorise), seul « Cycle de vie » est ouvert au premier affichage.
- Tableau utilisable tiroir ouvert : colonne Etat de largeur fixe avec pastille, defilement horizontal en dessous de 820 px.

## Administration 0.6.0

- Bouton « Administration » : tiroir a onglets Acces, Pare-feu, HA et Noeud.
- HA : statut du gestionnaire, ressources (etat, essais), regles d affinite de noeud et de ressource (PVE 9, sans groupes HA).
- Noeud : resume (CPU, memoire, rootfs, swap, version, uptime), services (toute action demande confirmation, avertissement renforce pour pveproxy, sshd, pvedaemon, pve-cluster, corosync), mises a jour (liste, actualisation en tache, changelog), depots (lecture seule), certificats (expiration en jours, televersement et suppression du certificat personnalise, avec avertissement de coupure de pveproxy), journal pagine avec filtre sur les lignes chargees.
- Ceph : section visible seulement si le noeud repond a `ceph/status`.
- La cle privee d un certificat est lue dans le renderer, envoyee une fois a main puis effacee ; jamais journalisee.

## Snapshots et sauvegardes

- Snapshots d une VM ou d un CT : liste, creation (nom, description, RAM pour une VM en marche), retour au snapshot et suppression, chacun avec confirmation. La liste se rafraichit a la fin de la tache.
- « Sauvegarder maintenant » sur un invite : stockage, mode (snapshot, suspension, arret), compression et notes.
- Detail d un stockage avec contenu `backup` : section « Sauvegardes » (date, invite, taille, notes, protegee). La section « Sauvegardes » d un invite liste ses sauvegardes sur tous les stockages de sauvegarde.
- Suppression d une sauvegarde : confirmation obligatoire ; une sauvegarde protegee n a pas de bouton « Supprimer ».
- Restauration : bouton « Restaurer » par sauvegarde. Le type (VM ou CT) vient du nom de l archive. L identifiant cible est le prochain libre par defaut (celui de l invite depuis sa propre fiche). Si l identifiant cible existe deja, la boite avertit que son contenu sera remplace et exige de retaper cet identifiant ; seul ce cas envoie `force`. Un resume demande ensuite une derniere confirmation.
- « Sauvegardes planifiees » dans l en-tete : jobs du cluster (actif, planification, stockage, selection, mode, retention, prochaine execution), ajout, modification et suppression (confirmation). Un job ciblant un pool est liste mais non modifiable. Exemples de planification : `sun 01:00`, `*/6:00`, `mon..fri 22:30`.
- Toute operation ouvre le journal de sa tache ; une tache en echec affiche le message de Proxmox.

## Consoles

- Shell du noeud : bouton « Shell » sur un noeud en ligne, terminal xterm via termproxy. Au prompt `login:`, taper `root` (compte Linux du noeud) puis son mot de passe, directement dans le terminal.
- Console graphique des VM et des CT : bouton « Console » sur un invite `running`, ecran noVNC via vncproxy, avec Ctrl+Alt+Suppr et plein ecran. Un onglet par console, ferme avec l onglet.
- « Détacher » (barre de l onglet console VNC) : ouvre la console dans une fenetre separee et redimensionnable, une par invite (hote, noeud, type, vmid), puis ferme l onglet. La fenetre a sa barre d outils (clavier, Ctrl+Alt+Suppr, plein ecran), met l ecran a l echelle de la fenetre, et affiche la raison de la fin de session avec un bouton « Reconnecter ». Le mode clavier choisi dans cette fenetre est retenu separement de celui de l onglet. Elle se ferme avec son hote (supprime ou modifie, desactivation de l extension). Le shell du noeud n est pas detachable.
- Console texte des VM et des CT absente : pvedaemon refuse les jetons API sur le `termproxy` des invites (mesure sur PVE 9.1.1, voir la section « Mesures 0.2 » de la spec) ; la console serie des VM attend le transport SSH. Seul le VNC est expose.
- Le mot de passe RFB a usage unique (VM) ou le ticket (CT) reste en memoire de l onglet ou de la fenetre detachee (la page le recoit du process principal par un pont prive, comme l onglet), jamais journalise ni persiste. Le secret du jeton ne quitte jamais le processus main.

## Installation

1. Télécharger `freelens-proxmox-0.9.0.tgz` depuis la [release `freelens-proxmox-v0.9.0`](https://github.com/morphatrix/freelens-addon/releases/tag/freelens-proxmox-v0.9.0), ou le construire : `pnpm install && pnpm build && pnpm pack`.
2. Dans Freelens, ouvrir Extensions, glisser le tgz sur la page ou coller son chemin absolu, puis Install.
3. Cliquer sur Enable (tarball local, sans checksum).

Procédure complète (vérification SHA256, mise à jour) : [README racine](../../README.md#installer-dans-freelens).

## Bascule entre noeuds

Un hote pointe sur un noeud d un cluster. Si ce noeud tombe, l extension bascule seule sur un autre noeud du cluster.

- Apprentissage : depuis le noeud saisi uniquement, au premier sondage reussi puis toutes les 5 min (`/cluster/status`, puis `GET /nodes/{node}/certificates/info` pour l empreinte SHA-256 de `pveproxy-ssl.pem` si present, sinon `pve-ssl.pem`). Les noeuds de secours sont epingles sur cette empreinte, sans confiance au premier usage. Le noeud saisi garde son mode TLS (CA systeme ou empreinte saisie).
- Droit requis : le jeton doit avoir le droit de lecture des certificats du noeud (voir la visionneuse d API PVE, `GET /nodes/{node}/certificates/info`). Sans lui, aucun noeud de secours n est appris et il n y a pas de bascule. Le role Administrator du jeton ci-dessus suffit.
- Declencheurs : connexion refusee, hote ou reseau injoignable, delai de connexion depasse, connexion reinitialisee. Jamais sur une reponse HTTP (4xx, 5xx, sauf 502/503/504 du noeud saisi, voir ci-dessous), une empreinte differente ou un certificat non approuve. Sur un delai de reponse, un `GET /version` de 3 s sur le noeud actif decide : la bascule n a lieu que s il echoue aussi.
- Un noeud marque hors service n est pas reessaye pendant 60 s. Un seul balayage a la fois par hote ; les requetes concurrentes l attendent. Tous les noeuds hors service : echec immediat jusqu a la fin du delai du noeud saisi.
- Rejeu : un GET est rejoue une fois sur le nouveau noeud ; un POST, PUT ou DELETE seulement si la connexion n a pas pu s etablir.
- Consoles et envois (ISO, etc.) : coupes lors d une bascule, jamais rejoues.
- Pendant une bascule, la liste des hotes et l en-tete affichent `· via <noeud>`. Le noeud saisi est retente toutes les 5 min et reprend la main quand il repond.
- Un noeud de secours dont l empreinte a change est ignore, et l erreur l indique (`pve3 : certificat change`).

Hote publie derriere un repartiteur de charge : quand l IP du noeud local de `/cluster/status` n est pas l adresse saisie (un nom est resolu par DNS), l hote est vu comme derriere un repartiteur. Aucun noeud n est alors retenu comme noeud saisi et tous les noeuds du cluster deviennent noeuds de secours. Un 502, 503 ou 504 de l adresse saisie declenche la bascule si un `GET /version` de 3 s echoue aussi ; un POST, PUT ou DELETE n est pas rejoue, le repartiteur ayant pu le transmettre. Utile seulement si les noeuds sont joignables directement depuis le poste. Un nom DNS qui resout vers plusieurs noeuds (round-robin) est traite de meme ; si la resolution echoue, le noeud saisi appris precedemment est conserve. Un cluster sur reseau dedie (IP corosync de `/cluster/status` differente de l adresse de management saisie) est aussi traite comme derriere un repartiteur : le noeud saisi apparait en plus comme noeud de secours sur son IP corosync, seule la mention `· via <noeud>` en est affectee.

## Creer le jeton

```bash
pveum user add freelens@pve --comment Freelens
pveum acl modify / --users freelens@pve --roles Administrator --propagate 1
pveum user token add freelens@pve app --privsep 0
```

Le secret affiche une seule fois se colle dans le champ « Secret du jeton ». Il est stocke par le magasin d identifiants de Freelens, jamais dans hosts.json, et n est jamais renvoye a l interface.

Des droits plus restreints sont possibles (PVEAuditor + PVEVMAdmin), mais les fonctions a venir (administration) demandent Administrator.

## TLS

- La verification utilise les CA de Node plus le magasin systeme. Une CA interne installee dans le trousseau macOS suffit.
- Sinon, l empreinte SHA-256 du certificat est affichee et peut etre epinglee.
- Un certificat epingle renouvele impose de re-tester la connexion et de re-epingler l empreinte.

## Revocation

```bash
pveum user token remove freelens@pve app
pveum user delete freelens@pve
```

## Feuille de route

- 0.2 : consoles (fait)
- 0.3 : snapshots et sauvegardes (fait)
- 0.4 : creation et edition (fait)
- 0.5 : stockage et reseau (fait)
- 0.6 : administration (0.6.4 : console VNC detachable ; 0.6.5 : lisibilite de la fiche)
- 0.7 : polish de l interface (kit UI, grille d informations, listes alignees, formulaires)
