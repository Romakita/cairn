// Moteur de sauvegarde (port de `BackupEngine.copy`, `finish`, `cancel`, `suspend`/`resume`) : rsync en
// sous-processus, versions par `--link-dest`, reprise des versions interrompues, comptage en parallèle de la copie.
// Une copie se finalise à part (`finish`) : le service lance la copie vers la destination suivante pendant ce temps.
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Retention } from "../config.ts";
import { lstat, mkdir, readdir, rename, rm, symlink, unlink } from "../fs-promises.ts";
import { DeniedCounter, type PermissionDenied } from "../full-disk-access.ts";
import { t } from "../l10n.ts";
import { ProcessGroup } from "../process.ts";
import { countParts, WorkPile } from "./count.ts";
import { writeChecksums } from "./integrity.ts";
import { type ManifestExtra, macOSVersionString, writeManifest } from "./manifest.ts";
import { DestinationTracker } from "./progress.ts";
import {
  type CopyChunk,
  chunkPart,
  copyChunks,
  detectRsync,
  isPartialSummary,
  isPartialTransfer,
  prepareListDirs,
  type RsyncBinary,
  restoreMissing,
  runRsync,
  skipChunks,
  WHOLE_PART,
  worstStatus,
} from "./rsync.ts";
import { BackupError, type BackupPart } from "./types.ts";
import {
  dateOfVersion,
  INCOMPLETE_PREFIX,
  isPartial,
  LATEST_LINK,
  linkSources,
  listIncomplete,
  listVersions,
  MAX_RESUME_AGE_MS,
  versionName,
  versionsDir,
} from "./versions.ts";

/**
 * Politique de rétention (`RetentionPolicy.keep`, fournie par le domaine des destinations) : dates des versions
 * complètes à garder.
 */
export type RetentionKeep = (versions: readonly Date[], retention: Retention, now: Date) => ReadonlySet<number>;

/**
 * Versions qui seraient supprimées avec cette rétention (`BackupEngine.excessVersions`). La politique porte sur les
 * versions complètes ; une version partielle est gardée tant qu'aucune version complète plus récente n'existe.
 */
export async function excessVersions(
  dir: string,
  retention: Retention,
  now: Date,
  keep: RetentionKeep,
): Promise<string[]> {
  const dated: Array<{ name: string; date: Date; partial: boolean }> = [];
  for (const name of await listVersions(dir)) {
    const date = dateOfVersion(name);
    if (date) dated.push({ name, date, partial: await isPartial(path.join(dir, name)) });
  }
  const complete = dated.filter((v) => !v.partial);
  const kept = keep(
    complete.map((v) => v.date),
    retention,
    now,
  );
  const newestComplete = complete.reduce<number | null>((m, v) => Math.max(m ?? -Infinity, v.date.getTime()), null);
  return dated
    .filter((v) =>
      v.partial ? newestComplete !== null && v.date.getTime() < newestComplete : !kept.has(v.date.getTime()),
    )
    .map((v) => v.name);
}

export interface CopyParams {
  parts: readonly BackupPart[];
  /** Racine de la destination montée (dossier local, partage ou image). */
  root: string;
  retention: Retention;
  dryRun: boolean;
  machine: string;
  now?: Date;
  manifestExtra?: ManifestExtra;
  /** Fichiers abîmés de la base, à recopier depuis la source (partie → chemins relatifs). */
  forceRecopy?: Readonly<Record<string, readonly string[]>>;
  /** Version partielle (`--only`, `--tool`). */
  partial?: boolean;
  warnings?: readonly string[];
  /** Fichiers par partie de la sauvegarde précédente (`fileCounts`) : total affiché avant la fin du comptage. */
  expectedFiles?: Readonly<Record<string, number>>;
  /** Ligne de journal (parties retirées d'une version reprise). */
  log?: (line: string) => void;
}

/** Résultat d'une copie, en attente de finalisation (`finish`). */
export interface CopyResult {
  work: string;
  versionsDir: string;
  sources: Record<string, string>;
  parts: readonly BackupPart[];
  manifestExtra: ManifestExtra;
  now: Date;
  machine: string;
  partial: boolean;
  retention: Retention;
  dryRun: boolean;
  start: number;
  resumed: boolean;
  bytesByPart: Record<string, number>;
  filesByPart: Record<string, number>;
  files: number;
  bytes: number;
  warnings: string[];
  /** Éléments que macOS n'a pas laissé lire (toutes les parties). */
  permissionDenied: PermissionDenied;
  /** Parties dont la copie a échoué : les autres ont continué (sauvegarde par partie). */
  failedParts: FailedPart[];
}

/** Partie dont la copie a échoué, avec le message de l'erreur. */
export interface FailedPart {
  target: string;
  error: string;
}

export interface BackupOutcome {
  /** `null` en simulation. */
  version: string | null;
  dryRun: boolean;
  bytesByPart: Record<string, number>;
  /** Fichiers examinés par partie : estimation de la prochaine sauvegarde. */
  filesByPart: Record<string, number>;
  filesTransferred: number;
  bytesTransferred: number;
  warnings: string[];
  /** Éléments que macOS n'a pas laissé lire : sautés, la sauvegarde réussit avec un avertissement. */
  permissionDenied: PermissionDenied;
  deletedVersions: string[];
  /** Durée en secondes. */
  duration: number;
  /** Parties en échec : la version (partielle) ne contient que les autres. */
  failedParts: FailedPart[];
}

export function totalBytes(o: Pick<BackupOutcome, "bytesByPart">): number {
  return Object.values(o.bytesByPart).reduce((a, b) => a + b, 0);
}

export interface EngineOptions {
  /** rsync à utiliser (détecté sinon : GNU de Homebrew, sinon openrsync). */
  rsync?: RsyncBinary;
  /** Politique de rétention ; sans elle, aucune version n'est supprimée. */
  retentionKeep?: RetentionKeep;
  /** `operatingSystemVersionString` (manifest). */
  macos?: () => Promise<string>;
  /** rsync de copie en parallèle (un par morceau d'une partie), `COPY_WORKERS` par défaut. */
  copyWorkers?: number;
}

/**
 * rsync de copie lancés en même temps sur les morceaux d'une partie (dossiers du premier niveau, tranches d'une liste) :
 * avec beaucoup de petits fichiers, un seul rsync passe son temps à attendre le disque.
 */
export const COPY_WORKERS = 4;

/** Compteurs quand le total d'une sauvegarde précédente est connu (sinon `COUNT_WORKERS`). */
export const COUNT_WORKERS_WHEN_KNOWN = 2;

async function readable(dir: string): Promise<boolean> {
  try {
    await readdir(dir);
    return true;
  } catch {
    return false;
  }
}

/** Dossiers de la version qui contiennent des parties (`folders/<nom>`, `home`, `ai/<outil>/<catégorie>`, `tools`). */
const PART_ROOTS: readonly string[] = ["folders", "home", "ai", "tools"];

/**
 * Reprise d'une sauvegarde complète : retire de la version de travail les parties qui ne font plus partie de cette
 * exécution (dossier retiré de la sauvegarde, outil IA désactivé…), avant la copie. Ne regarde que les dossiers de
 * parties : les fichiers propres de la version (manifest, empreintes…) ne sont jamais touchés, ni rien hors de `work`.
 * Rend les chemins retirés (relatifs à la version).
 */
export async function pruneRemovedParts(work: string, parts: readonly BackupPart[]): Promise<string[]> {
  const root = path.resolve(work);
  const targets = parts.map((p) => path.posix.normalize(p.target)).filter((target) => !target.startsWith(".."));
  const kept = (rel: string) => targets.some((t) => t === rel || t.startsWith(`${rel}/`));
  const removed: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const full = path.resolve(root, rel);
    if (!full.startsWith(`${root}${path.sep}`)) return;
    const st = await lstat(full).catch(() => null);
    if (!st) return;
    if (!kept(rel)) {
      await rm(full, { recursive: true, force: true });
      removed.push(rel);
      return;
    }
    // Partie elle-même (ou son contenu) : rsync s'en charge. Sinon, dossier intermédiaire : on descend.
    if (targets.includes(rel) || !st.isDirectory()) return;
    for (const name of await readdir(full).catch(() => [] as string[])) {
      if (name === ".cairn-partial") continue;
      await visit(`${rel}/${name}`);
    }
  };
  for (const name of PART_ROOTS) await visit(name);
  return removed;
}

/** Dossier de la version de travail où une reprise met de côté les copies déjà faites de chaque partie. */
export const RESUME_DIR = ".cairn-resume";
/** Copies mises de côté gardées par partie (rsync GNU accepte 20 `--link-dest`). */
const MAX_RESUME_COPIES = 10;

/**
 * Déplace dans `to` ce que `from` est seul à contenir, dossier par dossier (renommages sur le même volume). Ce que `to`
 * a déjà est gardé : c'est la copie la plus récente.
 */
async function moveMissing(from: string, to: string): Promise<void> {
  for (const name of await readdir(from).catch(() => [] as string[])) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    const existing = await lstat(dst).catch(() => null);
    if (!existing) {
      await mkdir(to, { recursive: true });
      await rename(src, dst);
    } else if (existing.isDirectory() && (await lstat(src).catch(() => null))?.isDirectory()) {
      await moveMissing(src, dst);
    }
  }
}

/**
 * Reprise d'une partie : sa copie interrompue est mise de côté (`.cairn-resume/<partie>/<n>`) et rsync repart d'un
 * dossier vide en la liant d'abord. Recopier par-dessus était dangereux avec openrsync : un fichier modifié depuis la
 * tentative précédente était réécrit en place, et un fichier lié à la version précédente (lien physique) la vidait ;
 * en lecture seule (`.pack` de git), la copie échouait (« copy_file tofd: openat: Permission denied », code 11). Partir
 * d'un dossier vide fait aussi lister chaque fichier par rsync : la progression avance pendant la reprise. Rend les
 * copies à lier, la plus récente d'abord.
 */
export async function setAsideForResume(work: string, target: string): Promise<string[]> {
  const dest = path.join(work, target);
  const aside = path.join(work, RESUME_DIR, target);
  const copies = (await readdir(aside).catch(() => [] as string[]))
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
  const st = await lstat(dest).catch(() => null);
  if (st?.isDirectory()) {
    const next = (copies.at(-1) ?? 0) + 1;
    await mkdir(aside, { recursive: true });
    await rename(dest, path.join(aside, String(next)));
    copies.push(next);
  }
  // Copies en trop : ce qu'une copie ancienne est seule à avoir (fichier devenu illisible à la source) passe d'abord
  // dans la copie suivante ; sinon il serait perdu avant même la restauration.
  const excess = copies.slice(0, -MAX_RESUME_COPIES);
  for (const [i, n] of excess.entries()) {
    await moveMissing(path.join(aside, String(n)), path.join(aside, String(copies[i + 1])));
    await rm(path.join(aside, String(n)), { recursive: true, force: true });
  }
  return copies
    .slice(-MAX_RESUME_COPIES)
    .reverse()
    .map((n) => path.join(aside, String(n)));
}

/** Parties qui ont encore des copies mises de côté dans `work` (`.cairn-resume/<partie>/<n>`). */
export async function resumeTargets(work: string): Promise<string[]> {
  const root = path.join(work, RESUME_DIR);
  const out: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const names = await readdir(path.join(root, rel)).catch(() => [] as string[]);
    if (rel !== "" && names.some((n) => /^\d+$/.test(n))) {
      out.push(rel);
      return;
    }
    for (const name of names) if (!name.startsWith(".")) await visit(rel === "" ? name : `${rel}/${name}`);
  };
  await visit("");
  return out;
}

/**
 * Parties en échec d'une copie : leur copie interrompue (et les copies déjà mises de côté) passent dans une nouvelle
 * version incomplète (`.cairn-resume/<partie>/<n>`), que la sauvegarde suivante reprend comme toute version
 * interrompue. Renommages sur le même volume : rien n'est recopié. Le nom prend une seconde de plus que la version
 * partielle finalisée avec les autres parties.
 */
export async function keepFailedForResume(
  c: Pick<CopyResult, "work" | "versionsDir" | "now">,
  targets: readonly string[],
): Promise<string> {
  // Après la version de travail et après `now` : jamais le dossier de travail lui-même (relance dans la même seconde
  // d'une version incomplète nommée `now + 1 s`), ni le nom de la version partielle une fois reprise et finalisée.
  const workDate = dateOfVersion(path.basename(c.work).slice(INCOMPLETE_PREFIX.length));
  let at = Math.max(c.now.getTime(), workDate?.getTime() ?? 0) + 1000;
  let next = path.join(c.versionsDir, INCOMPLETE_PREFIX + versionName(new Date(at)));
  while (await lstat(next).catch(() => null)) {
    at += 1000;
    next = path.join(c.versionsDir, INCOMPLETE_PREFIX + versionName(new Date(at)));
  }
  for (const target of targets) {
    await setAsideForResume(c.work, target);
    const from = path.join(c.work, RESUME_DIR, target);
    if (!(await lstat(from).catch(() => null))) continue;
    const to = path.join(next, RESUME_DIR, target);
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
  }
  await rm(path.join(c.work, RESUME_DIR), { recursive: true, force: true });
  // Dossiers intermédiaires vidés (`folders/` sans dossier réussi) : ils n'ont rien à faire dans la version.
  for (const target of targets) {
    let rel = path.posix.dirname(target);
    while (rel !== "." && rel !== "/") {
      const full = path.join(c.work, rel);
      if ((await readdir(full).catch(() => null))?.length !== 0) break;
      await rm(full, { recursive: true, force: true });
      rel = path.posix.dirname(rel);
    }
  }
  return next;
}

export class BackupEngine {
  private cancelled = false;
  /** rsync de la copie (jusqu'à `copyWorkers` à la fois) et des compteurs. */
  private readonly copyGroup = new ProcessGroup();
  private readonly copyWorkers: number;
  private readonly countGroups = new Set<ProcessGroup>();
  private binary: RsyncBinary | null;

  constructor(private readonly options: EngineOptions = {}) {
    this.binary = options.rsync ?? null;
    this.copyWorkers = Math.max(1, options.copyWorkers ?? COPY_WORKERS);
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Arrête la copie et le comptage (SIGTERM puis SIGKILL après 5 s) ; aucun rsync ne démarre ensuite. */
  cancel(): void {
    this.cancelled = true;
    this.copyGroup.abort();
    for (const g of this.countGroups) g.abort();
  }

  /** Veille : rsync est suspendu (SIGSTOP), puis repris au réveil (SIGCONT). */
  suspend(): void {
    this.copyGroup.signalAll("SIGSTOP");
    for (const g of this.countGroups) g.signalAll("SIGSTOP");
  }

  resume(): void {
    this.copyGroup.signalAll("SIGCONT");
    for (const g of this.countGroups) g.signalAll("SIGCONT");
  }

  async rsync(): Promise<RsyncBinary> {
    this.binary ??= await detectRsync();
    return this.binary;
  }

  /** Sauvegarde les parties dans une nouvelle version (ou simule) : copie puis finalisation. */
  async run(
    params: CopyParams,
    tracker: DestinationTracker = new DestinationTracker("", params.dryRun),
  ): Promise<BackupOutcome> {
    const copied = await this.copy(params, tracker);
    if (!params.dryRun) tracker.beginFinishing(["listing", "checksums", "version"]);
    return this.finish(copied, tracker);
  }

  /** Copie des parties dans la version de travail (rsync). La version n'existe qu'après `finish`. */
  async copy(
    params: CopyParams,
    tracker: DestinationTracker = new DestinationTracker("", params.dryRun),
  ): Promise<CopyResult> {
    const start = Date.now();
    const now = params.now ?? new Date();
    const { parts, dryRun } = params;
    const binary = await this.rsync();
    const dir = versionsDir(params.root, params.machine);
    // Une simulation n'écrit rien sur la destination, pas même le dossier des versions.
    if (!dryRun) await mkdir(dir, { recursive: true });
    const sources = await linkSources(parts, dir);

    // Version de travail : reprise d'une version incomplète récente (< 7 jours), sinon nouvelle.
    let work: string;
    let resumed = false;
    const incompletes = await listIncomplete(dir);
    const last = incompletes.at(-1);
    const lastDate = last ? dateOfVersion(last.slice(INCOMPLETE_PREFIX.length)) : null;
    if (dryRun) {
      work = path.join(dir, `.dryrun-${randomUUID().toUpperCase()}`);
    } else if (last && lastDate && now.getTime() - lastDate.getTime() < MAX_RESUME_AGE_MS) {
      work = path.join(dir, last);
      resumed = true;
      for (const old of incompletes.slice(0, -1)) await rm(path.join(dir, old), { recursive: true, force: true });
    } else {
      for (const old of incompletes) await rm(path.join(dir, old), { recursive: true, force: true });
      work = path.join(dir, INCOMPLETE_PREFIX + versionName(now));
    }
    if (!dryRun) await mkdir(work, { recursive: true });
    // Sauvegarde complète reprise : les parties retirées depuis la tentative précédente ne doivent pas y rester.
    // Une sauvegarde partielle (`--only`, `--tool`) ne contient qu'une partie de la sélection : rien n'est retiré.
    if (resumed && !params.partial) {
      for (const rel of await pruneRemovedParts(work, parts)) params.log?.(`removed part ${rel} from resumed version`);
    }

    // Comptage pendant la copie (4 rsync -n, 2 si le total est connu, une pile de morceaux commune à toutes les parties). Le total connu d'une
    // sauvegarde précédente sert jusqu'à la fin du nouveau comptage ; les compteurs restent visibles tout du long.
    const expected = params.expectedFiles ?? {};
    const known =
      parts.length > 0 && parts.every((p) => expected[p.target] !== undefined)
        ? parts.reduce((n, p) => n + (expected[p.target] ?? 0), 0)
        : null;
    const countGroup = new ProcessGroup();
    this.countGroups.add(countGroup);
    if (this.cancelled) countGroup.abort();
    const counted = new Map<string, number>();
    tracker.startCounting(known);
    const counting = (async () => {
      await countParts(parts, {
        binary,
        // Total d'une sauvegarde précédente déjà connu : 2 compteurs suffisent, le disque source sert d'abord la copie.
        workers: known !== null ? COUNT_WORKERS_WHEN_KNOWN : undefined,
        group: countGroup,
        onWorker: (i, w) => tracker.counter(i, w),
        onFound: (d) => tracker.found(d),
        onPart: (part, n) => counted.set(part.target, n),
      });
      if (countGroup.isAborted) return;
      tracker.countingDone([...counted.values()].reduce((a, b) => a + b, 0));
    })().catch(() => {});

    const bytesByPart: Record<string, number> = {};
    const filesByPart: Record<string, number> = {};
    let files = 0;
    let processed = 0;
    let bytes = 0;
    const warnings = [...(params.warnings ?? [])];
    const denied = new DeniedCounter();
    const failedParts: FailedPart[] = [];
    try {
      for (const [index, part] of parts.entries()) {
        if (this.cancelled) throw BackupError.cancelled();
        const dest = path.join(work, part.target);
        const done = processed;
        const base = sources[part.target];
        const linkDest = base ? path.join(base, part.target) : null;
        // Un rsync par dossier du premier niveau : la liste de chacun est vite dressée, la progression avance dès le
        // début. rsync GNU (-H) : un seul rsync, sinon les liens physiques entre deux dossiers seraient copiés deux fois.
        const chunks = binary.gnu ? [...WHOLE_PART] : await copyChunks(part);
        const resumeLinkDests = resumed && !dryRun ? await setAsideForResume(work, part.target) : [];
        let seen = 0;
        let partFiles = 0;
        let partBytes = 0;
        let status = 0;
        let allSucceeded = true;
        // Morceaux copiés sans erreur : écartés de la récupération depuis les copies mises de côté (les reparcourir,
        // des centaines de milliers de fichiers sur un NAS, prendrait des dizaines de minutes pour rien).
        const copiedChunks: CopyChunk[] = [];
        const errorLines: string[] = [];
        const partDenied = denied.count;
        try {
          // Dossiers des tranches d'une liste créés d'avance : les rsync parallèles ne se disputent pas leur création.
          if (!dryRun && chunks.some((c) => c.filesFrom)) await prepareListDirs(chunks, dest);
          // Morceaux en cours : avancement de chacun, additionné à celui des morceaux finis.
          const running = new Map<number, { n: number; m: number; b: number; current: string }>();
          const report = (): void => {
            let n = 0;
            let m = 0;
            let b = 0;
            for (const r of running.values()) {
              n += r.n;
              m += r.m;
              b += r.b;
            }
            const workers = [...running.entries()]
              .sort((a, z) => a[0] - z[0])
              .map(([i, r]) => ({
                folderIndex: i + 1,
                folderName: chunks[i]!.label,
                listing: r.m === 0,
                current: r.current,
              }));
            const latest = workers.at(-1);
            tracker.copy({
              part: part.target,
              partIndex: index + 1,
              partCount: parts.length,
              folderIndex: latest?.folderIndex ?? chunks.length,
              folderCount: chunks.length,
              folderName: latest?.folderName ?? null,
              listing: workers.every((w) => w.listing),
              files: files + partFiles + n,
              bytes: bytes + partBytes + b,
              processed: done + seen + m,
              current: workers.find((w) => w.current !== "")?.current ?? "",
              workers,
            });
          };
          const copyChunk = async (i: number): Promise<void> => {
            const chunk = chunks[i]!;
            running.set(i, { n: 0, m: 0, b: 0, current: "" });
            report();
            const r = await runRsync(
              {
                part: chunkPart(part, chunk),
                dest,
                linkDest,
                resumeLinkDests,
                dryRun,
                forceRecopy: i === 0 ? (params.forceRecopy?.[part.target] ?? []) : [],
                filters: chunk.filters,
                deleteExcluded: chunk.filters.length === 0,
                // Tranche d'une liste : sans `--delete`, qui effacerait ce que les autres tranches viennent d'écrire.
                delete: !chunk.filesFrom,
              },
              {
                binary,
                group: this.copyGroup,
                measure: true,
                onProgress: (n, m, current, b) => {
                  const live = running.get(i);
                  if (!live) return;
                  Object.assign(live, { n, m, b, current: current || live.current });
                  report();
                },
              },
            );
            running.delete(i);
            seen += r.examined;
            partFiles += r.transferred;
            partBytes += r.bytes;
            status = worstStatus(status, r.status);
            if (r.status !== 0) allSucceeded = false;
            else copiedChunks.push(chunk);
            if (r.errors) errorLines.push(r.errors);
            denied.merge(r.denied);
            report();
          };
          // Fichiers abîmés à recopier : copiés par le premier morceau, seul, avant les autres (sa recopie préalable
          // touche toute la partie).
          const pile = new WorkPile(chunks.length);
          if ((params.forceRecopy?.[part.target] ?? []).length > 0) {
            pile.take();
            await copyChunk(0);
          }
          // Erreur autre qu'un code de rsync (destination disparue…) : plus aucun morceau ne démarre, ceux en cours
          // finissent, puis l'erreur remonte.
          let failure: { error: unknown } | null = null;
          const worker = async (): Promise<void> => {
            for (;;) {
              if (this.cancelled || failure) return;
              const i = pile.take();
              if (i === null) return;
              try {
                await copyChunk(i);
              } catch (error) {
                running.delete(i);
                failure ??= { error };
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(this.copyWorkers, chunks.length) }, () => worker()));
          if (failure) throw (failure as { error: unknown }).error;
          if (this.cancelled) throw BackupError.cancelled();
          // Ordre des morceaux réussis indépendant de l'ordre de fin des rsync.
          copiedChunks.sort((a, z) => chunks.indexOf(a) - chunks.indexOf(z));
          const errors = errorLines.join("\n");
          // Reprise copiée par morceaux (sans --delete-excluded) : une passe qui ne copie rien retire ce qui a disparu de
          // la source et ce qui est désormais exclu. Seulement si toutes les copies ont réussi et que la source est
          // lisible : une source absente ne doit jamais vider la version (0fa14ea).
          if (
            resumed &&
            !dryRun &&
            chunks.length > 1 &&
            allSucceeded &&
            !this.cancelled &&
            (await readable(part.source))
          ) {
            tracker.copy({ part: part.target, listing: false, current: "", workers: [] });
            await runRsync(
              { part, dest, linkDest: null, dryRun: false, extraArgs: ["--existing", "--ignore-existing"] },
              { binary, group: this.copyGroup },
            );
          }
          // Total retenu pour la prochaine fois : le comptage complet de la partie ; à défaut, les fichiers vus, sauf
          // en reprise (les fichiers déjà là n'y figurent pas : l'ancien total est gardé).
          const n = counted.get(part.target);
          if (n !== undefined) filesByPart[part.target] = n;
          else if (!resumed) filesByPart[part.target] = seen;
          processed += seen;
          if (this.cancelled) throw BackupError.cancelled();
          if (isPartialTransfer(status)) {
            // Transfert partiel entièrement expliqué par des refus de macOS : compté à part (`permissionDenied`).
            // (rsync GNU ajoute sa ligne de synthèse « some files/attrs were not transferred ».)
            const other = errors.split("\n").filter((l) => l !== "" && !isPartialSummary(l));
            const onlyDenied = other.length === 0 && denied.count > partDenied;
            if (!onlyDenied)
              warnings.push(t("backup.warning.partial", part.target, status) + (errors ? `\n${errors}` : ""));
          } else if (status !== 0) {
            throw BackupError.rsyncFailed(part.target, status, errors);
          }
          // Partie copiée : ses copies mises de côté ne servent plus. Copie partielle : ce qui n'a pas pu être refait
          // revient d'abord des copies mises de côté, de chacune, la plus récente d'abord (un fichier peut n'être que dans
          // une copie plus ancienne). Restauration en échec ou annulée : les copies restent pour la prochaine reprise.
          if (resumeLinkDests.length > 0) {
            if (!allSucceeded) {
              const filters = skipChunks(copiedChunks);
              for (const [i, from] of resumeLinkDests.entries()) {
                tracker.copy({
                  part: part.target,
                  listing: true,
                  current: "",
                  restoring: { index: i + 1, count: resumeLinkDests.length },
                  workers: [],
                });
                const r = await restoreMissing(binary, from, dest, this.copyGroup, filters);
                if (r.cancelled || this.cancelled) throw BackupError.cancelled();
                if (r.status !== 0) throw BackupError.rsyncFailed(part.target, r.status, r.errors);
              }
              tracker.copy({ part: part.target, listing: false, restoring: null, workers: [] });
            }
            await rm(path.join(work, RESUME_DIR, part.target), { recursive: true, force: true });
          }
        } catch (error) {
          // Échec de rsync sur cette partie : noté, et la copie passe à la partie suivante. Une annulation ou une autre
          // erreur (destination disparue…) touche toutes les parties et arrête la copie.
          if (!(error instanceof BackupError) || error.reason !== "rsyncFailed" || this.cancelled) throw error;
          failedParts.push({ target: part.target, error: error.message });
          params.log?.(`part ${part.target} failed, continuing: ${error.message}`);
          processed += seen;
          continue;
        }
        bytesByPart[part.target] = partBytes;
        files += partFiles;
        bytes += partBytes;
        tracker.copy({ part: part.target, files, bytes, processed, listing: false, current: "", workers: [] });
      }
      // Toutes les parties copiées : rien de mis de côté ne doit entrer dans la version. Parties en échec : leurs copies
      // restent jusqu'à `finish`, qui les garde pour la reprise.
      // Copie partielle (`--only`, `--tool`) : les copies des parties hors sélection restent, `finish` les garde.
      if (!dryRun && failedParts.length === 0 && !params.partial)
        await rm(path.join(work, RESUME_DIR), { recursive: true, force: true });
    } finally {
      // Copie finie, annulée ou en échec : le comptage n'a plus d'utilité.
      countGroup.abort();
      await counting;
      this.countGroups.delete(countGroup);
      tracker.countingDone(null);
    }
    // Comptage fini pendant la copie : son total vaut pour toutes les parties.
    for (const [target, n] of counted) filesByPart[target] = n;

    return {
      work,
      versionsDir: dir,
      sources,
      parts,
      manifestExtra: params.manifestExtra ?? {},
      now,
      machine: params.machine,
      partial: params.partial ?? false,
      retention: params.retention,
      dryRun,
      start,
      resumed,
      bytesByPart,
      filesByPart,
      files,
      bytes,
      warnings,
      permissionDenied: denied.value(),
      failedParts,
    };
  }

  /**
   * Finalisation d'une copie : empreintes des fichiers nouveaux ou modifiés, manifest, version visible (renommage
   * atomique, `latest` sauf version partielle), rétention. Peut tourner pendant la copie vers une autre destination ;
   * « Arrêter » l'interrompt entre deux fichiers.
   */
  async finish(
    c: CopyResult,
    tracker: DestinationTracker = new DestinationTracker("", c.dryRun),
  ): Promise<BackupOutcome> {
    const outcome = (version: string | null, deleted: string[]): BackupOutcome => ({
      version,
      dryRun: c.dryRun,
      bytesByPart: c.bytesByPart,
      filesByPart: c.filesByPart,
      filesTransferred: c.files,
      bytesTransferred: c.bytes,
      warnings: c.warnings,
      permissionDenied: c.permissionDenied,
      deletedVersions: deleted,
      duration: (Date.now() - c.start) / 1000,
      failedParts: c.failedParts,
    });
    if (c.dryRun) return outcome(null, []);

    // Sauvegarde par partie : les parties en échec partent dans une version incomplète, reprise la prochaine fois ;
    // les autres forment une version partielle. Aucune partie réussie : la version de travail reste à reprendre.
    const failed = new Set(c.failedParts.map((f) => f.target));
    const parts = c.parts.filter((p) => !failed.has(p.target));
    if (failed.size > 0 && parts.length === 0) throw BackupError.partsFailed(c.failedParts.map((f) => f.error));
    // Parties en échec, et parties hors d'une sélection (`--only`) dont une reprise avait mis des copies de côté : tout
    // part dans une version incomplète, reprise ensuite. Rien de mis de côté n'est supprimé.
    const left = (await resumeTargets(c.work)).filter((target) => !failed.has(target));
    if (failed.size > 0 || left.length > 0) await keepFailedForResume(c, [...failed, ...left]);
    const partial = c.partial || failed.size > 0;

    tracker.step("listing");
    await writeChecksums(c.work, c.sources, {
      isCancelled: () => this.cancelled,
      progress: (done, total, current) => tracker.step("checksums", { done, total, current }),
    });
    if (this.cancelled) throw BackupError.cancelled();
    tracker.step("version");
    await writeManifest(c.work, {
      extra: c.manifestExtra,
      date: c.now,
      machine: c.machine,
      macos: await (this.options.macos ?? macOSVersionString)(),
      parts,
      bytesTransferred: c.bytes,
      partial,
    });

    const name = path.basename(c.work).slice(INCOMPLETE_PREFIX.length);
    await rename(c.work, path.join(c.versionsDir, name));
    if (!partial) {
      const latest = path.join(c.versionsDir, LATEST_LINK);
      await unlink(latest).catch(() => {});
      await symlink(name, latest).catch(() => {});
    }
    // Versions en trop supprimées seulement après une réussite : pas quand des parties ont échoué.
    const deleted = failed.size > 0 ? [] : await this.applyRetention(c.versionsDir, c.retention, c.now);
    return outcome(name, deleted);
  }

  /** Supprime les versions hors rétention (seulement après une réussite). */
  async applyRetention(dir: string, retention: Retention, now: Date): Promise<string[]> {
    const keep = this.options.retentionKeep;
    if (!keep) return [];
    const deleted = await excessVersions(dir, retention, now, keep);
    for (const n of deleted) await rm(path.join(dir, n), { recursive: true });
    return deleted;
  }
}
