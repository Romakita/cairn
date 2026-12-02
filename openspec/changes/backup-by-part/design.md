# Design

## Ordre des parties

`BackupService.parts` construit la liste : home, outils, IA, puis dossiers suivis. L'ordre ne change rien au contenu
d'une version (chaque partie a son sous-dossier).

## Échec d'une partie

Dans `BackupEngine.copy`, l'erreur `rsyncFailed` d'une partie (code rsync bloquant, ou restauration de ses copies de
reprise en échec) est notée dans `failedParts` (`target`, message) et la boucle passe à la partie suivante. Une
annulation ou toute autre erreur (destination disparue, `mkdir` refusé) reste fatale : elles touchent toutes les
parties.

## Version partielle et reprise

`finish` reçoit le résultat de la copie :

- aucune partie réussie : erreur, la version de travail reste incomplète (comportement actuel, reprise ensuite) ;
- des parties en échec : leur dossier dans la version de travail est déplacé (renommage, même volume) dans une
  nouvelle version incomplète `.incomplete-<date>/.cairn-resume/<partie>/1`, puis la version de travail est
  finalisée comme version partielle (manifest `partial: true`, seulement les parties réussies, pas de lien `latest`).
  La sauvegarde suivante reprend la version incomplète : `setAsideForResume` y trouve les copies mises de côté et les
  passe à rsync en `--link-dest`, et les parties réussies partent de la version partielle (`linkSources`).

Le nom de la version incomplète prend une seconde de plus que la version partielle pour ne jamais être identique.
La rétention garde déjà une version partielle tant qu'aucune version complète plus récente n'existe.

## État par partie

`DestinationRunState.parts?: Record<cible, { lastSuccess?, lastFailure?, lastError? }>`. Après une copie, chaque
partie réussie reçoit `lastSuccess` (et perd son erreur), chaque partie en échec `lastFailure` et `lastError`.
`lastSuccess` de la destination n'avance que si toutes les parties ont réussi ; sinon `lastError` résume les parties
en échec et `lastFailure` est posé (la planification attend puis relance, comme pour un échec).

## Interface

La carte « Dernière sauvegarde » liste, sous l'erreur, les parties en échec et la date de la dernière copie réussie
des autres parties quand elle est plus récente que la dernière sauvegarde complète.

## Hors périmètre

Restaurer chaque partie depuis la version la plus récente qui la contient (aujourd'hui l'utilisateur choisit la
version partielle dans la liste).
