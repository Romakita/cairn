# Design

## Context

Motivation : voir `proposal.md`. État actuel du code :

- **Une seule image par session.** `DestinationSession.open(createIfMissing, preferredImage)` (`src/core/backup/session.ts`) monte une image et une seule.
  - Ordre de choix : l'image demandée, puis celle de ce Mac (`SparseImage.forMachine` avec `host.machine()`), puis la première trouvée par `imagesAt(base)`.
  - `versionsOnDestination(root)` (`src/core/restore/source.ts`) liste ensuite les versions de `root/cairn/*`, uniquement dans cette image.
- **Versions inachevées ignorées.** `listVersions` écarte les `.incomplete-*`. La fonction `listIncomplete` existe, mais la restauration ne l'appelle pas.
- **Mot de passe de l'image.**
  - Il vient du Trousseau : service `fr.lenzotti.cairn.image.<destId>`, compte = machine de l'image (`BackupSecrets.imagePassword`). La clé de l'entrée dépend donc déjà de la machine.
  - Il peut aussi être saisi pendant la session (`session.imagePassword`). Il passe sur stdin (`hdiutil attach -stdinpass`).
  - Un mot de passe faux tombe dans `ProviderError.image(output)`, que `src/main/restore.ts` transforme en `ApiError("failed")`.
- **Image occupée.** Une image tenue par un autre processus donne `imageBusy` (EAGAIN), que l'écran ne distingue pas d'une autre erreur.
- **Destinations en clair.** Les dossiers en clair (`usesImage` faux) ont déjà toutes les machines sous `root/cairn/*`.
- **Écran actuel.** La restauration passe par `planRestore` (IPC, schéma zod), qui renvoie `RestorePlanView` : une liste plate `versions[]` et `needsPassword: "share" | "image" | null`.

## Goals / Non-Goals

**Goals :**
- Construire un catalogue de la destination : par machine, sa source (image ou dossier en clair), son état d'accès et ses versions avec leur état.
- Le construire sans rien créer ni écrire sur la destination.
- Déverrouiller une image à la fois, sans fermer celles déjà ouvertes.
- Distinguer « mot de passe incorrect » et « occupée » des autres erreurs de `hdiutil`.

**Non-Goals :**
- Ouvrir plusieurs destinations à la fois.
- Mettre le catalogue en cache entre deux ouvertures de l'écran.
- Restaurer depuis une image ouverte en écriture par un autre Mac (risque d'incohérence) : elle reste « occupée ».

## Decisions

### 1. Un catalogue dans le core, plusieurs images ouvertes par session

**Choix :** ajouter un `RestoreCatalog` dans `src/core/restore/catalog.ts`. Il garde la session de la destination (partage SMB monté une fois) et une table `image → { état, point de montage, machines, versions }`.

- `open()` liste les images (`imagesAt`) et les dossiers en clair.
- Pour chaque image, il cherche le mot de passe : non chiffrée, Trousseau (compte = machine du nom `cairn-<machine>.sparsebundle`), ou mot de passe saisi.
  - Mot de passe connu : l'image est attachée en lecture seule (`-readonly`) et ses versions sont lues.
  - Sinon : elle est notée `locked`, sans être attachée.
- `unlock(image, password, save)` attache cette image seule et met sa ligne à jour.
- `close()` détache tout ce que le catalogue a attaché.

**Pourquoi :** il faut voir toutes les machines en même temps. Rouvrir la session pour chaque image démonterait le partage et l'image précédente.

**Alternative écartée :** un `planRestore` par image, avec un menu « machine ». C'est plus simple, mais on ne voit jamais l'ensemble, et c'est exactement le problème remonté.

**`DestinationSession`** garde son rôle pour la sauvegarde. La restauration n'utilise plus que `prepare` (partage) et `finish`.

### 2. Lecture seule et image déjà montée

**Choix :**
- Toujours attacher en `-readonly` pour la restauration.
- Si l'image est déjà attachée sur ce Mac (sauvegarde en cours ici, visible dans `hdiutil info -plist`), réutiliser son point de montage sans la détacher à la fin.
- EAGAIN (tenue par un autre Mac) donne l'état `busy`.

**Pourquoi :** la restauration ne doit jamais écrire dans l'image, et ne doit pas casser une sauvegarde locale en cours.

### 3. Erreurs de mot de passe typées

**Choix :** `attachFailure` reconnaît la sortie « Authentication error » de `hdiutil` (en anglais et en français, comme `isBusy`) et renvoie `ProviderError.wrongImagePassword(image)`. L'image passe alors à l'état `wrongPassword` (champ rouvert), au lieu de faire échouer l'appel.

**Alternative écartée :** se fier au code de sortie seul. Il n'est pas stable entre les versions de macOS.

### 4. Contrat et IPC

`planRestore` garde son rôle pour l'étape de choix de la source.

- **Vue renvoyée :** `RestorePlanView` garde la liste plate `versions[]` (moins de changements pour l'écran et l'API
  d'exemple) et ajoute `images: RestoreImageView[]`. L'interface regroupe les deux par machine.
  - `RestoreImageView` contient `{ name, machine, thisMac, access: "open" | "locked" | "wrongPassword" | "busy" | "failed", error }`.
  - Chaque version a `{ name, machine, date, status: "complete" | "partial" | "incomplete", image: string | null, thisMac }`
    (`status` remplace `partial`).
  - `needsPassword` se réduit à `"share" | null` : les images ont leur propre accès.
- **Arguments :** `imagePasswords?: Record<string, string>` (clé : nom de l'image), `saveImagePasswords?: string[]` et
  `retryImages?: string[]` (réessayer une image occupée). Ils remplacent `imagePassword?`. Le schéma zod est mis à jour.
- **Mots de passe :** comme aujourd'hui, ils ne sont jamais renvoyés au renderer ni écrits dans le journal.
- **Enregistrement :** il se fait après un attach réussi, via `BackupSecrets.setImagePassword(destId, machine, password)`.
- **Compatibilité :** le lien « Restaurer cette sauvegarde » de la fiche destination (`image: baseName`) reste valide. Il présélectionne la machine de cette image.

### 5. Versions inachevées

**Choix :**
- `listIncomplete` alimente les versions `status: "incomplete"`. La date vient du nom `.incomplete-<horodatage>`.
- La restauration ignore le contenu de `.cairn-resume/` : ce sont des copies de travail, pas une version.
- L'écran affiche l'avertissement et « Restaurer quand même ». `planRestore` ne donne le détail d'une version inachevée
  qu'avec `acceptIncomplete: true` (sinon `needsIncompleteConfirmation: true`). Ce n'est pas `confirmedCall` : rien
  n'est encore écrit à cette étape, la confirmation de la restauration elle-même reste celle d'aujourd'hui.
- `openRestoreSource` accepte un dossier sans manifest final, en se rabattant sur les parties présentes.

### 6. Interface

- **Étape « Version » :** une `Card` par machine. Ce Mac en premier, puis l'ordre alphabétique.
  - En-tête de la carte : nom de la machine, architecture et un `Badge` d'accès (verrouillée = `warning`, occupée = `info`).
  - Corps : les versions (`FolderRow` + `Badge` d'état), ou un `PasswordField` avec la case « Enregistrer dans le Trousseau » et « Déverrouiller », ou « Réessayer ».
- **Composant :** si la ligne de machine sert ailleurs, elle va dans `src/renderer/ui/` avec sa story. Sinon, elle reste dans l'écran.
- **Textes :** dans `locales/areas/restore.json`, en anglais et en français.

### 7. CLI

- `cairn restore --list` affiche le catalogue, trié par machine puis par version.
- `--machine` filtre la machine de la version restaurée.
- `--list` ne demande que le mot de passe du partage ; une image verrouillée y est listée « verrouillée ».
- Sinon, le mot de passe est demandé sans écho pour l'image verrouillée de la machine restaurée (`--machine`, ou ce Mac,
  ou toutes si aucune version n'est lisible : Mac neuf). Un mot de passe faux arrête la commande avec un message.
- Une version inachevée choisie par `--version` est restaurée avec un avertissement.
- `src/core/restore/destination.ts` (`openForRestore`) est supprimé : la CLI et l'app passent par `RestoreCatalog`.

## Risks / Trade-offs

- **[Plusieurs images attachées sur SMB, ce qui est lent]** → On attache seulement les images dont le mot de passe est connu. Le nombre de machines est petit. La progression s'affiche par image (« Ouverture de l'image de A… »).
- **[Le texte d'erreur de `hdiutil` dépend de la langue]** → Les deux langues sont reconnues, avec des tests sur des sorties enregistrées. À défaut, on garde l'erreur générique actuelle.
- **[Une image attachée en lecture seule alors qu'un autre Mac l'écrit]** → EAGAIN donne `busy`. On ne tente jamais de forcer l'ouverture.
- **[Une version inachevée incohérente]** → Avertissement et confirmation obligatoires. Le récapitulatif montre les parties réellement présentes.
- **[Un mot de passe enregistré par erreur dans le Trousseau]** → Case décochée par défaut. L'entrée n'est écrite qu'après un attach réussi.

## Migration Plan

- Aucune donnée à migrer : les images, les dossiers et les entrées du Trousseau gardent leurs noms.
- `RestorePlanView.versions` disparaît au profit de `machines`. Le renderer et le main changent ensemble.
- Retour arrière : revenir au commit précédent. Aucun format sur disque ne change.
