# Proposal

## Why

Cairn affiche un bandeau rouge « Cairn n'a pas l'Accès complet au disque » et met l'accueil en erreur dès que macOS
refuse cet accès et qu'une destination existe, quelle que soit la sélection. Or une sélection courante (un dossier de
projets, quelques fichiers de configuration du home, les données des outils IA) ne touche aucun emplacement protégé
par macOS : l'avertissement est alors faux, et pousse à donner un accès très large sans raison. En plus, l'app est
signée ad hoc : macOS attache l'autorisation à l'empreinte du code et la redemande à chaque mise à jour.

## What Changes

- L'Accès complet au disque n'est signalé (bandeau de l'accueil et de l'écran Sauvegardes, problème du hub,
  avertissement de `cairn backup`) que s'il sert : la sélection contient un emplacement protégé par macOS, ou la
  dernière sauvegarde d'une destination a compté des éléments que macOS a refusé de lire.
- Le nombre d'éléments refusés par macOS lors de la dernière sauvegarde réussie est gardé dans l'état de chaque
  destination (`lastPermissionDenied`), pour que le signal survive à un redémarrage.
- La signature stable (pour que l'autorisation survive aux mises à jour) est étudiée dans `design.md` ; le
  changement de signature lui-même attend la décision de l'utilisateur.

## Capabilities

### New Capabilities

Aucune.

### Modified Capabilities

- `backup` : l'Accès complet au disque n'est demandé que s'il sert.

## Impact

- `src/core/full-disk-access.ts` : emplacements protégés, chemins de la sélection, règle « nécessaire ».
- `src/core/backup/run-state.ts`, `src/core/backup/run.ts` : `lastPermissionDenied`.
- `src/core/hub-state.ts`, `src/main/app.ts`, `src/shared/contract.ts` : l'état publié dit si l'accès est nécessaire.
- `src/renderer/screens/shell/FullDiskAccessBanner.tsx`, `src/renderer/screens/backup/BackupScreen.tsx`.
- `src/cli/commands/backup.ts` : avertissement seulement s'il sert.
