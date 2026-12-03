# Tasks

## 1. Images : lecture seule, erreurs typées

- [x] 1.1 `attachFailure` (`src/core/backup/image.ts`) reconnaît « Authentication error » en anglais et en français et renvoie `ProviderError.wrongImagePassword`. Vérifié par des tests sur des sorties `hdiutil` enregistrées dans `test/core/backup-image.test.ts` (faux mot de passe, EAGAIN, autre erreur).
- [x] 1.2 `SparseImage.attach` accepte `readonly`. Une image déjà attachée sur ce Mac (`hdiutil info -plist`) est réutilisée et marquée « à ne pas détacher ». Vérifié par un test avec un faux `hdiutil` (arguments `-readonly`, aucun `detach` pour une image déjà montée).

## 2. Catalogue de la destination (core)

- [x] 2.1 `src/core/restore/catalog.ts` : `RestoreCatalog.open()` liste les images et les dossiers en clair, ouvre les images dont le mot de passe est connu, et note `locked` ou `busy` pour les autres. Il ne crée ni n'écrit rien. Tests dans `test/core/restore-catalog.test.ts` : deux machines en clair ; image de A seule sur le Mac B ; image chiffrée sans mot de passe ; image occupée.
- [x] 2.2 Versions avec leur état : `complete`, `partial` (manifest `partial`) et `incomplete` (`listIncomplete`, date tirée du nom). `.cairn-resume/` n'est jamais listé. Testé dans `restore-catalog.test.ts`.
- [x] 2.3 `unlock(image, password, save)` : attache l'image seule, gère `wrongPassword` (l'état reste ouvert), et appelle `setImagePassword(destId, machine)` seulement après un attach réussi quand `save` est vrai. `close()` détache seulement ce qu'il a attaché. Tests avec `MemorySecrets` et un faux `hdiutil`.
- [x] 2.4 `openRestoreSource` accepte une version inachevée et se rabat sur les parties présentes. Test dans `test/core/restore.test.ts`.
- [x] 2.5 Ordre : ce Mac en premier, puis l'ordre alphabétique ; versions de la plus récente à la plus ancienne. `defaultVersion` choisit la plus récente version terminée de ce Mac, sinon d'une autre machine. Testé.

## 3. Contrat et process principal

- [x] 3.1 `src/shared/contract.ts` et `schemas.ts` : `RestoreMachineView`, `RestorePlanView.machines` (remplace `versions`), `imagePasswords` et `saveImagePassword` (remplacent `imagePassword`), `access` et `status`. `just lint` (types) passe.
- [x] 3.2 `src/main/restore.ts` : `RestoreController` garde un `RestoreCatalog` par destination ouverte, le ferme quand l'écran se ferme ou change de source, et ne renvoie ni ne journalise jamais les mots de passe. Le lien `image: baseName` présélectionne la machine. Tests dans `test/core/restore-controller.test.ts` (ou la suite existante du main).
- [x] 3.3 Version inachevée : passage au récapitulatif seulement avec une confirmation (`confirmedCall`). Testé.

## 4. Interface

- [x] 4.1 Étape « Version » de `RestoreScreen.tsx` : une carte par machine, avec badge d'accès et d'état, versions, champ mot de passe, case « Enregistrer dans le Trousseau », « Déverrouiller », « Mot de passe incorrect » et « Réessayer ». Textes dans `locales/areas/restore.json`, en anglais et en français. `test/core/ui-texts.test.ts` et `l10n-areas.test.ts` passent.
- [x] 4.2 Avertissement et confirmation avant une version inachevée.
- [x] 4.3 Scénarios de fixtures (`src/renderer/api/fixtures/scenarios.ts`) : plusieurs machines, image verrouillée, mot de passe incorrect, image occupée, version inachevée. Vérifiés dans `just dev-web`. Si la ligne de machine devient un composant de `src/renderer/ui/`, elle a sa story (`test/core/gallery.test.ts`).
- [ ] 4.4 `just shots` : l'écran vérifié en clair et en sombre pour chaque scénario ci-dessus.

## 5. Ligne de commande

- [x] 5.1 `cairn restore --list` et `--machine <nom>` (`src/cli/commands/restore.ts`), avec le mot de passe demandé sans écho pour une image verrouillée si un terminal est là. Tests dans `test/core/cli-restore.test.ts`. Documentation dans `docs/reference.md`.

## 6. Vérification d'ensemble

- [ ] 6.1 `just test`, `just lint` et `just e2e` passent. `openspec validate restore-any-machine` passe.
- [ ] 6.2 Essai réel : sur un second Mac (ou sous un autre nom de machine), la destination « syno » montre la machine source, la déverrouille avec son mot de passe et restaure une version en simulation (`just restore`).
