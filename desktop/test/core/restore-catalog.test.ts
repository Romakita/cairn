// Catalogue d'une destination pour la restauration (change `restore-any-machine`) : toutes les machines, en clair ou
// dans leur image, avec l'accès à chaque image et l'état de chaque version. Rien n'est créé sur la destination.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MemorySecrets } from "../../src/core/backup/secrets.ts";
import { destination } from "../../src/core/config.ts";
import { RestoreCatalog } from "../../src/core/restore/catalog.ts";
import { defaultVersion, openRestoreSource } from "../../src/core/restore/source.ts";
import { withTempDir } from "../helpers/backup-env.ts";
import { type FakeImage, fakeImages } from "../helpers/backup-fakes.ts";

/** Version `name` de `machine` sous `root` (manifest minimal ; `null` : inachevée, sans manifest). */
function version(root: string, machine: string, name: string, manifest: Record<string, unknown> | null = {}): string {
  const dir = path.join(root, "cairn", machine, "versions", name);
  mkdirSync(path.join(dir, "home"), { recursive: true });
  if (manifest !== null) {
    writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        machine,
        arch: "arm64",
        parts: [{ kind: "home", target: "home", source: "/Users/a" }],
        ...manifest,
      }),
    );
  }
  return dir;
}

function catalog(dir: string, images: Record<string, FakeImage>, encrypted = true, secrets = new MemorySecrets()) {
  const { runner, calls } = fakeImages(images);
  const d = destination("syno", "local", { path: path.join(dir, "dest"), encrypted });
  return { cat: new RestoreCatalog(d, { secrets, machine: "B", hdiutil: runner }), calls, secrets };
}

describe("restore-catalog", () => {
  test("deux machines en clair : toutes listées, avec leur état", async () => {
    await withTempDir(async (dir) => {
      const dest = path.join(dir, "dest");
      version(dest, "A", "2026-11-01T120000");
      version(dest, "A", "2026-11-02T120000", { partial: true });
      version(dest, "B", "2026-11-03T120000");
      version(dest, "A", ".incomplete-2026-11-28T123842", null);
      mkdirSync(path.join(dest, "cairn/A/versions/.incomplete-2026-11-28T123842/.cairn-resume/folders/x/1"), {
        recursive: true,
      });
      const { cat } = catalog(dir, {}, false);
      await cat.open();
      expect(cat.versions().map((v) => [v.machine, v.version, v.status])).toEqual([
        ["A", "2026-11-01T120000", "complete"],
        ["A", "2026-11-02T120000", "partial"],
        ["A", ".incomplete-2026-11-28T123842", "incomplete"],
        ["B", "2026-11-03T120000", "complete"],
      ]);
      expect(cat.imageList()).toEqual([]);
      await cat.close();
    });
  });

  test("Mac B, seule l'image de A : ouverte en lecture seule, rien créé", async () => {
    await withTempDir(async (dir) => {
      const dest = path.join(dir, "dest");
      version(path.join(dest, "cairn-A.sparsebundle"), "A", "2026-11-01T120000");
      const { cat, calls } = catalog(dir, { "cairn-A.sparsebundle": {} });
      await cat.open();
      expect(cat.imageList()).toEqual([{ name: "cairn-A.sparsebundle", machine: "A", access: "open", error: null }]);
      expect(cat.versions().map((v) => [v.machine, v.image])).toEqual([["A", "cairn-A.sparsebundle"]]);
      expect(calls.find((c) => c[0] === "attach")).toContain("-readonly");
      expect(calls.some((c) => c[0] === "create")).toBe(false);
      expect(readdirSync(dest)).toEqual(["cairn-A.sparsebundle"]);
      await cat.close();
      expect(calls.some((c) => c[0] === "detach")).toBe(true);
    });
  });

  test("image chiffrée sans mot de passe : verrouillée, puis mot de passe faux, puis bon et enregistré", async () => {
    await withTempDir(async (dir) => {
      const dest = path.join(dir, "dest");
      version(path.join(dest, "cairn-A.sparsebundle"), "A", "2026-11-01T120000");
      version(path.join(dest, "cairn-C.sparsebundle"), "C", "2026-11-02T120000");
      const { cat, secrets } = catalog(dir, {
        "cairn-A.sparsebundle": { password: "pw-a" },
        "cairn-C.sparsebundle": {},
      });
      await cat.open();
      expect(cat.imageList().map((i) => [i.machine, i.access])).toEqual([
        ["A", "locked"],
        ["C", "open"],
      ]);
      expect(cat.versions().map((v) => v.machine)).toEqual(["C"]); // les autres machines restent utilisables
      expect(await cat.unlock("cairn-A.sparsebundle", "faux", true)).toBe("wrongPassword");
      expect(await secrets.imagePassword("syno", "A")).toBeNull(); // jamais enregistré s'il n'ouvre pas l'image
      expect(cat.imageList()[0]!.error).toContain("cairn-A.sparsebundle");
      expect(await cat.unlock("cairn-A.sparsebundle", "pw-a", true)).toBe("open");
      expect(await secrets.imagePassword("syno", "A")).toBe("pw-a"); // compte : la machine de l'image
      expect(cat.versions().map((v) => v.machine)).toEqual(["A", "C"]);
      await cat.close();
    });
  });

  test("mot de passe du Trousseau : image ouverte sans rien demander", async () => {
    await withTempDir(async (dir) => {
      version(path.join(dir, "dest", "cairn-A.sparsebundle"), "A", "2026-11-01T120000");
      const secrets = new MemorySecrets();
      await secrets.setImagePassword("syno", "A", "pw-a");
      const { cat } = catalog(dir, { "cairn-A.sparsebundle": { password: "pw-a" } }, true, secrets);
      await cat.open();
      expect(cat.imageList()[0]!.access).toBe("open");
      await cat.close();
    });
  });

  test("image occupée par une sauvegarde sur un autre Mac : « occupée », réessayer", async () => {
    await withTempDir(async (dir) => {
      version(path.join(dir, "dest", "cairn-A.sparsebundle"), "A", "2026-11-01T120000");
      const images: Record<string, FakeImage> = { "cairn-A.sparsebundle": { busy: true } };
      const { cat } = catalog(dir, images);
      await cat.open();
      expect(cat.imageList()[0]!.access).toBe("busy");
      images["cairn-A.sparsebundle"]!.busy = false; // la sauvegarde est finie
      expect(await cat.unlock("cairn-A.sparsebundle", null)).toBe("open");
      await cat.close();
    });
  });

  test("image déjà attachée sur ce Mac (sauvegarde en cours ici) : reprise, jamais détachée", async () => {
    await withTempDir(async (dir) => {
      const mounted = path.join(dir, "Volumes/Cairn");
      version(mounted, "B", "2026-11-01T120000");
      mkdirSync(path.join(dir, "dest", "cairn-B.sparsebundle"), { recursive: true });
      const { cat, calls } = catalog(dir, { "cairn-B.sparsebundle": { attachedAt: mounted } });
      await cat.open();
      expect(cat.versions().map((v) => v.path)).toEqual([path.join(mounted, "cairn/B/versions/2026-11-01T120000")]);
      await cat.close();
      expect(calls.some((c) => c[0] === "attach" || c[0] === "detach")).toBe(false);
    });
  });

  test("version inachevée : ouverte d'après le disque et la dernière version terminée ; jamais par défaut si une autre existe", async () => {
    await withTempDir(async (dir) => {
      const dest = path.join(dir, "dest");
      version(dest, "A", "2026-11-01T120000", {
        parts: [
          { kind: "home", target: "home", source: "/Users/a" },
          { kind: "folder", target: "folders/workspaces", source: "/Volumes/workspaces" },
          { kind: "folder", target: "folders/.config", source: "/Users/a/.config" },
        ],
      });
      const inc = version(dest, "A", ".incomplete-2026-11-28T123842", null);
      mkdirSync(path.join(inc, "folders/workspaces"), { recursive: true });
      mkdirSync(path.join(inc, "folders/.config"), { recursive: true }); // dossier suivi caché : gardé
      const { cat } = catalog(dir, {}, false);
      await cat.open();
      expect(defaultVersion(cat.versions(), "B")).toBe(path.join(dest, "cairn/A/versions/2026-11-01T120000"));
      const source = await openRestoreSource(inc);
      expect(source).toMatchObject({
        kind: "cairn",
        machine: "A",
        arch: "arm64",
        originalHome: "/Users/a",
        incomplete: true,
      });
      expect(source?.folders).toEqual([
        { name: ".config", originalPath: "/Users/a/.config", dir: path.join(inc, "folders/.config") },
        { name: "workspaces", originalPath: "/Volumes/workspaces", dir: path.join(inc, "folders/workspaces") },
      ]);
      expect(source?.date?.getDate()).toBe(28);
      await cat.close();
    });
  });

  test("destination vide : notCreated, rien créé", async () => {
    await withTempDir(async (dir) => {
      mkdirSync(path.join(dir, "dest"));
      const { cat } = catalog(dir, {});
      await expect(cat.open()).rejects.toMatchObject({ reason: "notCreated" });
      expect(readdirSync(path.join(dir, "dest"))).toEqual([]);
    });
  });
});
