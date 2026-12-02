# Design

## Règle

L'accès est **nécessaire** si l'une de ces conditions est vraie :

1. un chemin de la sélection touche un emplacement protégé : il l'est, il est dedans, ou il le contient (suivre tout
   le home contient `~/Documents`) ;
2. la dernière sauvegarde réussie d'une destination a compté au moins un élément refusé par macOS
   (`lastPermissionDenied > 0`) : c'est le filet pour les emplacements que la liste ne connaît pas.

Le bandeau et le problème du hub n'apparaissent que si l'accès est refusé **et** nécessaire. La sonde
(`fullDiskAccess()`) ne change pas.

Chemins de la sélection : dossiers suivis sauvegardés, entrées `[home].include`, chemins des catégories sauvegardées
de chaque outil IA (la racine de Claude Code est le home entier : elle ne compte pas en elle-même). L'inventaire des outils (`tools`) n'est qu'une liste générée : rien à lire.

## Emplacements protégés (relatifs au home)

`Desktop`, `Documents`, `Downloads`, `Library/Mail`, `Library/Messages`, `Library/Safari`, `Library/Containers`,
`Library/Group Containers`, `Library/Mobile Documents` (iCloud Drive), `Library/Calendars`, `Library/Reminders`,
`Library/Application Support/AddressBook`, `Library/Application Support/CallHistoryDB`,
`Library/Application Support/com.apple.TCC`, `Library/Cookies`, `Library/HomeKit`, `Library/Metadata/CoreSpotlight`,
`Library/Suggestions`, `Pictures/Photos Library.photoslibrary`.

La liste n'a pas à être complète : un emplacement oublié fait refuser des éléments à la sauvegarde suivante, ce qui
rend l'accès nécessaire (condition 2) et fait réapparaître le bandeau.

## État publié

`AppSnapshot.access` gagne `fullDiskNeeded: boolean`. Le preload et le main sont construits ensemble : `CONTRACT_VERSION`
ne change pas.

## Signature stable (étude, pas de changement de signature ici)

`scripts/zip.ts` signe ad hoc (`codesign --sign -`), `electron-builder.yml` a `identity: null`. Pour une signature
ad hoc, l'exigence désignée est l'empreinte du code (`cdhash`) : chaque version est une autre app pour macOS, qui
redemande donc l'Accès complet au disque après chaque mise à jour.

Options :

- **Developer ID Application** (programme Apple Developer, 99 $/an) : exigence désignée fondée sur l'équipe et
  l'identifiant du paquet, stable d'une version à l'autre ; permet aussi la notarisation (plus d'alerte Gatekeeper).
- **Certificat auto-signé** (Trousseau › Assistant de certification, type « Signature de code ») gardé hors du dépôt,
  et une exigence désignée explicite (`identifier "…" and certificate leaf = H"<empreinte>"`) : l'autorisation survit
  aux mises à jour tant que le même certificat signe. Gratuit, mais la CI doit détenir la clé privée (secret), et
  Gatekeeper alerte toujours au premier lancement.
- Garder la signature ad hoc : l'autorisation est redemandée à chaque mise à jour. Avec ce changement, le bandeau ne
  s'affiche plus quand l'accès ne sert pas, ce qui limite la gêne.

Décision laissée à l'utilisateur (coût, gestion d'un secret en CI).
