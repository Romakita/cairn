## Why

L'objectif de Cairn est de pouvoir sauvegarder un Mac A et restaurer sa sauvegarde sur un Mac B. Ce n'est pas possible aujourd'hui pour une destination en image (NAS en SMB, disque chiffré) :

- Sur le Mac B, la restauration ouvre une seule image : celle du Mac B, ou à défaut la première par ordre alphabétique.
- Elle ne liste que les versions terminées de cette image.
- Si le mot de passe n'est pas dans le Trousseau, elle bloque. Un mot de passe faux finit en erreur « failed », sans pouvoir réessayer.

Résultat : depuis un autre Mac, on ne voit pas les sauvegardes de la machine source, et on ne sait pas pourquoi.

## What Changes

- **Lister toutes les sauvegardes de la destination, pour toutes les machines** : les versions en clair et celles de chaque image `cairn-<machine>.sparsebundle`, regroupées par machine.
- **Afficher l'état de chaque sauvegarde** :
  - « terminée » ;
  - « partielle » (`--only` ou `--tool`) ;
  - « inachevée » (`.incomplete-*`, avec sa date) ;
  - « verrouillée » (image chiffrée dont le mot de passe n'est pas connu sur ce Mac : ni dans le Trousseau, ni saisi pendant la session).
- **Déverrouiller une image sur place** :
  - Chaque image verrouillée affiche un champ mot de passe. La valider ouvre l'image et ajoute ses versions à la liste.
  - Un mot de passe faux affiche un message clair et laisse réessayer. Il ne fait plus échouer la restauration.
  - Une case « Enregistrer dans le Trousseau » est proposée, décochée par défaut. Le compte de l'entrée est la machine de l'image, comme pour la sauvegarde.
- **Restaurer une version inachevée** : elle est visible et peut être restaurée, mais seulement après un avertissement explicite (des fichiers peuvent manquer).
- **Ligne de commande** : `cairn restore --list` affiche la même liste (machine, version, état). `--machine <nom>` choisit la machine de la version demandée.

## Capabilities

### New Capabilities

Aucune.

### Modified Capabilities

- `restore` : l'exigence « Choix de la sauvegarde » change. Elle couvre désormais toutes les machines, l'état de chaque version, le déverrouillage d'une image et les versions inachevées.

## Impact

- **Core** :
  - `src/core/restore/` : `source.ts`, `destination.ts`. Une nouvelle fonction liste les images et leur état sans les ouvrir.
  - `src/core/backup/` : `session.ts` (ouvrir une image précise, puis une autre), `image.ts` (mot de passe faux distingué d'une autre erreur `hdiutil`) et `versions.ts` (`listIncomplete`).
- **Process principal et contrat** :
  - `src/main/restore.ts`.
  - `src/shared/contract.ts` et `schemas.ts` : vue des sauvegardes par machine avec leur état, mot de passe d'une image précise, erreur « mot de passe incorrect ».
- **Interface** : `src/renderer/screens/restore/RestoreScreen.tsx` (étape de choix de la version), textes dans `locales/areas/restore.json`, nouveau composant de ligne avec sa story s'il est réutilisable.
- **CLI** : `src/cli/commands/restore.ts`.
- **Trousseau** : enregistrement facultatif du mot de passe d'une image. Les entrées existantes ne changent pas.
- **Hors périmètre** :
  - Restaurer plusieurs machines à la fois.
  - Changer le mot de passe d'une image.
  - Copier une sauvegarde d'une machine vers l'image d'une autre.
