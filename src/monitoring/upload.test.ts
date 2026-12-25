import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { uploadSourceFiles } from "./upload.js";

describe("the source files an upload collects", () => {
  let root = "";

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "octri-upload-")));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Writes the files and returns the ones a dry run would send. */
  async function collected(files: string[]): Promise<string[]> {
    for (const file of files) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), "source\n");
    }
    const result = await uploadSourceFiles({
      url: "https://monitoring.example.com",
      token: "token",
      environment: "env",
      release: "1.0.0",
      paths: [root],
      dryRun: true,
    });
    const base = relative(process.cwd(), root).replace(/\\/g, "/");
    return result.files.map((file) => file.slice(base.length + 1)).sort();
  }

  it("takes the source of an Elixir application and leaves its dependencies and build", async () => {
    const source = [
      "lib/shop.ex",
      "lib/shop_web/page.html.heex",
      "mix.exs",
      "src/shop_parser.erl",
    ];
    assert.deepEqual(
      await collected([
        ...source,
        "_build/dev/lib/shop/generated.ex",
        "deps/jason/lib/jason.ex",
      ]),
      source,
    );
  });

  it("takes every .NET language and leaves what the build writes", async () => {
    const source = [
      "Shop/Pages/Index.cshtml",
      "Shop/Program.cs",
      "Shop/Routes.razor",
      "Shop.Legacy/Module.vb",
      "Shop.Rules/Rules.fs",
    ].sort();
    assert.deepEqual(
      await collected([
        ...source,
        "Shop/Shop.csproj",
        "Shop/bin/Debug/net10.0/Copied.cs",
        "Shop/obj/Debug/Shop.AssemblyInfo.cs",
        "Shop.Rules/Shop.Rules.fsproj",
        "Shop.Rules/obj/Generated.fs",
      ]),
      source,
    );
  });

  it("keeps `bin` and `deps` where they hold the project's own source", async () => {
    const source = ["bin/main.dart", "deps/resolve.py", "tools/bin/seed.rb"];
    assert.deepEqual(await collected([...source, "pubspec.yaml"]), source);
  });
});
