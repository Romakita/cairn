## MODIFIED Requirements

### Requirement: Choix de la sauvegarde
Cairn SHALL lister les versions disponibles sur une destination configurée, ou dans un dossier choisi à la main, pour toutes les machines qui y ont sauvegardé, regroupées par machine (celle-ci en premier). Pour chacune, il affiche la date, la machine d'origine, l'architecture, les parties présentes et son état. Une destination chiffrée MUST demander son mot de passe s'il n'est pas dans le Trousseau.

#### Scenario: Nouveau Mac
- **WHEN** Cairn est lancé sur un Mac neuf et que l'utilisateur choisit « Restaurer une sauvegarde » dans l'assistant
- **THEN** il peut se connecter au NAS, choisir une version et voir son contenu avant de restaurer

#### Scenario: Architecture différente
- **WHEN** la version a été faite sur une architecture différente de celle de la machine
- **THEN** Cairn affiche un avertissement avant la restauration

#### Scenario: Sauvegarde d'un autre Mac
- **WHEN** le Mac B ouvre une destination où seul le Mac A a sauvegardé, dans l'image `cairn-A.sparsebundle`
- **THEN** la liste montre la machine A et ses versions (ou son image verrouillée), et rien n'est créé sur la destination

#### Scenario: Plusieurs machines
- **WHEN** la destination contient les sauvegardes des Mac A et B, en images ou en clair
- **THEN** les deux machines sont listées, celle qui restaure en premier, chacune avec ses versions de la plus récente à la plus ancienne

## ADDED Requirements

### Requirement: État de chaque sauvegarde
Chaque version listée MUST porter un état : « terminée », « partielle » (sauvegarde limitée à certaines parties ou à certains outils) ou « inachevée » (interrompue, jamais finalisée). Une image chiffrée dont le mot de passe n'est connu ni du Trousseau ni de la session MUST apparaître comme « verrouillée », avec sa machine, sans ses versions. Une image qu'un autre Mac a ouverte (sauvegarde en cours) MUST apparaître comme « occupée », avec un bouton pour réessayer.

#### Scenario: Version inachevée listée
- **WHEN** la machine A a une sauvegarde interrompue et aucune version terminée
- **THEN** la liste montre pour A une version « inachevée » avec sa date de début, au lieu d'une liste vide

#### Scenario: Image verrouillée
- **WHEN** l'image chiffrée de la machine A est sur la destination et que son mot de passe n'est pas dans le Trousseau de ce Mac
- **THEN** la machine A apparaît « verrouillée », avec un champ pour saisir son mot de passe

#### Scenario: Image occupée par une sauvegarde
- **WHEN** le Mac A sauvegarde dans son image pendant que le Mac B ouvre la destination
- **THEN** la machine A apparaît « occupée — sauvegarde en cours sur un autre Mac », les autres machines restent utilisables, et « Réessayer » relance l'ouverture

#### Scenario: Image lisible sans mot de passe
- **WHEN** l'image de la machine A n'est pas chiffrée, ou que son mot de passe est dans le Trousseau
- **THEN** ses versions sont listées directement, sans rien demander

### Requirement: Déverrouillage d'une image
L'utilisateur SHALL pouvoir déverrouiller une image verrouillée en saisissant son mot de passe dans la liste. Le mot de passe MUST être transmis sur l'entrée standard, jamais en argument, et n'est gardé que pour la session, sauf si l'utilisateur coche « Enregistrer dans le Trousseau » (décochée par défaut). Un mot de passe incorrect MUST afficher un message et laisser réessayer, sans faire échouer la restauration.

#### Scenario: Bon mot de passe
- **WHEN** l'utilisateur saisit le bon mot de passe de l'image de A
- **THEN** l'image s'ouvre en lecture et les versions de A remplacent la ligne « verrouillée »

#### Scenario: Mot de passe incorrect
- **WHEN** le mot de passe saisi est faux
- **THEN** Cairn affiche « Mot de passe incorrect », garde le champ ouvert et les autres machines restent utilisables

#### Scenario: Enregistrement dans le Trousseau
- **WHEN** l'utilisateur coche « Enregistrer dans le Trousseau » et que le mot de passe est bon
- **THEN** le mot de passe est enregistré pour cette destination et la machine de l'image, et l'image n'est plus verrouillée à la prochaine ouverture

### Requirement: Restauration d'une version inachevée
Une version inachevée SHALL pouvoir être choisie, mais Cairn MUST afficher un avertissement indiquant que des fichiers peuvent manquer et demander une confirmation explicite avant le récapitulatif.

#### Scenario: Choix d'une version inachevée
- **WHEN** l'utilisateur choisit une version « inachevée »
- **THEN** Cairn affiche l'avertissement et ne passe au récapitulatif qu'après confirmation

### Requirement: Liste en ligne de commande
`cairn restore --list` SHALL afficher les sauvegardes de la destination : machine, version, état. Une image verrouillée apparaît comme telle, et son mot de passe est demandé sans écho si l'utilisateur veut l'ouvrir. `--machine <nom>` MUST choisir la machine de la version restaurée, ou de la plus récente si aucune version n'est donnée.

#### Scenario: Liste
- **WHEN** l'utilisateur lance `cairn restore --list --destination syno`
- **THEN** Cairn affiche une ligne par version et par image verrouillée, avec la machine et l'état, sans rien restaurer

#### Scenario: Machine choisie
- **WHEN** l'utilisateur lance `cairn restore --destination syno --machine A`
- **THEN** la version restaurée est la plus récente version terminée de la machine A
