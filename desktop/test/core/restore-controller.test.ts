// Restauration depuis l'interface (change `restore-any-machine`) : le main ouvre toutes les machines de la destination,
// déverrouille une image depuis la liste, ne renvoie jamais un mot de passe, et demande d'accepter une version inachevée.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MemorySecrets } from "../../src/core/backup/secrets.ts";
import { destination } from "../../src/core/config.ts";
import type { Host } from "../../src/main/host.ts";
import { RestoreController } from "../../src/main/restore.ts";
import { withTempDir } from "../helpers/backup-env.ts";
import { type FakeImage, fakeImages } from "../helpers/backup-fakes.ts";

function version(root: string, machine: string, name: string, complete = true): void {
  const dir = path.join(root, "cairn", machine, "versions", name);
  mkdirSync(path.join(dir, "home"), { recursive: true });
  if (complete) {
    writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ machine, arch: "arm64", parts: [{ kind: "home", target: "home", source: "/Users/x" }] }),
    );
  }
}

function controller(dir: string) {
  const dest = path.join(dir, "dest");
  version(path.join(dest, "cairn-A.sparsebundle"), "A", "2026-11-01T120000");
  version(path.join(dest, "cairn-A.sparsebundle"), "A", ".incomplete-2026-11-28T123842", false);
  version(path.join(dest, "cairn-B.sparsebundle"), "B", "2026-10-01T120000");
  const secrets = new MemorySecrets();
  const { runner, calls } = fakeImages({ "cairn-A.sparsebundle": { password: "pw-a" }, "cairn-B.sparsebundle": {} });
  const d = destination("syno", "local", { path: dest, encrypted: true });
  const host = {
    config: () => ({ destinations: [d] }),
    machine: async () => "B",
    changed: () => {},
  } as unknown as Host;
  return { c: new RestoreController(host, { secrets, hdiutil: runner }), secrets, calls };
}

describe("restore-controller", () => {
  test("Mac B : toutes les machines, image de A déverrouillée depuis la liste, mot de passe jamais renvoyé", async () => {
    await withTempDir(async (dir) => {
      const { c, secrets, calls } = controller(dir);
      const source = { kind: "destination" as const, destination: "syno" };
      const first = await c.plan({ source });
      expect(first.images.map((i) => [i.machine, i.access, i.thisMac])).toEqual([
        ["B", "open", true],
        ["A", "locked", false],
      ]);
      expect(first.versions.map((v) => v.machine)).toEqual(["B"]);
      expect(first.version).toBe("2026-10-01T120000");

      const image = "cairn-A.sparsebundle";
      const wrong = await c.plan({ source, imagePasswords: { [image]: "faux" }, saveImagePasswords: [image] });
      expect(wrong.images[1]?.access).toBe("wrongPassword");
      expect(await secrets.imagePassword("syno", "A")).toBeNull();

      const opened = await c.plan({ source, imagePasswords: { [image]: "pw-a" }, saveImagePasswords: [image] });
      expect(opened.images[1]?.access).toBe("open");
      expect(await secrets.imagePassword("syno", "A")).toBe("pw-a");
      // Ce Mac d'abord, puis A de la plus récente à la plus ancienne.
      expect(opened.versions.map((v) => [v.machine, v.status])).toEqual([
        ["B", "complete"],
        ["A", "incomplete"],
        ["A", "complete"],
      ]);
      expect(JSON.stringify(opened)).not.toContain("pw-a");

      // Le catalogue reste ouvert : sans mot de passe, A reste lisible.
      const again = await c.plan({ source, version: "2026-11-01T120000", versionMachine: "A" });
      expect(again.details?.machine).toBe("A");
      await c.close();
      expect(calls.filter((x) => x[0] === "detach").length).toBe(2);
    });
  });

  test("version inachevée : avertissement à accepter avant le contenu", async () => {
    await withTempDir(async (dir) => {
      const { c } = controller(dir);
      const source = { kind: "destination" as const, destination: "syno" };
      const imagePasswords = { "cairn-A.sparsebundle": "pw-a" };
      const name = ".incomplete-2026-11-28T123842";
      const warned = await c.plan({ source, imagePasswords, version: name, versionMachine: "A" });
      expect(warned.needsIncompleteConfirmation).toBe(true);
      expect(warned.details).toBeNull();
      const accepted = await c.plan({ source, version: name, versionMachine: "A", acceptIncomplete: true });
      expect(accepted.needsIncompleteConfirmation).toBe(false);
      expect(accepted.details).toMatchObject({ machine: "A", home: true });
      await c.close();
    });
  });

  test("version inachevée choisie directement comme dossier : même avertissement à accepter", async () => {
    await withTempDir(async (dir) => {
      const { c } = controller(dir);
      const source = {
        kind: "folder" as const,
        path: path.join(dir, "dest/cairn-A.sparsebundle/cairn/A/versions/.incomplete-2026-11-28T123842"),
      };
      const warned = await c.plan({ source });
      expect(warned.needsIncompleteConfirmation).toBe(true);
      expect(warned.details).toBeNull();
      const simulated = await c.plan({ source, simulate: true });
      expect(simulated.simulated).toBe(false);
      const accepted = await c.plan({ source, acceptIncomplete: true });
      expect(accepted.needsIncompleteConfirmation).toBe(false);
      expect(accepted.details).toMatchObject({ machine: "A", home: true });
      await c.close();
    });
  });

  test("montage emprunté à une sauvegarde de ce Mac, détaché depuis : l'image est rouverte", async () => {
    await withTempDir(async (dir) => {
      const dest = path.join(dir, "dest");
      const mounted = path.join(dir, "Volumes/Cairn");
      version(mounted, "B", "2026-11-01T120000");
      version(path.join(dest, "cairn-B.sparsebundle"), "B", "2026-11-01T120000");
      const images: Record<string, FakeImage> = { "cairn-B.sparsebundle": { attachedAt: mounted } };
      const { runner, calls } = fakeImages(images);
      const d = destination("syno", "local", { path: dest, encrypted: true });
      const host = { config: () => ({ destinations: [d] }), machine: async () => "B", changed: () => {} };
      const c = new RestoreController(host as unknown as Host, { secrets: new MemorySecrets(), hdiutil: runner });
      const source = { kind: "destination" as const, destination: "syno" };
      expect((await c.plan({ source })).details?.path).toStartWith(mounted);
      images["cairn-B.sparsebundle"]!.attachedAt = undefined; // la sauvegarde a fini et détaché l'image
      const again = await c.plan({ source, version: "2026-11-01T120000", versionMachine: "B" });
      expect(again.images[0]?.access).toBe("open");
      expect(again.details?.path).toStartWith(path.join(dest, "cairn-B.sparsebundle"));
      expect(calls.find((x) => x[0] === "attach")).toContain("-readonly");
      await c.close();
    });
  });

  test("« Restaurer cette sauvegarde » depuis la fiche : la machine de cette image d'abord", async () => {
    await withTempDir(async (dir) => {
      const { c } = controller(dir);
      const plan = await c.plan({
        source: { kind: "destination", destination: "syno", image: "cairn-A.sparsebundle" },
        imagePasswords: { "cairn-A.sparsebundle": "pw-a" },
      });
      expect([plan.versionMachine, plan.version]).toEqual(["A", "2026-11-01T120000"]);
      await c.close();
    });
  });
});
