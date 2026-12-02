# Spec Delta

## ADDED Requirements

### Requirement: Accès complet au disque demandé seulement s'il sert
Cairn SHALL signaler l'absence de l'Accès complet au disque (bandeau de l'accueil et de l'écran Sauvegardes, problème
de l'accueil, avertissement de `cairn backup`) seulement si cet accès sert : un chemin de la sélection (dossier suivi
sauvegardé, élément du home, données d'un outil IA sauvegardé) est un emplacement protégé par macOS, s'y trouve ou le
contient, ou la dernière sauvegarde réussie d'une destination a compté des éléments que macOS a refusé de lire. Le
nombre de ces éléments MUST être gardé dans l'état de la destination.

#### Scenario: Sélection sans emplacement protégé
- **WHEN** l'accès est refusé, la sélection ne contient que `/Volumes/workspaces`, `~/.ssh` et les données de Claude Code, et la dernière sauvegarde n'a rien vu refusé
- **THEN** ni bandeau ni problème d'accès complet au disque n'apparaissent, et l'accueil n'est pas en erreur pour cette raison

#### Scenario: Dossier protégé suivi
- **WHEN** l'accès est refusé et `~/Documents/Factures` est un dossier suivi sauvegardé
- **THEN** le bandeau et le problème apparaissent, avec le bouton « Ouvrir les réglages »

#### Scenario: Home suivi en entier
- **WHEN** l'accès est refusé et le home entier est un dossier suivi
- **THEN** le bandeau apparaît, car le home contient `~/Documents` et `~/Downloads`

#### Scenario: Refus constatés pendant une sauvegarde
- **WHEN** l'accès est refusé, la sélection ne touche aucun emplacement connu comme protégé, mais la dernière sauvegarde a compté 3 éléments refusés par macOS
- **THEN** le bandeau et le problème apparaissent, y compris après un redémarrage de l'app

#### Scenario: Accès accordé
- **WHEN** l'accès est accordé
- **THEN** aucun bandeau n'apparaît, quelle que soit la sélection
