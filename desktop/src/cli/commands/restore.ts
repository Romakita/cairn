// `cairn restore [--from DIR | --destination ID] [--list] [--machine M] [--version V] [--parts a,b]
// [--target NOM=CHEMIN]… [--tool ID]… [--replace-databases] [--check] [--apply] [--yes] [--json]` (port de `CLI.restore`).
// SIMULATION par défaut : rien n'est écrit sans `--apply`, qui demande confirmation (sauf `--yes`) ; le verrou
// `restore` est pris par `RestoreService`. La destination est ouverte sans rien créer, avec toutes ses machines
// (`RestoreCatalog`, `--list` les affiche) ; sur un Mac neuf, le mot de passe du partage, puis celui de l'image de la
// machine à restaurer, sont demandés sans écho. Les étapes administrateur (Homebrew) s'ouvrent dans
// Terminal ; un outil IA ouvert doit être quitté avant que ses données soient restaurées.

import { displayName } from "../../core/ai/profiles.ts";
import { keychainSecrets } from "../../core/backup/secrets.ts";
import type { SessionDependencies } from "../../core/backup/session.ts";
import { ProviderError } from "../../core/backup/types.ts";
import { isoDate } from "../../core/dates.ts";
import { Fmt } from "../../core/format.ts";
import { systemRunner } from "../../core/inventory/collector.ts";
import type { JSONValue } from "../../core/json.ts";
import { t } from "../../core/l10n.ts";
import { OperationLockError } from "../../core/lock.ts";
import { machineName } from "../../core/machine.ts";
import { expandTilde } from "../../core/paths.ts";
import { RestoreCatalog } from "../../core/restore/catalog.ts";
import {
  defaultPlan,
  folderTargets,
  quitWaiter,
  type RestorePlan,
  RestoreService,
} from "../../core/restore/service.ts";
import {
  archMatches,
  chooseVersion,
  currentArch,
  openRestoreSource,
  type RestoreSource,
  type RestoreVersion,
  versionDate,
} from "../../core/restore/source.ts";
import { targetIsMissing, terminalAdminWaiter } from "../../core/restore/system.ts";
import { confirm as askConfirmation, askPassword as askHidden } from "../prompt.ts";
import { type CommandEnv, Exit, type ExitCode, errorText, pad, printJSON, readConfig, wantsHelp } from "../shared.ts";

interface Options {
  from?: string;
  destinationId?: string;
  version?: string;
  /** Machine de la version (`--machine`). */
  machine?: string;
  /** Liste les sauvegardes de la destination, sans rien restaurer. */
  list: boolean;
  parts?: Set<string>;
  targets: Record<string, string>;
  tools: string[];
  apply: boolean;
  yes: boolean;
  check: boolean;
  replaceDatabases: boolean;
  json: boolean;
}

/** Arguments ; `null` : erreur d'usage (valeur absente, `--target` sans `=`, option inconnue). */
function parse(args: readonly string[], unknown: (option: string) => void): Options | null {
  const o: Options = {
    targets: {},
    tools: [],
    list: false,
    apply: false,
    yes: false,
    check: false,
    replaceDatabases: false,
    json: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string | undefined => {
      i += 1;
      return args[i];
    };
    switch (a) {
      case "--json":
        o.json = true;
        break;
      case "--from": {
        const v = value();
        if (v === undefined) return null;
        o.from = expandTilde(v);
        break;
      }
      case "--destination": {
        const v = value();
        if (v === undefined) return null;
        o.destinationId = v;
        break;
      }
      case "--list":
        o.list = true;
        break;
      case "--machine": {
        const v = value();
        if (v === undefined) return null;
        o.machine = v;
        break;
      }
      case "--version": {
        const v = value();
        if (v === undefined) return null;
        o.version = v;
        break;
      }
      case "--parts": {
        const v = value();
        if (v === undefined) return null;
        o.parts = new Set(v.split(",").filter((p) => p !== ""));
        break;
      }
      case "--target": {
        const v = value();
        const eq = v?.indexOf("=") ?? -1;
        if (v === undefined || eq < 0) return null;
        o.targets[v.slice(0, eq)] = expandTilde(v.slice(eq + 1));
        break;
      }
      case "--tool": {
        const v = value();
        if (v === undefined) return null;
        o.tools.push(v);
        break;
      }
      case "--replace-databases":
        o.replaceDatabases = true;
        break;
      case "--apply":
        o.apply = true;
        break;
      case "--yes":
      case "-y":
        o.yes = true;
        break;
      case "--check":
        o.check = true;
        break;
      default:
        unknown(a);
        return null;
    }
  }
  return o;
}

export async function restore({ args, store, io, context }: CommandEnv): Promise<ExitCode> {
  if (wantsHelp(args)) {
    io.out(t("cli.restore.help"));
    return Exit.ok;
  }
  const o = parse(args, (a) => io.err(t("cli.unknown_option", a)));
  if (!o) return Exit.usage;
  // `--list` et `--machine` portent sur une destination : avec `--from`, refusés avant toute restauration.
  if (o.from !== undefined && (o.list || o.machine !== undefined)) {
    io.err(t("cli.restore.from_conflict"));
    return Exit.usage;
  }
  const ask = context.askPassword ?? askHidden;

  // Source : dossier donné, ou version d'une destination configurée.
  let catalog: RestoreCatalog | null = null;
  try {
    let sourceDir: string;
    if (o.from !== undefined) {
      sourceDir = o.from;
    } else {
      const config = await readConfig(store);
      const d = config.destinations.find((x) => o.destinationId === undefined || x.id === o.destinationId);
      if (!d) {
        io.err(t("cli.backup.no_destination"));
        return Exit.usage;
      }
      const overrides: Partial<SessionDependencies> = context.backup ?? {};
      const machine = overrides.machine ?? (await machineName());
      catalog = new RestoreCatalog(d, { ...overrides, secrets: overrides.secrets ?? keychainSecrets, machine });
      const opened = await openCatalog(catalog, o, machine, (prompt) => ask(prompt), d.url ?? d.id, io);
      if (opened !== null) return opened;
      if (o.list) return listCatalog(catalog, machine, o.json, io);
      const all = catalog.versions().filter((v) => o.machine === undefined || v.machine === o.machine);
      // Version demandée absente : erreur d'usage, jamais de repli silencieux sur une autre version.
      const choice = chooseVersion(all, machine, o.version, o.machine);
      if ("error" in choice) {
        if (choice.error === "unknownVersion") {
          io.err(t("cli.verify.unknown_version", o.version ?? ""));
          return Exit.usage;
        }
        io.err(t("cli.restore.no_version"));
        return Exit.failure;
      }
      sourceDir = choice.path;
    }
    const source = await openRestoreSource(sourceDir);
    if (!source) {
      io.err(t("cli.restore.unknown_format", sourceDir));
      return Exit.failure;
    }
    // Version inachevée, choisie sur la destination ou donnée avec `--from` : des fichiers peuvent manquer.
    if (source.incomplete) io.err(t("cli.restore.incomplete_warning"));
    return await restoreFrom(source, o, { store, io, context, args });
  } finally {
    await catalog?.close().catch(() => {});
  }
}

/**
 * Ouvre le catalogue : mot de passe du partage demandé une fois s'il manque, puis celui de l'image verrouillée de la
 * machine à restaurer (`--machine`, sinon quand aucune version n'est lisible : Mac neuf). Renvoie un code de sortie
 * en cas d'échec, `null` si tout est ouvert. `--list` ne demande que le partage.
 */
async function openCatalog(
  catalog: RestoreCatalog,
  o: Options,
  machine: string,
  ask: (prompt: string) => Promise<string | null>,
  where: string,
  io: CommandEnv["io"],
): Promise<ExitCode | null> {
  for (let shareAsked = false; ; ) {
    try {
      await catalog.open();
      break;
    } catch (error) {
      if (error instanceof ProviderError && error.reason === "missingPassword" && !shareAsked) {
        shareAsked = true;
        const pw = await ask(t("cli.restore.share_password", where));
        if (pw === null) return Exit.failure;
        catalog.sharePassword = pw;
        continue;
      }
      io.err(errorText(error));
      return Exit.failure;
    }
  }
  if (o.list) return null;
  const locked = catalog
    .imageList()
    .filter((i) => i.access === "locked" || i.access === "wrongPassword")
    .filter((i) =>
      o.machine !== undefined ? i.machine === o.machine : catalog.versions().length === 0 || i.machine === machine,
    );
  for (const image of locked) {
    const pw = await ask(t("cli.restore.image_password_of", image.machine));
    if (pw === null) return Exit.failure;
    const access = await catalog.unlock(image.name, pw);
    if (access !== "open") {
      io.err(catalog.imageList().find((i) => i.name === image.name)?.error ?? t("cli.restore.image_locked"));
      return Exit.failure;
    }
  }
  return null;
}

/** `--list` : une ligne par version (machine, version, état) et par image fermée (verrouillée, occupée…). */
function listCatalog(catalog: RestoreCatalog, machine: string, json: boolean, io: CommandEnv["io"]): ExitCode {
  const order = (m: string) => (m === machine ? "" : `1${m}`);
  const time = (v: RestoreVersion) => versionDate(v.version)?.getTime() ?? 0;
  const versions = [...catalog.versions()].sort(
    (a, b) => order(a.machine).localeCompare(order(b.machine)) || time(b) - time(a),
  );
  const closed = catalog.imageList().filter((i) => i.access !== "open");
  if (json) {
    printJSON(
      {
        versions: versions.map((v) => ({
          machine: v.machine,
          version: v.version,
          status: v.status,
          image: v.image ?? null,
        })),
        images: catalog.imageList().map((i) => ({ machine: i.machine, image: i.name, access: i.access })),
      },
      io,
    );
    return Exit.ok;
  }
  if (versions.length === 0 && closed.length === 0) {
    io.out(t("cli.restore.no_version"));
    return Exit.ok;
  }
  for (const v of versions) {
    const date = versionDate(v.version);
    io.out(`${pad(v.machine, 24)} ${pad(date ? isoDate(date) : v.version, 22)} ${t(`cli.restore.status.${v.status}`)}`);
  }
  for (const i of closed) io.out(`${pad(i.machine, 24)} ${pad("—", 22)} ${t(`cli.restore.access.${i.access}`)}`);
  return Exit.ok;
}

async function restoreFrom(source: RestoreSource, o: Options, env: CommandEnv): Promise<ExitCode> {
  const { io, store, context } = env;
  const overrides = context.restore ?? {};
  const home = overrides.home ?? context.backup?.home;
  const service = new RestoreService(source, {
    statePaths: { stateDir: store.paths.state },
    waitForAdmin: terminalAdminWaiter({
      runner: overrides.runner ?? systemRunner(home),
      onOpen: () => io.err(t("cli.restore.terminal")),
    }),
    waitForQuit: quitWaiter({ onWait: (p) => io.err(t("restore.quit_tool", displayName(p))) }),
    ...overrides,
    ...(home !== undefined ? { home } : {}),
  });
  // En JSON, la sortie standard ne reçoit qu'un objet ; les messages restent sur la sortie d'erreur.
  const human = (text: string) => {
    if (!o.json) io.out(text);
  };
  const report: Record<string, JSONValue> = {
    source: {
      kind: source.kind,
      path: source.root,
      date: source.date ? isoDate(source.date) : null,
      machine: source.machine,
      arch: source.arch,
      arch_matches: archMatches(source),
    },
    apply: o.apply,
  };
  human(
    t(
      "cli.restore.source",
      source.kind === "legacy" ? t("cli.restore.legacy") : "Cairn",
      source.date ? Fmt.date(source.date) : "—",
      source.machine,
      source.arch,
    ),
  );
  if (!archMatches(source)) io.err(t("cli.restore.arch_warning", source.arch, currentArch()));

  if (o.check) {
    const { present, missing } = await service.check();
    if (o.json) {
      report.check = { present, missing };
      printJSON(report, io);
      return Exit.ok;
    }
    io.out(t("cli.restore.check", present.length, missing.length));
    for (const m of missing) io.out(`  ✗ ${m}`);
    io.out(t("cli.restore.manual"));
    return Exit.ok;
  }

  const want = (p: string) => o.parts?.has(p) ?? true;
  // --tool ID (répétable) : seulement ces outils IA ; un outil absent de la sauvegarde est une erreur d'usage.
  const missingTool = o.tools.find((id) => !source.aiTools.includes(id));
  if (missingTool !== undefined) {
    io.err(t("cli.restore.unknown_tool", missingTool, source.aiTools.join(", ")));
    return Exit.usage;
  }
  const plan: RestorePlan = {
    ...defaultPlan(),
    tools: want("tools"),
    home: want("home") && source.home !== null,
    ai: want("ai")
      ? o.tools.length === 0
        ? [...source.aiTools]
        : source.aiTools.filter((x) => o.tools.includes(x))
      : [],
    replaceDatabases: o.replaceDatabases,
    folders: folderTargets(),
  };
  if (want("folders"))
    for (const f of source.folders)
      plan.folders[f.name] = (Object.hasOwn(o.targets, f.name) ? o.targets[f.name] : undefined) ?? f.originalPath;
  for (const [name, target] of Object.entries(plan.folders)) {
    if (await targetIsMissing(target)) io.err(t("cli.restore.missing_target", name, target));
  }
  const sizes = await service.sizes(plan);
  report.bytes_by_part = sizes;
  report.folders = plan.folders;
  for (const part of Object.keys(sizes).sort()) human(`  ${pad(part, 28)} ${Fmt.bytes(sizes[part] ?? 0)}`);
  if (o.apply && !o.yes && !(await (context.confirm ?? askConfirmation)(t("cli.restore.confirm")))) {
    io.err(t("cli.cancelled"));
    return Exit.failure;
  }
  let steps: Awaited<ReturnType<RestoreService["run"]>>;
  try {
    steps = await service.run(plan, { apply: o.apply });
  } catch (error) {
    if (error instanceof OperationLockError && error.reason === "alreadyHeld") {
      io.err(t("cli.busy"));
      return Exit.failure;
    }
    throw error;
  }
  const ok = steps.every((s) => s.ok);
  if (o.json) {
    report.steps = steps.map((s) => ({ step: s.step, ok: s.ok, detail: s.detail }));
    report.ok = ok;
    printJSON(report, io);
    return ok ? Exit.ok : Exit.failure;
  }
  for (const s of steps) {
    const line = `  ${s.ok ? "✓ " : "✗ "}${s.step}${s.detail === "" ? "" : ` — ${s.detail}`}`;
    if (s.ok) io.out(line);
    else io.err(line);
  }
  io.out(t(o.apply ? "cli.restore.manual" : "cli.restore.simulation"));
  return ok ? Exit.ok : Exit.failure;
}
