// Image disque sparsebundle APFS posée sur la destination, chiffrée en AES-256 si demandé (port de `SparseImage`,
// Providers.swift). Commandes exactes de la 0.8.0 (parity/platform.md §2.1) : `/usr/bin/hdiutil`, `LC_ALL=C LANG=C`,
// mot de passe sur stdin terminé par `\0`, jamais en argument.
import { randomInt } from "node:crypto";
import path from "node:path";
import { readdir, stat } from "../fs-promises.ts";
import { run } from "../process.ts";
import type { BackupSecrets } from "./secrets.ts";
import { ProviderError } from "./types.ts";

export const HDIUTIL = "/usr/bin/hdiutil";
export const PLUTIL = "/usr/bin/plutil";

/** Résultat d'une commande hdiutil : code et sortie (stdout puis stderr, comme un seul tuyau en Swift). */
export interface HdiutilResult {
  code: number;
  output: string;
}

export type HdiutilRunner = (args: readonly string[], stdin?: string) => Promise<HdiutilResult>;

/** L'avertissement « -nobrowse is deprecated » n'apporte rien au message d'erreur. */
export function cleanHdiutilOutput(text: string): string {
  return text
    .split("\n")
    .filter((l) => !l.includes("WARNING:") || !l.includes("deprecated"))
    .join("\n");
}

/** hdiutil réel : messages en anglais, mot de passe sur stdin terminé par `\0`. */
export const runHdiutil: HdiutilRunner = async (args, stdin) => {
  try {
    const r = await run(HDIUTIL, args, {
      extraEnv: { LC_ALL: "C", LANG: "C" },
      stdin: stdin === undefined ? undefined : `${stdin}\0`,
    });
    const output = [r.stdout, r.stderrTail.join("\n")].filter((s) => s.length > 0).join("\n");
    return { code: r.code ?? 127, output: cleanHdiutilOutput(output) };
  } catch {
    return { code: 127, output: "" };
  }
};

/** Points de montage d'une sortie `hdiutil attach -plist` (converti par `plutil`). */
export async function mountPointsFromPlist(plist: string): Promise<string[]> {
  const start = plist.indexOf("<?xml");
  const xml = start >= 0 ? plist.slice(start) : plist;
  try {
    const r = await run(PLUTIL, ["-convert", "json", "-o", "-", "-"], { stdin: xml, stderr: "ignore" });
    if (r.code !== 0) return [];
    const value = JSON.parse(r.stdout) as { "system-entities"?: Array<{ "mount-point"?: unknown }> };
    return (value["system-entities"] ?? [])
      .map((e) => e["mount-point"])
      .filter((m): m is string => typeof m === "string");
  } catch {
    return [];
  }
}

/** Réponse EAGAIN de hdiutil, en anglais ou en français (il répond parfois dans la langue du Mac malgré LC_ALL). */
function isBusy(output: string): boolean {
  return ["Resource temporarily unavailable", "Ressources temporairement indisponibles"].some((b) =>
    output.includes(b),
  );
}

/** Mot de passe refusé par hdiutil (« Authentication error »), en anglais ou en français. */
function isWrongPassword(output: string): boolean {
  return /Authentication error|Erreur d['’]authentification/i.test(output);
}

/**
 * Erreur d'un `hdiutil attach` raté. EAGAIN : le verrou de l'image est tenu par un autre processus (une sauvegarde en
 * cours, ici ou sur un autre Mac). « Authentication error » : mot de passe incorrect.
 */
export function attachFailure(output: string, imagePath: string): ProviderError {
  if (isBusy(output)) return ProviderError.imageBusy(imagePath);
  if (isWrongPassword(output)) return ProviderError.wrongImagePassword(imagePath);
  return ProviderError.image(output.trim());
}

/** Point de montage d'une image déjà attachée sur ce Mac, d'après `hdiutil info -plist` (`null` sinon). */
export async function attachedMountPoint(hdiutil: HdiutilRunner, imagePath: string): Promise<string | null> {
  const r = await hdiutil(["info", "-plist"]);
  if (r.code !== 0) return null;
  const start = r.output.indexOf("<?xml");
  try {
    const conv = await run(PLUTIL, ["-convert", "json", "-o", "-", "-"], {
      stdin: start >= 0 ? r.output.slice(start) : r.output,
      stderr: "ignore",
    });
    if (conv.code !== 0) return null;
    const info = JSON.parse(conv.stdout) as {
      images?: Array<{ "image-path"?: unknown; "system-entities"?: Array<{ "mount-point"?: unknown }> }>;
    };
    const wanted = path.resolve(imagePath);
    for (const image of info.images ?? []) {
      if (typeof image["image-path"] !== "string" || path.resolve(image["image-path"]) !== wanted) continue;
      const mp = (image["system-entities"] ?? []).map((e) => e["mount-point"]).find((m) => typeof m === "string");
      if (typeof mp === "string") return mp;
    }
  } catch {
    return null;
  }
  return null;
}

const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Mot de passe d'une nouvelle image : `XXXXXX-XXXXXX-XXXXXX-XXXXXX`, sans 0/O/1/l/I. */
export function generateImagePassword(): string {
  const group = () => Array.from({ length: 6 }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]).join("");
  return [group(), group(), group(), group()].join("-");
}

export const IMAGE_PASSWORD_PATTERN = /^[A-HJ-NP-Za-km-z2-9]{6}(-[A-HJ-NP-Za-km-z2-9]{6}){3}$/;

/** Images Cairn posées sur une destination (une par machine), triées. */
export async function imagesAt(base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith("cairn-") && n.endsWith(".sparsebundle"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((n) => path.join(base, n));
}

export interface ImageCheck {
  ok: boolean;
  output: string;
}

export interface SparseImageOptions {
  secrets: BackupSecrets;
  hdiutil?: HdiutilRunner;
  /** Attente entre deux essais de `verify` (tests : sans attente). */
  wait?: (ms: number) => Promise<void>;
}

/** Essais de `verify` tant que l'image est encore verrouillée, et attente avant le n-ième nouvel essai (n × 2 s). */
const VERIFY_ATTEMPTS = 5;
const VERIFY_RETRY_MS = 2000;

export class SparseImage {
  readonly path: string;
  readonly destinationId: string;
  /** Compte du mot de passe dans le Trousseau : la machine de l'image. */
  readonly machine: string;
  private mountPoint: string | null = null;
  private readonly hdiutil: HdiutilRunner;
  private readonly secrets: BackupSecrets;
  private readonly wait: (ms: number) => Promise<void>;

  private constructor(
    imagePath: string,
    destinationId: string,
    machine: string,
    readonly encrypted: boolean,
    options: SparseImageOptions,
  ) {
    this.path = imagePath;
    this.destinationId = destinationId;
    this.machine = machine;
    this.hdiutil = options.hdiutil ?? runHdiutil;
    this.secrets = options.secrets;
    this.wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Image de cette machine sur la destination : `<racine>/cairn-<machine>.sparsebundle`. */
  static forMachine(
    root: string,
    destinationId: string,
    encrypted: boolean,
    machine: string,
    options: SparseImageOptions,
  ): SparseImage {
    return new SparseImage(
      path.join(root, `cairn-${machine}.sparsebundle`),
      destinationId,
      machine,
      encrypted,
      options,
    );
  }

  /** Image existante (d'une autre machine pour une restauration) ; le chiffrement est lu sur l'image elle-même. */
  static async existing(imagePath: string, destinationId: string, options: SparseImageOptions): Promise<SparseImage> {
    const name = path.basename(imagePath);
    const machine = name.slice("cairn-".length, name.length - ".sparsebundle".length);
    const hdiutil = options.hdiutil ?? runHdiutil;
    const encrypted = (await hdiutil(["isencrypted", imagePath])).output.includes("encrypted: YES");
    return new SparseImage(imagePath, destinationId, machine, encrypted, options);
  }

  get mounted(): string | null {
    return this.mountPoint;
  }

  async exists(): Promise<boolean> {
    try {
      await stat(this.path);
      return true;
    } catch {
      return false;
    }
  }

  /** Mot de passe de l'image (Trousseau). */
  password(): Promise<string | null> {
    return this.secrets.imagePassword(this.destinationId, this.machine);
  }

  /**
   * Crée l'image ; renvoie son mot de passe (à montrer une seule fois) si elle est chiffrée. Un mot de passe déjà rangé
   * pour cette destination et cette machine est repris, jamais remplacé : il ouvre peut-être une image laissée à
   * l'ancien emplacement de la destination (76e40ec).
   */
  async create(size = "4t", provided?: string): Promise<string | null> {
    const args = ["create", "-size", size, "-type", "SPARSEBUNDLE", "-fs", "APFS", "-volname", "Cairn", this.path];
    let pw: string | null = null;
    if (this.encrypted) {
      const existing = await this.password();
      pw = provided ?? existing ?? generateImagePassword();
      args.push("-encryption", "AES-256", "-stdinpass");
      if (pw !== existing) await this.secrets.setImagePassword(this.destinationId, this.machine, pw);
    }
    const r = await this.hdiutil(args, pw ?? undefined);
    if (r.code !== 0) throw ProviderError.image(r.output.trim());
    return pw;
  }

  /** Image déjà attachée par un autre (sauvegarde en cours sur ce Mac) : réutilisée, jamais détachée ici. */
  private borrowed = false;

  /** Point de montage réutilisé plutôt qu'attaché par cette instance (voir `attachForReading`). */
  get reused(): boolean {
    return this.borrowed;
  }

  /**
   * Restauration : réutilise l'image si elle est déjà attachée sur ce Mac (sauvegarde en cours ici, jamais détachée
   * par `detach`), sinon l'attache en lecture seule.
   */
  async attachForReading(provided?: string | null): Promise<string> {
    const mp = await attachedMountPoint(this.hdiutil, this.path);
    if (mp) {
      this.mountPoint = mp;
      this.borrowed = true;
      return mp;
    }
    return this.attach(provided, true);
  }

  /**
   * Point de montage emprunté toujours attaché ? La sauvegarde qui l'a attaché le détache en finissant : le catalogue
   * doit alors rouvrir l'image lui-même. Toujours vrai pour un montage attaché par cette instance.
   */
  async borrowedStillAttached(): Promise<boolean> {
    if (!this.borrowed || this.mountPoint === null) return true;
    return (await attachedMountPoint(this.hdiutil, this.path)) === this.mountPoint;
  }

  /** Monte l'image (invisible dans le Finder), en lecture seule si demandé, et renvoie son point de montage. */
  async attach(provided?: string | null, readonly = false): Promise<string> {
    const args = ["attach", "-nobrowse", "-noautoopen", "-plist", this.path];
    if (readonly) args.splice(1, 0, "-readonly");
    let pw: string | null = null;
    if (this.encrypted) {
      pw = provided ?? (await this.password());
      if (pw === null) throw ProviderError.missingImagePassword(this.path);
      args.splice(1, 0, "-stdinpass");
    }
    const r = await this.hdiutil(args, pw ?? undefined);
    const mp = r.code === 0 ? (await mountPointsFromPlist(r.output))[0] : undefined;
    if (!mp) throw attachFailure(r.output, this.path);
    this.mountPoint = mp;
    return mp;
  }

  async detach(): Promise<void> {
    const mp = this.mountPoint;
    if (!mp) return;
    if (this.borrowed) {
      this.mountPoint = null;
      this.borrowed = false;
      return;
    }
    if ((await this.hdiutil(["detach", mp])).code !== 0) await this.hdiutil(["detach", "-force", mp]);
    this.mountPoint = null;
  }

  /**
   * Contrôle de l'image avec `hdiutil verify` (image détachée). Un sparsebundle n'a pas de somme de contrôle globale :
   * « has no checksum » veut dire que l'image s'ouvre et compte comme réussi ; toute autre erreur est un échec.
   * Juste après `detach`, le verrou de l'image peut encore être tenu quelques secondes (EAGAIN, surtout sur un
   * partage SMB) : le contrôle est alors relancé, jusqu'à `VERIFY_ATTEMPTS` fois.
   */
  async verify(provided?: string | null): Promise<ImageCheck> {
    const args = ["verify", this.path];
    let pw: string | null = null;
    if (this.encrypted) {
      pw = provided ?? (await this.password());
      if (pw === null) return { ok: false, output: ProviderError.missingImagePassword(this.path).message };
      args.splice(1, 0, "-stdinpass");
    }
    for (let attempt = 1; ; attempt++) {
      const r = await this.hdiutil(args, pw ?? undefined);
      const text = r.output.trim();
      if (r.code !== 0 && isBusy(text) && attempt < VERIFY_ATTEMPTS) {
        await this.wait(VERIFY_RETRY_MS * attempt);
        continue;
      }
      return { ok: r.code === 0 || text.includes("has no checksum"), output: text };
    }
  }

  /** Récupère l'espace libéré par la rétention. */
  async compact(provided?: string | null): Promise<void> {
    const pw = this.encrypted ? (provided ?? (await this.password())) : null;
    await this.hdiutil(
      ["compact", "-batteryallowed", this.path, ...(this.encrypted ? ["-stdinpass"] : [])],
      pw ?? undefined,
    );
  }
}
