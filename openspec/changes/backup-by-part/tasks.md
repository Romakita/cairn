# Tasks

## 1. Core

- [x] 1.1 `run.ts` : parties légères d'abord (home, outils, IA, puis dossiers) ; test
- [x] 1.2 `engine.ts` : `failedParts` dans `CopyResult`/`BackupOutcome`, la copie continue après un `rsyncFailed` ; tests
- [x] 1.3 `engine.ts` : `finish` finalise les parties réussies en version partielle et garde les copies en échec dans une version incomplète reprise ensuite ; tests (dont la reprise)
- [x] 1.4 `run-state.ts` : `parts` (lu, écrit, copié) ; `run.ts` le met à jour et ne pose `lastSuccess` que si tout a réussi ; tests

## 2. Interface

- [x] 2.1 `DestinationPage` : parties en échec et parties sauvegardées depuis ; textes en/fr ; fixture

## 3. Vérification

- [x] 3.1 `just test`, `just lint`, `openspec validate backup-by-part`
