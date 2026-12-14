import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DIST_DIR = join(import.meta.dir, "..", "dist");

async function allDtsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await allDtsFiles(full)));
    else if (e.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("Built dist/ package exports", () => {
  test("every subpath entrypoint imports cleanly from dist/ and exposes expected public API", async () => {
    const rootMod = await import(pathToFileURL(join(DIST_DIR, "index.js")).href);
    const clientMod = await import(pathToFileURL(join(DIST_DIR, "client.js")).href);
    const serverMod = await import(pathToFileURL(join(DIST_DIR, "server.js")).href);
    const protoMod = await import(pathToFileURL(join(DIST_DIR, "protocol.js")).href);

    expect(typeof rootMod.shareScreen).toBe("function");
    expect(typeof rootMod.shareCamera).toBe("function");
    expect(typeof rootMod.watchScreen).toBe("function");
    expect(typeof rootMod.HypeStreamRoomClient).toBe("function");
    expect(typeof rootMod.createBunRelayHandler).toBe("function");
    expect(typeof clientMod.HypeStreamPublisher).toBe("function");
    expect(typeof clientMod.HypeStreamReceiver).toBe("function");
    expect(typeof clientMod.HypeStreamRoomClient).toBe("function");
    expect(typeof clientMod.shareCamera).toBe("function");
    expect(typeof clientMod.WasmFrameAnalyzer).toBe("function");
    expect(typeof serverMod.ScreenRelay).toBe("function");
    expect(typeof serverMod.attachNodeWebSocketRelay).toBe("function");
    expect(typeof protoMod.encodePacket).toBe("function");
    expect(typeof protoMod.decodePacket).toBe("function");
  });

  test("emitted .d.ts files contain zero unresolved @/ path aliases", async () => {
    const files = await allDtsFiles(DIST_DIR);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const content = await Bun.file(file).text();
      expect(content).not.toContain('"@/');
      expect(content).not.toContain("'@/");
    }
  });
});
