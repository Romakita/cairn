// `cairn restore` sur une destination partagée par plusieurs Mac (change `restore-any-machine`) : `--list` montre
// toutes les machines et l'état de chaque sauvegarde, `--machine` restaure celle d'un autre Mac et demande le mot de
// passe de son image disque. Destination locale temporaire, `hdiutil` simulé, Mac courant nommé « test-mac ».
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type CliContext, Exit, runCli } from "../../src/cli/index.ts";
import { listVersions, versionsDir } from "../../src/core/backup/versions.ts";
import { setLanguage } from "../../src/core/l10n.ts";
import { type FakeImage, fakeImages } from "../helpers/backup-fakes.ts";
import { removeDir, tempDir } from "../helpers/git-fixture.ts";

const MACHINE = "test-mac";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

async function run(args: string[], context: CliContext): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(
    args,
    {
      out: (t) => {
        out += `${t}\n`;
      },
      err: (t) => {
        err += `${t}\n`;
      },
    },
    { progress: { isTTY: false, write: () => {} }, ...context },
  );
  return { code, out, err };
}

/** Destination locale (`encrypted` : une image par machine), un dossier sauvegardé et un home de restauration. */
function setup(encrypted: boolean, images: Record<string, FakeImage> = {}) {
  setLanguage("en-US");
  const dir = tempDir("cairn-cli-restore");
  dirs.push(dir);
  const src = path.join(dir, "src");
  const dest = path.join(dir, "dest");
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, "a.txt"), "a");
  const cfg = path.join(dir, ".cairn/config.toml");
  mkdirSync(path.dirname(cfg), { recursive: true });
  writeFileSync(
    cfg,
    `version = 1\n[[folders]]\npath = "${src}"\n[[destinations]]\nid = "local"\nprovider = "local"\npath = "${dest}"\nencrypted = ${encrypted}\n`,
  );
  const home = path.join(dir, "home");
  mkdirSync(home, { recursive: true });
  const asked: string[] = [];
  const answers: string[] = [];
  const { runner } = fakeImages(images);
  const context: CliContext = {
    backup: { home, machine: MACHINE, hdiutil: runner },
    restore: { home },
    askPassword: async (prompt) => {
      asked.push(prompt);
      return answers.shift() ?? null;
    },
  };
  return { dir, src, dest, cfg, context, asked, answers };
}

/** Sauvegarde (en clair, sur une destination à part) puis copie la version sous `root` comme une version de `machine`. */
async function versionOf(root: string, machine: string, name: string): Promise<void> {
  const s = setup(false);
  const r = await run(["backup", "--only", "folders", "--config", s.cfg], s.context);
  expect(r.code).toBe(Exit.ok);
  const made = versionsDir(s.dest, MACHINE);
  const last = (await listVersions(made)).at(-1)!;
  const target = path.join(versionsDir(root, machine), name);
  cpSync(path.join(made, last), target, { recursive: true });
  const manifest = path.join(target, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), machine }));
}

describe("cli restore : toutes les machines", () => {
  test("--list : ce Mac d'abord, puis les autres machines, avec l'état de chaque version", async () => {
    const s = setup(false);
    await versionOf(s.dest, "Mac-A", "2026-11-01T120000");
    await versionOf(s.dest, MACHINE, "2026-10-01T120000");
    mkdirSync(path.join(versionsDir(s.dest, "Mac-A"), ".incomplete-2026-11-28T123842", "folders"), {
      recursive: true,
    });
    const r = await run(["restore", "--list", "--config", s.cfg], s.context);
    expect(r.code).toBe(Exit.ok);
    const lines = r.out.trim().split("\n");
    expect(lines[0]).toStartWith(MACHINE);
    expect(lines.slice(1).map((l) => [l.split(/\s+/)[0], l.trim().split(/\s+/).at(-1)])).toEqual([
      ["Mac-A", "interrupted"],
      ["Mac-A", "partial"],
    ]);
    expect(s.asked).toEqual([]);

    const json = await run(["restore", "--list", "--json", "--config", s.cfg], s.context);
    const parsed = JSON.parse(json.out) as { versions: { machine: string; status: string }[]; images: unknown[] };
    expect(parsed.versions.map((v) => v.status)).toEqual(["partial", "incomplete", "partial"]);
    expect(parsed.images).toEqual([]);
  }, 30_000); // vraies sauvegardes rsync : lentes quand toute la suite tourne

  test("--machine : version d'un autre Mac, avertissement si elle est inachevée", async () => {
    const s = setup(false);
    await versionOf(s.dest, "Mac-A", "2026-11-01T120000");
    const ok = await run(["restore", "--machine", "Mac-A", "--config", s.cfg], s.context);
    expect(ok.code).toBe(Exit.ok);
    expect(ok.out).toContain("— Mac-A");

    mkdirSync(path.join(versionsDir(s.dest, "Mac-A"), ".incomplete-2026-11-28T123842", "folders"), {
      recursive: true,
    });
    const r = await run(
      ["restore", "--machine", "Mac-A", "--version", ".incomplete-2026-11-28T123842", "--config", s.cfg],
      s.context,
    );
    expect(r.err).toContain("interrupted before the end");
    const unknown = await run(["restore", "--machine", "Mac-Z", "--config", s.cfg], s.context);
    expect(unknown.code).toBe(Exit.failure);
  }, 30_000); // vraies sauvegardes rsync : lentes quand toute la suite tourne

  test("--from avec --list ou --machine : refusé avant toute restauration ; --from inachevée : avertissement", async () => {
    const s = setup(false);
    await versionOf(s.dest, "Mac-A", "2026-11-01T120000");
    const from = path.join(versionsDir(s.dest, "Mac-A"), "2026-11-01T120000");
    for (const extra of [["--list"], ["--machine", "Mac-A"]]) {
      const r = await run(["restore", "--from", from, ...extra, "--apply", "--yes", "--config", s.cfg], s.context);
      expect(r.code).toBe(Exit.usage);
      expect(r.err).toContain("cannot be used with --from");
      expect(r.out).toBe("");
    }
    const incomplete = path.join(versionsDir(s.dest, "Mac-A"), ".incomplete-2026-11-28T123842");
    mkdirSync(path.join(incomplete, "folders"), { recursive: true });
    const r = await run(["restore", "--from", incomplete, "--config", s.cfg], s.context);
    expect(r.err).toContain("interrupted before the end");
  }, 30_000); // vraies sauvegardes rsync : lentes quand toute la suite tourne

  test("image verrouillée : listée sans demander, puis mot de passe faux refusé, bon mot de passe accepté", async () => {
    const s = setup(true, { "cairn-Mac-A.sparsebundle": { password: "pw-a" } });
    const image = path.join(s.dest, "cairn-Mac-A.sparsebundle");
    await versionOf(image, "Mac-A", "2026-11-01T120000");

    const list = await run(["restore", "--list", "--config", s.cfg], s.context);
    expect(list.code).toBe(Exit.ok);
    expect(list.out).toContain("locked (password needed)");
    expect(s.asked).toEqual([]);

    s.answers.push("faux");
    const wrong = await run(["restore", "--machine", "Mac-A", "--config", s.cfg], s.context);
    expect(wrong.code).toBe(Exit.failure);
    expect(s.asked).toEqual(["Disk image password of Mac-A:"]);
    expect(wrong.err).toContain("cairn-Mac-A.sparsebundle");
    expect(wrong.err).not.toContain("faux");

    s.answers.push("pw-a");
    const good = await run(["restore", "--machine", "Mac-A", "--config", s.cfg], s.context);
    expect(good.code).toBe(Exit.ok);
    expect(good.out).toContain("— Mac-A");
  }, 30_000); // vraies sauvegardes rsync : lentes quand toute la suite tourne
});
