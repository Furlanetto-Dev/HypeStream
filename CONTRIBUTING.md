# Contributing to @furlanetto/hypestream

Thanks for contributing to HypeStream! The project is intentionally small, zero-dependency, and Bun-first.

## Local Setup

```bash
git clone https://github.com/Furlanetto-Dev/HypeStream.git
cd HypeStream
bun install
```

## Useful Commands

| Command | What it does |
| --- | --- |
| `bun run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `bun run build` | Bundles all 4 ESM entrypoints and rewrites `@/*` aliases in `dist/**/*.d.ts` |
| `bun test` | Runs all unit, WASM, relay, adapter, and built-export tests |
| `bun run example` | Starts the 2-tab demo at `http://localhost:3001` |
| `npm pack --dry-run` | Verifies the exact files shipped to npm |

## Code Conventions

- **Runtime dependencies:** Keep `dependencies` empty. Server adapters (like Node `ws`) use structural TypeScript interfaces so consumers bring their own runtime.
- **Imports:** Always use `@/*` path aliases in `src/` and `test/` (never relative `./` or `../` imports). `scripts/build.ts` rewrites aliases in emitted `.d.ts` files automatically.
- **Protocol compatibility:** Any change to the 15-byte binary header or packet opcodes in `src/protocol.ts` should include round-trip unit tests in `test/protocol.test.ts`.
- **Commits:** Conventional Commit prefixes (`feat:`, `fix:`, `perf:`, `docs:`, `build:`, `chore:`) keep the changelog clean.
