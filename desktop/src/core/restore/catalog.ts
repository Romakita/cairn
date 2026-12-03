// Catalogue d'une destination pour la restauration : toutes les machines qui y ont sauvegardé, en clair ou dans leur
// image `cairn-<machine>.sparsebundle`, avec l'accès à chaque image (ouverte, verrouillée, mot de passe incorrect,
// occupée) et l'état de chaque version (terminée, partielle, inachevée). Sauvegarder le Mac A, restaurer sur le Mac B.
// Lecture seule : rien n'est créé ni écrit sur la destination ; les images sont attachées en `-readonly`, une image
// déjà attachée sur ce Mac (sauvegarde en cours ici) est reprise telle quelle et jamais détachée.
import path from "node:path";
import { imagesAt, SparseImage } from "../backup/image.ts";
import type { BackupProvider } from "../backup/providers.ts";
import { SMBProvider } from "../backup/providers.ts";
import { providerFor, type SessionDependencies } from "../backup/session.ts";
import { ProviderError } from "../backup/types.ts";
import type { DestinationConfig } from "../config.ts";
import { type RestoreVersion, versionsOnDestination } from "./source.ts";

/** Accès à une image : `open` (versions lues), `locked` (mot de passe inconnu), `wrongPassword`, `busy`, `failed`. */
export type ImageAccess = "open" | "locked" | "wrongPassword" | "busy" | "failed";

export interface CatalogImage {
  /** Nom du fichier (`cairn-<machine>.sparsebundle`). */
  name: string;
  /** Machine de l'image (d'après son nom, compte de son mot de passe dans le Trousseau). */
  machine: string;
  access: ImageAccess;
  /** Message de l'erreur (`failed`, `busy`, `wrongPassword`), sans secret. */
  error: string | null;
}

interface ImageEntry extends CatalogImage {
  image: SparseImage;
  versions: RestoreVersion[];
}

export class RestoreCatalog {
  private readonly provider: BackupProvider;
  private base: string | null = null;
  private plain: RestoreVersion[] = [];
  private readonly images = new Map<string, ImageEntry>();

  constructor(
    readonly destination: DestinationConfig,
    private readonly deps: SessionDependencies,
  ) {
    this.provider = providerFor(destination, deps);
  }

  /** Mot de passe du partage SMB saisi pour cette restauration (le Trousseau d'un Mac neuf est vide). */
  set sharePassword(value: string | null) {
    if (this.provider instanceof SMBProvider) this.provider.password = value;
  }

  /** Une image est utilisée sur un NAS ou si le chiffrement est demandé (comme `DestinationSession`). */
  private get usesImage(): boolean {
    return this.destination.provider === "smb" || this.destination.encrypted;
  }

  /**
   * Monte le partage (sans rien créer) et lit la destination : les versions en clair, puis chaque image, ouverte si son
   * mot de passe est connu (Trousseau, ou `passwords[nom]`), sinon notée verrouillée. Relance `missingPassword` (partage)
   * et `notCreated` (ni dossier ni image) : l'appelant demande le mot de passe ou affiche l'erreur.
   */
  async open(passwords: Readonly<Record<string, string>> = {}): Promise<void> {
    const base = await this.provider.prepare(false);
    this.base = base;
    this.plain = await versionsOnDestination(base);
    if (!this.usesImage) return;
    const options = { secrets: this.deps.secrets, hdiutil: this.deps.hdiutil };
    const found = await imagesAt(base);
    if (found.length === 0 && this.plain.length === 0) throw ProviderError.notCreated(this.destination.id);
    for (const p of found) {
      const image = await SparseImage.existing(p, this.destination.id, options);
      const entry: ImageEntry = {
        name: path.basename(p),
        machine: image.machine,
        access: "locked",
        error: null,
        image,
        versions: [],
      };
      this.images.set(entry.name, entry);
      await this.attach(entry, passwords[entry.name] ?? null);
    }
  }

  /** Ouvre une image avec ce mot de passe (`null` : Trousseau) ; l'erreur est rangée dans son accès, jamais relancée. */
  private async attach(entry: ImageEntry, provided: string | null): Promise<void> {
    if (entry.access === "open") return;
    try {
      const mp = await entry.image.attachForReading(provided);
      entry.versions = (await versionsOnDestination(mp)).map((v) => ({ ...v, image: entry.name }));
      entry.access = "open";
      entry.error = null;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      entry.versions = [];
      entry.access =
        error.reason === "missingImagePassword"
          ? "locked"
          : error.reason === "wrongImagePassword"
            ? "wrongPassword"
            : error.reason === "imageBusy"
              ? "busy"
              : "failed";
      entry.error = entry.access === "locked" ? null : error.message;
    }
  }

  /**
   * Déverrouille (ou réessaie) l'image `name` ; `password` absent : Trousseau. Avec `save`, le mot de passe saisi est
   * rangé dans le Trousseau (compte : la machine de l'image), seulement s'il a ouvert l'image.
   */
  async unlock(name: string, password: string | null, save = false): Promise<ImageAccess> {
    const entry = this.images.get(name);
    if (!entry) throw ProviderError.image(name);
    if (entry.access !== "open") {
      entry.access = "locked";
      await this.attach(entry, password);
    }
    if (entry.access === "open" && save && password !== null) {
      await this.deps.secrets.setImagePassword(this.destination.id, entry.machine, password);
    }
    return entry.access;
  }

  /**
   * Revalide les images ouvertes sur un montage emprunté (sauvegarde en cours sur ce Mac) : détachées depuis par la
   * sauvegarde, elles sont rouvertes en lecture seule (Trousseau), sinon notées verrouillées ou en erreur, jamais
   * laissées « ouvertes » sur un chemin disparu.
   */
  async refresh(): Promise<void> {
    for (const entry of this.images.values()) {
      if (entry.access !== "open" || (await entry.image.borrowedStillAttached())) continue;
      await entry.image.detach();
      entry.access = "locked";
      entry.versions = [];
      await this.attach(entry, null);
    }
  }

  /** Images de la destination, triées par nom. */
  imageList(): CatalogImage[] {
    return [...this.images.values()].map(({ name, machine, access, error }) => ({ name, machine, access, error }));
  }

  /** Versions lisibles : en clair, puis celles des images ouvertes. */
  versions(): RestoreVersion[] {
    return [...this.plain, ...[...this.images.values()].flatMap((e) => e.versions)];
  }

  /** Dossier de la destination (partage monté ou dossier local), `null` avant `open`. */
  get root(): string | null {
    return this.base;
  }

  /** Détache les images que le catalogue a attachées et démonte ce que Cairn a monté. */
  async close(): Promise<void> {
    try {
      for (const e of this.images.values()) await e.image.detach().catch(() => {});
    } finally {
      this.images.clear();
      await this.provider.finish();
    }
  }
}
