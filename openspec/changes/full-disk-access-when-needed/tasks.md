# Tasks

## 1. Core

- [x] 1.1 `full-disk-access.ts` : `PROTECTED_LOCATIONS`, `selectionPaths(config, home)`, `fullDiskAccessNeeded(paths, home, deniedCounts)` ; tests dans `test/core/full-disk-access.test.ts`
- [x] 1.2 `run-state.ts` : `lastPermissionDenied` (lu, écrit, copié) ; `run.ts` l'écrit après une sauvegarde réussie (pas en simulation) ; tests
- [x] 1.3 `hub-state.ts` : `fullDiskAccessNeeded` dans les entrées ; problème seulement si refusé et nécessaire ; test de régression

## 2. App et CLI

- [x] 2.1 `contract.ts` : `access.fullDiskNeeded` ; `main/app.ts` le calcule (sélection + état des destinations) et le passe au hub
- [x] 2.2 `FullDiskAccessBanner` et `BackupScreen` : seulement si refusé et nécessaire ; fixtures, scénario `full-disk-access-unneeded` et e2e de l'accueil
- [x] 2.3 `cairn backup` : avertissement seulement si nécessaire

## 3. Vérification

- [ ] 3.1 `just test`, `just lint`, `openspec validate full-disk-access-when-needed`
- [ ] 3.2 Captures en clair et en sombre de l'accueil avec et sans bandeau (`just shots`)
