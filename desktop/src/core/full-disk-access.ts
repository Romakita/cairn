// Accès complet au disque de macOS (spec `backup`, « Accès complet au disque ») : détection sans effet de bord, et
// relevé des éléments dont macOS a refusé la lecture pendant une sauvegarde (lignes d'erreur de rsync).
//
// Détection : lecture d'un dossier que macOS ne laisse lire qu'avec l'Accès complet au disque (base TCC, Safari).
// Lire un dossier n'ouvre aucune fenêtre système et ne modifie rien. EPERM/EACCES → refusé ; dossier lu → accordé ;
// aucun des dossiers n'existe → inconnu (on ne peut rien conclure).
import os from "node:os";
import path from "node:path";
import { BUNDLED_PROFILES, rootPath } from "./ai/profiles.ts";
import type { CairnConfig } from "./config.ts";
import { readdir } from "./fs-promises.ts";

export type FullDiskAccess = "granted" | "denied" | "unknown";

/** Dossiers protégés sondés, relatifs au home, dans l'ordre. */
export const PROTECTED_PROBES = ["Library/Application Support/com.apple.TCC", "Library/Safari"] as const;

/** Lecture d'un dossier (injectée par les tests) ; lève une erreur avec `code` (`EPERM`, `ENOENT`…). */
export type DirectoryReader = (dir: string) => Promise<unknown>;

const DENIED_CODES = new Set(["EPERM", "EACCES"]);

/** État de l'Accès complet au disque pour ce processus (ou l'app qui l'a lancé, pour la commande `cairn`). */
export async function fullDiskAccess(
  home: string = os.homedir(),
  read: DirectoryReader = (dir) => readdir(dir),
): Promise<FullDiskAccess> {
  for (const probe of PROTECTED_PROBES) {
    try {
      await read(path.join(home, probe));
      return "granted";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== undefined && DENIED_CODES.has(code)) return "denied";
      // ENOENT, ENOTDIR… : dossier absent, on essaie le suivant.
    }
  }
  return "unknown";
}

// MARK: Accès nécessaire ou non (spec `backup`, « Accès complet au disque demandé seulement s'il sert »)

/**
 * Emplacements que macOS protège, relatifs au home : sans l'Accès complet au disque, ils ne sont pas lus. La liste
 * n'a pas à être complète : un emplacement oublié fait refuser des éléments à la sauvegarde, ce qui rend l'accès
 * nécessaire (`fullDiskAccessNeeded`).
 */
export const PROTECTED_LOCATIONS: readonly string[] = [
  "Desktop",
  "Documents",
  "Downloads",
  "Library/Application Support/AddressBook",
  "Library/Application Support/CallHistoryDB",
  "Library/Application Support/com.apple.TCC",
  "Library/Calendars",
  "Library/Containers",
  "Library/Cookies",
  "Library/Group Containers",
  "Library/HomeKit",
  "Library/Mail",
  "Library/Messages",
  "Library/Metadata/CoreSpotlight",
  "Library/Mobile Documents",
  "Library/Reminders",
  "Library/Safari",
  "Library/Suggestions",
  "Pictures/Photos Library.photoslibrary",
];

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  return p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/**
 * Chemins lus par une sauvegarde de cette configuration : dossiers suivis sauvegardés, éléments du home, chemins des
 * catégories sauvegardées de chaque outil IA. L'inventaire des outils est généré : rien à lire.
 */
export function selectionPaths(
  config: CairnConfig,
  home: string = os.homedir(),
  profiles = BUNDLED_PROFILES,
): string[] {
  const out = config.folders.filter((f) => f.backup).map((f) => expandHome(f.path, home));
  // Comme `homeItems` (`regenerable.ts`) : `~/Documents` et `Documents` désignent le même élément.
  for (const item of config.home.include) out.push(path.join(home, item.startsWith("~/") ? item.slice(2) : item));
  for (const tool of config.ai) {
    const profile = profiles.find((p) => p.id === tool.id);
    if (!profile) continue;
    // Chemins de chaque catégorie sauvegardée (la racine de Claude Code est le home entier) ; un motif s'arrête au
    // dossier qui le précède.
    const root = rootPath(profile, home);
    for (const category of tool.categories) {
      for (const entry of profile.categories[category] ?? []) {
        const fixed = entry.split("/").filter((part) => part !== "");
        const glob = fixed.findIndex((part) => /[*?[]/.test(part));
        out.push(path.join(root, ...(glob < 0 ? fixed : fixed.slice(0, glob))));
      }
    }
  }
  return out;
}

/** `a` est `b` ou se trouve dedans. */
function within(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`);
}

/**
 * L'Accès complet au disque sert-il ? Oui si un chemin de la sélection est un emplacement protégé, s'y trouve ou le
 * contient (le home entier contient `~/Documents`), ou si une sauvegarde a déjà vu macOS refuser des éléments.
 */
export function fullDiskAccessNeeded(
  paths: readonly string[],
  deniedCounts: readonly number[] = [],
  home: string = os.homedir(),
): boolean {
  if (deniedCounts.some((n) => n > 0)) return true;
  const protectedPaths = PROTECTED_LOCATIONS.map((rel) => path.join(home, rel));
  return paths.some((raw) => {
    const p = path.resolve(raw).replace(/\/+$/, "");
    return protectedPaths.some((q) => within(p, q) || within(q, p));
  });
}

/** Adresse du réglage « Accès complet au disque » dans Réglages Système (ouverte par le main seulement). */
export const FULL_DISK_ACCESS_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

// MARK: Éléments refusés pendant la copie

const DENIAL = "(?:Operation not permitted|Permission denied)";
/** openrsync (macOS) : `rsync(PID): warning|error: CHEMIN: … : Operation not permitted`. */
const OPENRSYNC = new RegExp(`^rsync\\(\\d+\\): (?:warning|error): (.+?): (?:.*: )?${DENIAL}$`);
/** rsync GNU : `rsync: [sender] opendir "CHEMIN" failed: Permission denied (13)`, `send_files failed to open "…"`. */
const GNU = new RegExp(`^rsync(?:\\(\\d+\\))?: (?:\\[[a-z]+\\] )?[^"]*"(.+)"[^"]*: ${DENIAL} \\(\\d+\\)$`);

/**
 * Chemin dont macOS a refusé la lecture, d'après une ligne d'erreur de rsync (openrsync ou GNU), sinon `null`.
 * EPERM (« Operation not permitted » : protection de la vie privée, Accès complet au disque) et EACCES (« Permission
 * denied » : droits du fichier) sont comptés pareil : dans les deux cas l'élément n'a pas pu être lu.
 */
export function permissionDenied(line: string): string | null {
  const text = line.trimEnd();
  const m = OPENRSYNC.exec(text) ?? GNU.exec(text);
  return m?.[1] ?? null;
}

/** Éléments non lus parce que macOS en a refusé la lecture : nombre total et premiers chemins. */
export interface PermissionDenied {
  count: number;
  examples: string[];
}

/** Nombre de chemins gardés en exemple (le total est compté sans les garder). */
export const MAX_DENIED_EXAMPLES = 10;

export function noPermissionDenied(): PermissionDenied {
  return { count: 0, examples: [] };
}

/** Compte les refus au fil de l'eau, sans garder plus de `MAX_DENIED_EXAMPLES` chemins. */
export class DeniedCounter {
  private total = 0;
  private readonly first: string[] = [];

  add(item: string): void {
    this.total += 1;
    if (this.first.length < MAX_DENIED_EXAMPLES) this.first.push(item);
  }

  merge(other: PermissionDenied): void {
    this.total += other.count;
    for (const e of other.examples) if (this.first.length < MAX_DENIED_EXAMPLES) this.first.push(e);
  }

  get count(): number {
    return this.total;
  }

  value(): PermissionDenied {
    return { count: this.total, examples: [...this.first] };
  }
}
