// Restauration depuis l'interface (écran Restauration) : plan, simulation, puis application confirmée par le main.
// Port de l'écran Restauration de la 0.8.0 au-dessus de `src/core/restore` (mêmes règles que `cairn restore`) :
// - la destination est ouverte sans rien créer, avec toutes ses machines (`RestoreCatalog`) : sur un Mac neuf, le mot de
//   passe du partage est demandé (`needsPassword`), chaque image verrouillée se déverrouille depuis la liste ; un mot
//   de passe saisi n'est rangé dans le Trousseau que si l'utilisateur le demande et qu'il a ouvert l'image ;
// - `planRestore` ne copie rien : il liste les versions, ouvre la version choisie, calcule les tailles et lance la
//   simulation (`simulate`) ; `applyRestore` exige un plan simulé, demande confirmation, puis tourne en tâche de fond
//   (verrou `restore`) avec sa progression dans `restore.progress` ;
// - les étapes administrateur (Homebrew, Command Line Tools) s'ouvrent dans Terminal ; un outil IA ouvert doit être
//   quitté (l'interface affiche l'attente).
import { randomUUID } from "node:crypto";
import { BUNDLED_PROFILES, displayName } from "../core/ai/profiles.ts";
import { keychainSecrets } from "../core/backup/secrets.ts";
import type { SessionDependencies } from "../core/backup/session.ts";
import { ProviderError } from "../core/backup/types.ts";
import { systemRunner } from "../core/inventory/collector.ts";
import { t } from "../core/l10n.ts";
import { OperationLockError } from "../core/lock.ts";
import { RestoreCatalog } from "../core/restore/catalog.ts";
import {
  defaultPlan,
  folderTarget,
  folderTargets,
  quitWaiter,
  type RestorePlan,
  RestoreService,
} from "../core/restore/service.ts";
import {
  archMatches,
  type RestoreSource as CoreSource,
  chooseVersion,
  currentArch,
  defaultVersion,
  openRestoreSource,
  type RestoreVersion,
  versionDate,
  versionsOnDestination,
} from "../core/restore/source.ts";
import {
  createWorkspacesVolume,
  targetIsMissing,
  terminalAdminWaiter,
  WORKSPACES_VOLUME,
} from "../core/restore/system.ts";
import type {
  Confirmed,
  RestorePart,
  RestorePlanArgs,
  RestorePlanView,
  RestoreProgressView,
  RestoreSourceView,
  RestoreView,
} from "../shared/contract.ts";
import { ApiError, errorMessage } from "./errors.ts";
import type { Host } from "./host.ts";

const ALL_PARTS: readonly RestorePart[] = ["tools", "home", "ai", "folders"];
/** Plans gardés (le dernier compte ; les précédents restent valides le temps d'un aller-retour de l'interface). */
const MAX_PLANS = 4;

interface OpenedSource {
  /** `destination:<id>` ou `folder:<chemin>`. */
  key: string;
  /** Catalogue de la destination (toutes les machines, images ouvertes en lecture seule), `null` pour un dossier. */
  catalog: RestoreCatalog | null;
  /** Versions d'un dossier racine de destination (sans catalogue). */
  versions: RestoreVersion[];
  /** Dossier ouvert directement (version ou sauvegarde héritée), sans liste de versions. */
  direct: string | null;
}

interface StoredPlan {
  view: RestorePlanView;
  source: CoreSource;
  plan: RestorePlan;
}

function sourceKey(source: RestorePlanArgs["source"]): string {
  return source.kind === "destination"
    ? `destination:${source.destination}:${source.image ?? ""}`
    : `folder:${source.path}`;
}

/**
 * Versions et images de la vue : ce Mac d'abord, puis par machine ; les versions de la plus récente à la plus ancienne.
 * Jamais de mot de passe ni de chemin de montage.
 */
function listView(
  all: readonly RestoreVersion[],
  catalog: RestoreCatalog | null,
  machine: string,
): Pick<RestorePlanView, "versions" | "images"> {
  const order = (m: string) => (m === machine ? "" : `1${m}`);
  const time = (v: RestoreVersion) => versionDate(v.version)?.getTime() ?? 0;
  const versions = [...all]
    .sort((a, b) => order(a.machine).localeCompare(order(b.machine)) || time(b) - time(a))
    .map((v) => ({
      name: v.version,
      machine: v.machine,
      date: versionDate(v.version)?.getTime() ?? null,
      status: v.status,
      image: v.image ?? null,
      thisMac: v.machine === machine,
    }));
  const images = (catalog?.imageList() ?? [])
    .sort((a, b) => order(a.machine).localeCompare(order(b.machine)))
    .map((i) => ({ ...i, thisMac: i.machine === machine }));
  return { versions, images };
}

export class RestoreController {
  private opened: OpenedSource | null = null;
  private readonly plans = new Map<string, StoredPlan>();
  private lastPlan: RestorePlanView | null = null;
  private running = false;
  private progress: RestoreProgressView | null = null;
  private ok: boolean | null = null;
  private error: string | null = null;

  constructor(
    private readonly host: Host,
    /** Trousseau et hdiutil (tests : faux) ; le Trousseau du Mac par défaut. */
    private readonly deps: Pick<SessionDependencies, "secrets" | "hdiutil"> = { secrets: keychainSecrets },
  ) {}

  view(): RestoreView {
    return {
      available: true,
      running: this.running,
      plan: this.lastPlan,
      progress: this.progress,
      ok: this.ok,
      error: this.error,
    };
  }

  /** Ferme la destination ouverte pour la restauration (démonte ce que Cairn a monté). */
  async close(): Promise<void> {
    const opened = this.opened;
    this.opened = null;
    await opened?.catalog?.close().catch(() => {});
  }

  // MARK: Plan

  /**
   * Ouvre la source (catalogue de la destination, ou dossier) ; réutilise le catalogue tant que la source ne change pas,
   * en déverrouillant les images dont un mot de passe vient d'être saisi et en rouvrant celles à réessayer. Renvoie
   * `"share"` quand le mot de passe du partage manque.
   */
  private async open(args: RestorePlanArgs): Promise<OpenedSource | "share"> {
    const key = sourceKey(args.source);
    if (this.opened?.key === key) {
      await this.opened.catalog?.refresh();
      await this.unlock(this.opened, args);
      return this.opened;
    }
    if (this.running) throw new ApiError("busy", t("cli.busy"));
    await this.close();
    if (args.source.kind === "folder") {
      const dir = args.source.path;
      // Une version (ou une sauvegarde héritée) ouverte directement, sinon la racine d'une destination.
      if (await openRestoreSource(dir)) {
        this.opened = { key, catalog: null, versions: [], direct: dir };
      } else {
        this.opened = { key, catalog: null, versions: await versionsOnDestination(dir), direct: null };
      }
      return this.opened;
    }
    const id = args.source.destination;
    const d = this.host.config().destinations.find((x) => x.id === id);
    if (!d) throw new ApiError("notFound", t("cli.backup.no_destination"));
    const catalog = new RestoreCatalog(d, { ...this.deps, machine: await this.host.machine() });
    if (args.sharePassword !== undefined) catalog.sharePassword = args.sharePassword;
    try {
      await catalog.open(args.imagePasswords ?? {});
      const opened: OpenedSource = { key, catalog, versions: [], direct: null };
      await this.unlock(opened, args);
      this.opened = opened;
      return opened;
    } catch (error) {
      await catalog.close().catch(() => {});
      if (error instanceof ProviderError && error.reason === "missingPassword") return "share";
      if (error instanceof ProviderError) throw new ApiError("failed", error.message);
      throw error;
    }
  }

  /** Mots de passe saisis (enregistrés si demandé, après ouverture réussie) et images à réessayer. */
  private async unlock(opened: OpenedSource, args: RestorePlanArgs): Promise<void> {
    const catalog = opened.catalog;
    if (!catalog) return;
    const save = new Set(args.saveImagePasswords ?? []);
    for (const [name, pw] of Object.entries(args.imagePasswords ?? {})) {
      if (catalog.imageList().some((i) => i.name === name)) await catalog.unlock(name, pw, save.has(name));
    }
    for (const name of args.retryImages ?? []) {
      if (catalog.imageList().some((i) => i.name === name && i.access !== "open")) await catalog.unlock(name, null);
    }
  }

  async plan(args: RestorePlanArgs): Promise<RestorePlanView> {
    const opened = await this.open(args);
    const planId = randomUUID();
    const empty: RestorePlanView = {
      planId,
      source: args.source,
      needsPassword: null,
      versions: [],
      images: [],
      needsIncompleteConfirmation: false,
      version: null,
      versionMachine: null,
      details: null,
      parts: [],
      ai: [],
      replaceDatabases: false,
      sizes: {},
      steps: [],
      warnings: [],
      simulated: false,
    };
    if (typeof opened === "string") return this.remember({ ...empty, needsPassword: opened }, null);

    const machine = await this.host.machine();
    const all = opened.catalog ? opened.catalog.versions() : opened.versions;
    const listed = { ...empty, ...listView(all, opened.catalog, machine) };
    let dir: string;
    let version: string | null = null;
    let versionMachine: string | null = null;
    let chosen: RestoreVersion | undefined;
    if (opened.direct !== null) {
      dir = opened.direct;
    } else {
      // « Restaurer cette sauvegarde » (fiche destination) : la machine de cette image d'abord.
      const fromImage = args.source.kind === "destination" ? args.source.image : undefined;
      const preferred = fromImage === undefined ? [] : all.filter((v) => v.image === fromImage);
      const choice =
        args.version === undefined && preferred.length > 0
          ? { path: defaultVersion(preferred, machine) ?? "" }
          : chooseVersion(all, machine, args.version, args.versionMachine);
      if ("error" in choice) {
        if (choice.error === "unknownVersion")
          throw new ApiError("notFound", t("cli.verify.unknown_version", args.version ?? ""));
        return this.remember(listed, null);
      }
      dir = choice.path;
      chosen = all.find((v) => v.path === dir);
      version = chosen?.version ?? null;
      versionMachine = chosen?.machine ?? null;
    }
    const source = await openRestoreSource(dir);
    if (!source) throw new ApiError("failed", t("cli.restore.unknown_format", dir));
    // Version inachevée, choisie dans la liste ou ouverte directement comme dossier : avertissement à accepter avant
    // d'en montrer le contenu et le récapitulatif.
    if ((chosen?.status === "incomplete" || source.incomplete) && !args.acceptIncomplete) {
      return this.remember({ ...listed, version, versionMachine, needsIncompleteConfirmation: true }, null);
    }

    const want = (p: RestorePart) => (args.parts ?? ["tools", "home"]).includes(p);
    const plan: RestorePlan = {
      ...defaultPlan(),
      tools: want("tools") && source.toolsDir !== null,
      home: want("home") && source.home !== null,
      ai: want("ai") ? source.aiTools.filter((id) => args.tools === undefined || args.tools.includes(id)) : [],
      replaceDatabases: args.replaceDatabases ?? false,
      folders: folderTargets(),
    };
    const folders = [];
    for (const f of source.folders) {
      const target =
        (args.targets && Object.hasOwn(args.targets, f.name) ? args.targets[f.name] : undefined) ?? f.originalPath;
      const chosen = want("folders") && (args.folders === undefined || args.folders.includes(f.name));
      if (chosen) plan.folders[f.name] = target;
      folders.push({
        name: f.name,
        originalPath: f.originalPath,
        target,
        targetMissing: await targetIsMissing(target),
      });
    }
    const parts = ALL_PARTS.filter(
      (p) =>
        (p === "tools" && plan.tools) ||
        (p === "home" && plan.home) ||
        (p === "ai" && plan.ai.length > 0) ||
        (p === "folders" && Object.keys(plan.folders).length > 0),
    );
    const warnings: string[] = [];
    if (!archMatches(source)) warnings.push(t("cli.restore.arch_warning", source.arch, currentArch()));
    for (const f of folders) {
      if (f.targetMissing && folderTarget(plan, f.name) !== undefined)
        warnings.push(t("cli.restore.missing_target", f.name, f.target));
    }
    const details: RestoreSourceView = {
      kind: source.kind,
      path: source.root,
      date: source.date?.getTime() ?? null,
      machine: source.machine,
      arch: source.arch,
      currentArch: currentArch(),
      archMatches: archMatches(source),
      home: source.home !== null,
      folders,
      aiTools: source.aiTools.map((id) => {
        const p = BUNDLED_PROFILES.find((x) => x.id === id);
        return { id, name: p ? displayName(p) : id };
      }),
      tools: source.toolsDir !== null,
    };
    const view: RestorePlanView = {
      ...listed,
      version,
      versionMachine,
      details,
      parts,
      ai: plan.ai,
      replaceDatabases: plan.replaceDatabases,
      warnings,
    };
    if (args.simulate && parts.length > 0) {
      const service = this.service(source);
      view.sizes = await service.sizes(plan);
      view.steps = await service.run(plan, { apply: false });
      view.simulated = true;
    }
    return this.remember(view, { source, plan });
  }

  private remember(view: RestorePlanView, stored: { source: CoreSource; plan: RestorePlan } | null): RestorePlanView {
    if (stored && view.simulated) {
      this.plans.set(view.planId, { view, ...stored });
      while (this.plans.size > MAX_PLANS) this.plans.delete(this.plans.keys().next().value as string);
    }
    this.lastPlan = view;
    this.host.changed();
    return view;
  }

  private service(source: CoreSource): RestoreService {
    return new RestoreService(source, {
      statePaths: { stateDir: this.host.paths.state },
      waitForAdmin: terminalAdminWaiter({
        runner: systemRunner(),
        onOpen: () => this.host.message("info", t("cli.restore.terminal")),
      }),
      waitForQuit: quitWaiter(),
    });
  }

  // MARK: Volume workspaces

  /**
   * Crée le volume APFS `workspaces` (dossiers restaurés sous `/Volumes/workspaces` sur un Mac neuf), après
   * confirmation : geste irréversible, jamais fait d'office. Le plan est ensuite à refaire (cibles à revoir).
   */
  async createWorkspacesVolume(confirmed = false): Promise<Confirmed> {
    if (this.running) throw new ApiError("busy", t("cli.busy"));
    const ok =
      confirmed ||
      (await this.host.confirm({
        message: t("restore.create_volume"),
        detail: t("restore.missing_volume", `/Volumes/${WORKSPACES_VOLUME}`),
        confirm: t("restore.create_volume"),
      }));
    if (!ok) return { cancelled: true };
    const r = await createWorkspacesVolume();
    if (!r.ok) throw new ApiError("failed", r.output.trim() || t("restore.create_volume"));
    this.host.message("success", t("restore.ui.volume_created", WORKSPACES_VOLUME));
    this.host.changed();
    return { cancelled: false };
  }

  // MARK: Application

  /** Restauration réelle d'un plan simulé : confirmée (feuille ou boîte du main), puis lancée en tâche de fond. */
  async apply(planId: string, confirmed = false): Promise<Confirmed> {
    const stored = this.plans.get(planId);
    if (!stored) throw new ApiError("notFound", "unknown restore plan");
    if (this.running || this.host.isBackingUp()) throw new ApiError("busy", t("cli.busy"));
    const sizes = Object.values(stored.view.sizes).reduce((a, b) => a + b, 0);
    const ok =
      confirmed ||
      (await this.host.confirm({
        message: t("restore.run"),
        detail: [t("cli.restore.confirm"), ...stored.view.warnings].join("\n\n"),
        confirm: t("restore.run"),
        destructive: sizes > 0,
      }));
    if (!ok) return { cancelled: true };
    const service = this.service(stored.source);
    this.running = true;
    this.ok = null;
    this.error = null;
    this.progress = null;
    const off = service.on((event) => {
      if (event.type === "progress") {
        this.progress = event.progress;
        this.host.changed();
      }
    });
    this.host.changed(true);
    void service
      .run(stored.plan, { apply: true })
      .then((steps) => {
        this.ok = steps.every((s) => s.ok);
      })
      .catch((error) => {
        this.ok = false;
        this.error =
          error instanceof OperationLockError && error.reason === "alreadyHeld" ? t("cli.busy") : errorMessage(error);
      })
      .finally(async () => {
        off();
        this.running = false;
        this.plans.clear();
        await this.close();
        this.host.changed(true);
      });
    return { cancelled: false };
  }
}
