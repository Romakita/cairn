// Sauvegarde par partie : une partie en échec n'arrête pas les autres, qui forment une version partielle ; la partie
// en échec est reprise à la sauvegarde suivante (openspec/changes/backup-by-part).
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { BackupEngine, keepFailedForResume, RESUME_DIR } from "../../src/core/backup/engine.ts";
import { readDamaged, writeDamaged } from "../../src/core/backup/integrity.ts";
import { BackupService } from "../../src/core/backup/run.ts";
import {
  decodeRunState,
  destinationState,
  emptyDestinationState,
  encodeRunState,
  loadRunState,
  recordParts,
  updateRunState,
} from "../../src/core/backup/run-state.ts";
import { backupPart } from "../../src/core/backup/types.ts";
import {
  INCOMPLETE_PREFIX,
  LATEST_LINK,
  listVersions,
  versionName,
  versionsDir,
} from "../../src/core/backup/versions.ts";
import { RECOMMENDED_RETENTION } from "../../src/core/config.ts";
import { TestClock, testConfig, testDeps, testPaths, withTempDir, writeFile } from "../helpers/backup-env.ts";

/** rsync qui échoue (code 11, disque plein) pour toute copie dont un argument contient `marker`, tant que `fail` existe. */
function rsyncFailingOn(dir: string, marker: string): { path: string; heal: () => void } {
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "rsync");
  const fail = path.join(dir, "fail");
  writeFileSync(fail, "");
  writeFileSync(
    script,
    `#!/bin/sh
if [ -f '${fail}' ]; then
  for a in "$@"; do case "$a" in *${marker}*) echo "rsync: write failed: No space left on device" >&2; exit 11;; esac; done
fi
exec /usr/bin/rsync "$@"
`,
  );
  chmodSync(script, 0o755);
  return { path: script, heal: () => rmSync(fail, { force: true }) };
}

describe("sauvegarde par partie", () => {
  test("un dossier en échec : version partielle des autres parties, puis reprise de la partie en échec", async () => {
    await withTempDir(async (dir) => {
      const home = path.join(dir, "home");
      const big = path.join(dir, "big");
      const dest = path.join(dir, "dest");
      writeFile(path.join(home, ".zshrc"), 10);
      writeFile(path.join(big, "a/one.bin"), 1000);
      writeFile(path.join(big, "b/two.bin"), 1000);
      const parts = [backupPart("home", "home", home), backupPart("folder", "folders/big", big)];
      const params = { parts, root: dest, retention: RECOMMENDED_RETENTION, dryRun: false, machine: "m" };
      const rsync = rsyncFailingOn(path.join(dir, "bin"), "/big");

      // 1. folders/big échoue : home est quand même sauvegardé, dans une version partielle.
      const first = await new BackupEngine({ rsync: { path: rsync.path, gnu: false } }).run({
        ...params,
        now: new Date("2026-12-02T10:00:00Z"),
      });
      expect(first.failedParts.map((f) => f.target)).toEqual(["folders/big"]);
      expect(first.failedParts[0]!.error).toContain("No space left on device");
      expect(first.deletedVersions).toEqual([]);
      const vdir = versionsDir(dest, "m");
      const partial = path.join(vdir, first.version!);
      const manifest = JSON.parse(readFileSync(path.join(partial, "manifest.json"), "utf8"));
      expect(manifest.partial).toBe(true);
      expect(manifest.parts.map((p: { target: string }) => p.target)).toEqual(["home"]);
      expect(existsSync(path.join(partial, "home/.zshrc"))).toBe(true);
      expect(existsSync(path.join(partial, "folders"))).toBe(false);
      expect(existsSync(path.join(partial, RESUME_DIR))).toBe(false);
      expect(existsSync(path.join(vdir, LATEST_LINK))).toBe(false); // pas une sauvegarde complète
      // La copie interrompue de folders/big attend la reprise dans une version incomplète.
      const incomplete = readdirSync(vdir).filter((n) => n.startsWith(INCOMPLETE_PREFIX));
      expect(incomplete).toHaveLength(1);
      expect(existsSync(path.join(vdir, incomplete[0]!, RESUME_DIR, "folders/big/1"))).toBe(true);

      // 2. Sauvegarde suivante (rsync réparé) : reprise de la version incomplète, version complète.
      rsync.heal();
      const engine = new BackupEngine({ rsync: { path: "/usr/bin/rsync", gnu: false } });
      const copied = await engine.copy({ ...params, now: new Date("2026-12-02T11:00:00Z") });
      expect(copied.resumed).toBe(true);
      expect(copied.failedParts).toEqual([]);
      const second = await engine.finish(copied);
      expect(second.failedParts).toEqual([]);
      const full = path.join(vdir, second.version!);
      expect(JSON.parse(readFileSync(path.join(full, "manifest.json"), "utf8")).partial).toBe(false);
      expect(existsSync(path.join(full, "home/.zshrc"))).toBe(true);
      expect(existsSync(path.join(full, "folders/big/a/one.bin"))).toBe(true);
      expect(existsSync(path.join(full, "folders/big/b/two.bin"))).toBe(true);
      expect(existsSync(path.join(full, RESUME_DIR))).toBe(false);
      expect(readlinkSync(path.join(vdir, LATEST_LINK))).toBe(second.version!);
      expect(readdirSync(vdir).filter((n) => n.startsWith(INCOMPLETE_PREFIX))).toEqual([]);
      expect(await listVersions(vdir)).toEqual([first.version!, second.version!]);
    });
  }, 60_000);

  test("toutes les parties en échec : aucune version, la version incomplète reste à reprendre", async () => {
    await withTempDir(async (dir) => {
      const big = path.join(dir, "big");
      const dest = path.join(dir, "dest");
      writeFile(path.join(big, "one.bin"), 1000);
      const rsync = rsyncFailingOn(path.join(dir, "bin"), "/big");
      const engine = new BackupEngine({ rsync: { path: rsync.path, gnu: false } });
      await expect(
        engine.run({
          parts: [backupPart("folder", "folders/big", big)],
          root: dest,
          retention: RECOMMENDED_RETENTION,
          dryRun: false,
          machine: "m",
        }),
      ).rejects.toThrow("No space left on device");
      const vdir = versionsDir(dest, "m");
      expect(await listVersions(vdir)).toEqual([]);
      expect(readdirSync(vdir).filter((n) => n.startsWith(INCOMPLETE_PREFIX))).toHaveLength(1);
    });
  }, 60_000);

  test("état par partie : réussite et échec notés, relus depuis runs.json", () => {
    const ds = emptyDestinationState();
    const d1 = new Date("2026-12-02T10:00:00Z");
    const d2 = new Date("2026-12-02T11:00:00Z");
    recordParts(ds, { succeeded: ["home"], failed: [{ target: "folders/big", error: "code 11" }], date: d1 });
    recordParts(ds, { succeeded: ["folders/big"], failed: [], date: d2 });
    expect(ds.parts).toEqual({
      home: { lastSuccess: d1 },
      "folders/big": { lastSuccess: d2, lastFailure: d1 },
    });
    const text = encodeRunState({ destinations: { nas: ds } });
    expect(text).toContain('"lastSuccess" : "2026-12-02T11:00:00Z"');
    expect(decodeRunState(text).destinations.nas!.parts).toEqual(ds.parts!);
  });

  test("service : destination en échec, version partielle écrite, état de chaque partie", async () => {
    await withTempDir(async (dir) => {
      const small = path.join(dir, "small");
      const big = path.join(dir, "big");
      writeFile(path.join(small, "a.txt"), 10);
      writeFile(path.join(big, "b.bin"), 1000);
      const paths = testPaths(dir);
      const config = testConfig([big, small], [{ id: "disk", path: path.join(dir, "dest") }]);
      const rsync = rsyncFailingOn(path.join(dir, "bin"), "/big");
      const service = new BackupService(paths, config, testDeps({ rsync: { path: rsync.path, gnu: false } }));
      const [r] = await service.run();
      expect(r!.error).toContain("folders/big");
      expect(r!.outcome?.version).not.toBeNull();
      const ds = destinationState(await loadRunState(paths), "disk");
      expect(ds.lastSuccess).toBeUndefined();
      expect(ds.lastFailure).toBeInstanceOf(Date);
      expect(ds.lastError).toContain("folders/big");
      expect(ds.parts?.["folders/small"]?.lastSuccess).toBeInstanceOf(Date);
      expect(ds.parts?.["folders/big"]?.lastError).toContain("No space left on device");
    });
  }, 60_000);

  test("relance dans la même seconde : la version incomplète de reprise n'est jamais le dossier de travail", async () => {
    await withTempDir(async (dir) => {
      const vdir = path.join(dir, "versions");
      const now = new Date("2026-12-02T10:00:00Z");
      // Version incomplète laissée par une première tentative (`now + 1 s`), reprise dans la même seconde.
      const work = path.join(vdir, INCOMPLETE_PREFIX + versionName(new Date(now.getTime() + 1000)));
      writeFile(path.join(work, RESUME_DIR, "folders/big/1/old.bin"), 10);
      writeFile(path.join(work, "folders/big/new.bin"), 10);
      const next = await keepFailedForResume({ work, versionsDir: vdir, now }, ["folders/big"]);
      expect(next).not.toBe(work);
      expect(path.basename(next) > path.basename(work)).toBe(true);
      expect(existsSync(path.join(next, RESUME_DIR, "folders/big/1/old.bin"))).toBe(true);
      expect(existsSync(path.join(next, RESUME_DIR, "folders/big/2/new.bin"))).toBe(true);
    });
  });

  test("une partie en échec garde ses fichiers abîmés dans l'état de la destination", async () => {
    await withTempDir(async (dir) => {
      const small = path.join(dir, "small");
      const big = path.join(dir, "big");
      writeFile(path.join(small, "a.txt"), 10);
      writeFile(path.join(big, "b.bin"), 1000);
      const paths = testPaths(dir);
      const config = testConfig([big, small], [{ id: "disk", path: path.join(dir, "dest") }]);
      // 1. Sauvegarde complète, puis un fichier de folders/big est déclaré abîmé dans cette version.
      const clock = new TestClock(new Date());
      const [first] = await new BackupService(paths, config, testDeps({ now: clock.now })).run();
      const vdir = versionsDir(path.join(dir, "dest"), "m");
      const v1 = first!.outcome!.version!;
      await writeDamaged(path.join(vdir, v1), ["folders/big/b.bin"]);
      await updateRunState(paths, (s) => {
        s.destinations.disk!.damagedVersions = [v1];
      });
      // 2. La copie de folders/big échoue : rien n'a été recopié, la version reste abîmée.
      const rsync = rsyncFailingOn(path.join(dir, "bin"), "/big");
      clock.advance(60_000);
      const deps = testDeps({ now: clock.now, rsync: { path: rsync.path, gnu: false } });
      const [second] = await new BackupService(paths, config, deps).run();
      expect(second!.outcome?.version).toBeString(); // la version partielle (folders/small) est bien écrite
      expect((await readDamaged(path.join(vdir, v1))).has("folders/big/b.bin")).toBe(true);
      expect(destinationState(await loadRunState(paths), "disk").damagedVersions).toEqual([v1]);
    });
  }, 60_000);
});
