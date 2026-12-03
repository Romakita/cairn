// Images de la restauration : erreurs de `hdiutil attach` typées, lecture seule, image déjà attachée réutilisée.
import { describe, expect, test } from "bun:test";
import { attachFailure, SparseImage } from "../../src/core/backup/image.ts";
import { MemorySecrets } from "../../src/core/backup/secrets.ts";
import type { ProviderError } from "../../src/core/backup/types.ts";
import { fakeImages } from "../helpers/backup-fakes.ts";

describe("backup-image", () => {
  test("attachFailure : mot de passe incorrect, image occupée, autre erreur", () => {
    const wrong = (o: string) => (attachFailure(o, "/n/cairn-a.sparsebundle") as ProviderError).reason;
    expect(wrong("hdiutil: attach failed - Authentication error")).toBe("wrongImagePassword");
    expect(wrong("hdiutil: attach a échoué - Erreur d’authentification")).toBe("wrongImagePassword");
    expect(wrong("hdiutil: attach failed - Resource temporarily unavailable")).toBe("imageBusy");
    expect(wrong("hdiutil: attach failed - no mountable file systems")).toBe("image");
  });

  test("lecture seule : -readonly, mot de passe sur stdin, faux mot de passe typé", async () => {
    const { runner, calls } = fakeImages({ "cairn-a.sparsebundle": { password: "secret" } });
    const img = await SparseImage.existing("/n/cairn-a.sparsebundle", "syno", {
      secrets: new MemorySecrets(),
      hdiutil: runner,
    });
    expect(img.machine).toBe("a");
    await expect(img.attachForReading("nope")).rejects.toMatchObject({ reason: "wrongImagePassword" });
    expect(await img.attachForReading("secret")).toBe("/n/cairn-a.sparsebundle");
    const attach = calls.filter((c) => c[0] === "attach").at(-1)!;
    expect(attach).toContain("-readonly");
    expect(attach).toContain("-stdinpass");
    expect(attach.join(" ")).not.toContain("secret");
  });

  test("image déjà attachée sur ce Mac : réutilisée, jamais détachée", async () => {
    const { runner, calls } = fakeImages({ "cairn-a.sparsebundle": { attachedAt: "/Volumes/Cairn" } });
    const img = await SparseImage.existing("/n/cairn-a.sparsebundle", "syno", {
      secrets: new MemorySecrets(),
      hdiutil: runner,
    });
    expect(await img.attachForReading()).toBe("/Volumes/Cairn");
    expect(img.reused).toBe(true);
    await img.detach();
    expect(calls.some((c) => c[0] === "attach" || c[0] === "detach")).toBe(false);
  });
});
