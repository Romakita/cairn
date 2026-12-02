# Proposal

## Why

Une sauvegarde vers une destination est aujourd'hui tout ou rien : si une seule partie échoue (un dossier suivi de
plusieurs centaines de Go dont rsync refuse un fichier, par exemple), aucune version n'est écrite, y compris pour le
home, les outils et les données des outils IA déjà copiés. L'utilisateur n'a alors aucune sauvegarde restaurable de
son home tant que le plus gros dossier n'est pas passé en entier, et chaque échec repousse la première version
complète. Les parties sont pourtant déjà copiées séparément (un sous-dossier et un rsync chacune) et la restauration
sait déjà choisir ses parties.

## What Changes

- Les parties légères (home, inventaire des outils, outils IA) sont copiées avant les dossiers suivis : elles sont à
  l'abri en quelques minutes.
- L'échec d'une partie (rsync en erreur) n'arrête plus les autres : la copie continue avec les parties suivantes.
- En fin de copie, si des parties ont échoué, les parties réussies forment une version partielle, visible et
  restaurable ; la copie interrompue des parties en échec est gardée dans une version incomplète, reprise à la
  sauvegarde suivante.
- L'état de chaque destination garde un état par partie (dernière réussite, dernier échec et son erreur).
- L'écran de la destination affiche les parties en échec à côté de la date de la dernière sauvegarde complète.
- La destination reste en échec (notification, planification qui relance) tant qu'une partie échoue : la dernière
  sauvegarde complète ne change pas.

## Impact

- `src/core/backup/engine.ts`, `run.ts`, `run-state.ts`, `progress.ts` ; écran `DestinationPage`.
- Format : `runs.json` gagne une clé `parts` (ignorée par la 0.8.0) ; manifest et versions inchangés (une version
  partielle existe déjà pour `--only`).
