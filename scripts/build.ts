/**
 * Library build script for `@furlanetto/hypestream`.
 *
 * 1. Cleans `dist/`
 * 2. Bundles each of the 4 public ESM entrypoints (`index`, `client`, `server`, `protocol`)
 *    independently with Bun.build for deterministic, self-contained ESM output.
 * 3. Emits strict TypeScript declaration files (`.d.ts`) via `tsc -p tsconfig.build.json`.
 * 4. Rewrites internal `@/*` path aliases inside `dist/**\/*.d.ts` to standard ESM relative paths
 *    so external npm consumers get zero unresolved path-alias errors.
 */

import { readdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");

async function walkDts(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walkDts(full)));
    else if (entry.name.endsWith(".d.ts")) files.push(full);
  }
  return files;
}

async function rewriteDtsAliases(): Promise<number> {
  const dtsFiles = await walkDts(DIST);
  let rewritten = 0;
  for (const file of dtsFiles) {
    const text = await Bun.file(file).text();
    if (!text.includes("@/")) continue;
    const fromDir = dirname(file);
    const updated = text.replace(/(["'])@\/([^"']+)\1/g, (_match, quote: string, subpath: string) => {
      const target = join(DIST, subpath);
      let rel = relative(fromDir, target).replace(/\\/g, "/");
      if (!rel.startsWith(".")) rel = `./${rel}`;
      return `${quote}${rel}${quote}`;
    });
    if (updated !== text) {
      await Bun.write(file, updated);
      rewritten++;
    }
  }
  return rewritten;
}

async function build(): Promise<void> {
  await rm(DIST, { recursive: true, force: true });

  // 1. Bundle each subpath entrypoint independently as self-contained ESM
  // (avoids multi-entrypoint code-splitting edge cases across bundlers/runtimes).
  const entrypoints = [
    join(ROOT, "src/index.ts"),
    join(ROOT, "src/client.ts"),
    join(ROOT, "src/server.ts"),
    join(ROOT, "src/protocol.ts"),
  ];
  const outputs: string[] = [];

  for (const entrypoint of entrypoints) {
    const res = await Bun.build({
      entrypoints: [entrypoint],
      outdir: DIST,
      target: "browser",
      format: "esm",
      splitting: false,
      sourcemap: "external",
      minify: false,
    });

    if (!res.success) {
      for (const log of res.logs) console.error(log);
      process.exit(1);
    }

    for (const o of res.outputs) outputs.push(relative(ROOT, o.path));
  }

  // 2. Generate .d.ts declaration files
  const tsc = Bun.spawn(["bunx", "tsc", "-p", "tsconfig.build.json"], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await tsc.exited;
  if (code !== 0) process.exit(code);

  // 3. Rewrite `@/*` aliases inside emitted .d.ts files so npm consumers resolve types cleanly
  const rewritten = await rewriteDtsAliases();

  console.log(`Built ${outputs.length} JS/map artifacts and rewrote aliases in ${rewritten} .d.ts files.`);
}

await build();
