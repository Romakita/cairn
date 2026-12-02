# Spec Delta

## ADDED Requirements

### Requirement: Sauvegarde par partie
Chaque partie d'une sauvegarde (le home, l'inventaire des outils, chaque outil IA, chaque dossier suivi) SHALL être
copiée et suivie séparément. Les parties légères (home, inventaire, outils IA) MUST être copiées avant les dossiers
suivis. L'échec d'une partie MUST NOT arrêter la copie des autres. Si des parties échouent, les parties réussies SHALL
former une version partielle restaurable, et la copie interrompue des parties en échec SHALL être reprise à la
sauvegarde suivante. L'état de la destination SHALL garder, pour chaque partie, la date de sa dernière réussite et son
dernier échec ; la date de la dernière sauvegarde complète n'avance que si toutes les parties ont réussi.

#### Scenario: Un dossier suivi échoue
- **WHEN** la copie de `folders/workspaces` échoue et celle du home, des outils et des outils IA réussit
- **THEN** une version partielle contenant le home, les outils et les outils IA est écrite, la destination est en échec avec l'erreur de `folders/workspaces`, et l'écran indique que le home a été sauvegardé

#### Scenario: Reprise après l'échec d'une partie
- **WHEN** la sauvegarde suivante démarre
- **THEN** `folders/workspaces` reprend à partir de sa copie interrompue, et les autres parties ne transfèrent que ce qui a changé depuis la version partielle

#### Scenario: Toutes les parties échouent
- **WHEN** aucune partie n'a pu être copiée
- **THEN** aucune version n'est écrite et la version incomplète est gardée pour la reprise
