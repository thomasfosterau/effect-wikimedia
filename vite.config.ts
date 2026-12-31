import { recommended } from "@effect/tsgo/oxlint-presets";
import effect from "@enfect/oxlint";
import * as Record from "effect/Record";
import { defineConfig } from "vite-plus";
import { pureCalls } from "./scripts/pure-calls.ts";

/** The Oxlint config shape the presets share, named without depending on `oxlint` directly. */
type OxlintConfig = typeof recommended;

/** `config` with every `warn` raised to `error`: this package has no warn tier. */
const atError = (config: OxlintConfig): OxlintConfig => ({
  ...config,
  rules: Record.map(config.rules ?? {}, (setting) =>
    setting === "warn"
      ? "error"
      : Array.isArray(setting) && setting[0] === "warn"
        ? ["error", ...setting.slice(1)]
        : setting,
  ),
});

export default defineConfig({
  // Format with fixes, lint without: a type-aware autofix at commit time would
  // make the commit differ from the verified tree. Lint ignores some paths
  // (tests/dist-consumer/), so an unmatched pattern is not an error.
  staged: {
    "*.{js,mjs,ts}": [
      "vp check --fix --no-lint",
      "vp check --no-fmt --no-error-on-unmatched-pattern",
    ],
    "*.{json,md}": "vp check --fix --no-lint",
  },
  run: {
    cache: true,
    tasks: {
      // The API reference the Pages workflow publishes. Examples are
      // rendered but not compiled (`tscExecutable: "true"` in docgen.json).
      "docgen:pages": { command: "docgen", cache: false },
      // The Effect-patched native `tsc` (`prepare`), which reports the Effect
      // diagnostics tsrs in `vp check` does not.
      check: "tsc -p tsconfig.json",
      build: "vp pack",
      // Writes coverage/coverage-final.json, which fallow reads for CRAP
      // scores. Vitest reads back its own `coverage/.tmp/`, so `coverage/`
      // is left out of the fingerprint or the task would never cache.
      "test:unit": {
        command: "vp test run --coverage --project unit",
        cache: { input: [{ auto: true }, "!coverage/**"] },
      },
      // The parser's linear-growth floors (tests/*.perf.ts), uninstrumented.
      "test:perf": "vp test run --project perf",
      // Type-checks tests/dist-consumer/ against the emitted declarations,
      // under both TS 7 (`tsc`) and TS 6 (`tsc6`).
      "check:dist": {
        command: [
          "tsc -p tests/dist-consumer/tsconfig.json",
          "tsc6 -p tests/dist-consumer/tsconfig.json",
        ],
        dependsOn: ["build"],
      },
      // What each public entry costs an app, against bundle-budgets.json:
      // fails when one outgrows its budget or stops tree-shaking. `-- --write`
      // resets the budgets to today's sizes plus 10%.
      "bundle:budgets": {
        command: "node scripts/bundle-budgets.ts",
        dependsOn: ["build"],
        cache: false,
      },
      // TypeDoc fails on an undocumented export or an unresolved `{@link}`.
      docgen: "typedoc",
      // `--no-cache` leaves invalidation to the Vite+ task cache.
      fallow: {
        command: [
          "fallow dead-code --no-cache",
          "fallow architecture --no-cache",
          "fallow duplication --no-cache --fail-on-findings",
        ],
      },
      // `--complexity` skips git-churn hotspots, which the task cache can't
      // fingerprint.
      "fallow:health": {
        command: "fallow health --no-cache --complexity",
        dependsOn: ["test:unit"],
      },
      // Run by the pre-commit hook; reads the coverage map.
      "fallow:audit": {
        command: "vp exec fallow audit --base origin/trunk --quiet",
        dependsOn: ["test:unit"],
        cache: false,
      },
      // alchemy.run.ts, the repository's GitHub settings. Owner-run: it needs
      // an admin GitHub token and the state store's Cloudflare credentials.
      "github:plan": { command: "alchemy plan alchemy.run.ts --stage github", cache: false },
      "github:deploy": { command: "alchemy deploy alchemy.run.ts --stage github", cache: false },
      "changeset:version": {
        command: ["changeset version", "vp fmt"],
        cache: false,
      },
      // The release job's publish script (.github/workflows/release.yml),
      // after the build and `check:dist`: pnpm publishes the version unless
      // npm already has it (`-r` checks the registry; a plain publish would
      // re-send it), under OIDC trusted publishing; then `changeset git-tag`
      // tags it and reports the tag to `changesets/action` through
      // `CHANGESETS_OUTPUT`, which pushes it and creates the GitHub release.
      // Uncached, so it sees the full environment; a failed publish stops
      // before tagging.
      release: {
        command: [
          "vp pm publish -r --access public --no-git-checks -- --ignore-scripts",
          "changeset git-tag",
        ],
        dependsOn: ["check:dist"],
        cache: false,
      },
      "release:tag": {
        command: "changeset git-tag",
        cache: false,
      },
      // What `release` would publish, without publishing or tagging.
      "release:dry-run": {
        command: "vp pm publish -r --access public --dry-run --no-git-checks -- --ignore-scripts",
        dependsOn: ["check:dist"],
        cache: false,
      },
      // Everything CI runs, in order; `pnpm audit` needs the network.
      ci: {
        command: [
          "vp check",
          "vp run check",
          "vp run fallow",
          "vp run test:unit",
          "vp run test:perf",
          "vp run fallow:health",
          "vp run build",
          "vp run check:dist",
          "vp run bundle:budgets",
          "vp run docgen",
          "pnpm audit --audit-level high",
        ],
        cache: false,
      },
      // The `latest` CI leg: only what runs on Node, so the Node-independent
      // gates run once (create's docs/testing.md).
      "ci:node": {
        command: "vp run test:unit && vp run test:perf && vp run build && vp run check:dist",
        cache: false,
      },
    },
  },

  pack: {
    entry: ["src/index.ts"],
    format: ["esm"],
    // Only the `Dumps` byte sources touch Node; the rest runs in a browser or Worker.
    platform: "neutral",
    // One output file per module keeps each surface tree-shakeable
    // (tests/tree-shaking.test.ts).
    unbundle: true,
    plugins: [pureCalls()],
    dts: true,
    sourcemap: true,
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
      neverBundle: [/^node:/],
    },
  },

  lint: {
    // tests/dist-consumer/ needs the built `dist/`; `check:dist` covers it.
    ignorePatterns: ["**/dist/**", "api-docs/**", "coverage/**", "tests/dist-consumer/**"],
    extends: [atError(recommended), atError(effect.configs.recommended)],
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "vitest", "jsdoc"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
    },
    rules: {
      // With noUncheckedIndexedAccess on, a `!` would silence what it checks.
      "typescript/no-non-null-assertion": "error",
      "effect/casting-awareness": "error",
      "effect/prefer-option-over-null": "error",
      "effect/no-unknown-parameters": "error",
      // Effect 4 marks much of `effect/http` and `@effect/vitest` unstable, so
      // this reports the pinned API rather than a defect. It stays a
      // suggestion in tsconfig.json's language-service options.
      "effecttsgo/unstable-api-usage": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
      "effect/no-conditional-empty-object-spread": "error",
      "effecttsgo/strict-effect-provide": "error",
      "effecttsgo/prefer-typed-schema-decoder": "error",
      "effecttsgo/schema-number": "error",
      "effecttsgo/schema-class-missing-brand": "error",
      "effect/effect-run-in-body": "error",
      "no-underscore-dangle": "error",
      "typescript/no-unsafe-type-assertion": "error",
      "typescript/no-unnecessary-type-parameters": "error",
      "vitest/valid-expect": ["error", { maxArgs: 2 }],
      "vitest/expect-expect": [
        "error",
        { assertFunctionNames: ["expect", "expect*", "assert", "assert*"] },
      ],
      "vitest/no-standalone-expect": [
        "error",
        {
          additionalTestBlockFunctions: [
            "it",
            "it.each",
            "it.effect",
            "it.effect.each",
            "it.effect.skipIf",
            "it.effect.prop",
            "it.prop",
            "it.live",
            "it.live.each",
            "it.live.skipIf",
          ],
        },
      ],
    },
    overrides: [
      {
        files: [
          "scripts/bundle-budgets.ts",
          "scripts/pure-calls.ts",
          "scripts/verify-release-artifact.ts",
        ],
        rules: {
          "effect/avoid-direct-json": "off",
          "effect/avoid-native-fetch": "off",
          "effect/avoid-native-object-helpers": "off",
          "effect/avoid-node-imports": "off",
          "effect/avoid-process-env": "off",
          "effect/avoid-sync-fs": "off",
          "effect/avoid-try-catch": "off",
          "effect/avoid-untagged-errors": "off",
          "effect/casting-awareness": "off",
          "effect/imperative-loops": "off",
          "effect/no-length-comparison": "off",
          "effect/no-runtime-typeof": "off",
          "effect/no-unsafe-dictionary-type": "off",
          "effect/prefer-array-match": "off",
          "oxc/no-accumulating-spread": "off",
          "effect/prefer-effect-is": "off",
          "effect/prefer-option-over-null": "off",
          "effect/use-command-executor-service": "off",
          "effect/use-console-service": "off",
          "effect/use-filesystem-service": "off",
          "effect/use-path-service": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // The one Node-only module: it adapts Node read streams and
      // decompressors into a `Stream<Uint8Array>`.
      {
        files: ["src/dumps/sources.ts"],
        rules: {
          "effect/avoid-node-imports": "off",
          "effect/use-filesystem-service": "off",
          // A classic stream's `write()` can throw inside a Node write
          // callback, outside any Effect.
          "effect/avoid-try-catch": "off",
          // Node's `isReadable` / `isWritable` take a `Duplex`, so a
          // structural `NodeDuplexLike` must be viewed as one to be checked.
          "effect/casting-awareness": "off",
          "typescript/no-unsafe-class-instance-assignment": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // The parser's cursor drivers: early-exit scans over a mutable index,
      // which `Array` can't express without allocating per character.
      {
        files: ["src/wikitext/cursor.ts"],
        rules: {
          "effect/imperative-loops": "off",
        },
      },
      // The tar reader walks each downloaded chunk with a mutable offset,
      // copying nothing it passes on; `Array` would allocate per block.
      {
        files: ["src/enterprise/archive.ts"],
        rules: {
          "effect/imperative-loops": "off",
          "effect/no-length-comparison": "off",
          "effect/prefer-array-match": "off",
          "oxc/no-accumulating-spread": "off",
        },
      },
      // These tests' subject is Node itself (real Node streams; forced GC).
      {
        files: ["tests/dumps/sources.test.ts"],
        rules: {
          "effect/avoid-node-imports": "off",
          "effect/use-filesystem-service": "off",
        },
      },
      {
        files: ["tests/dumps/entities.test.ts"],
        rules: {
          "effect/avoid-node-imports": "off",
        },
      },
      {
        files: ["tests/**"],
        rules: {
          // `@effect/vitest`'s `layer(...)` hands each block its own `it`.
          "no-shadow": ["error", { allow: ["it"] }],
        },
      },
    ],
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },

  fmt: {
    ignorePatterns: ["**/dist/**", "api-docs/**"],
  },

  test: {
    testTimeout: 30_000,
    projects: [
      { extends: true, test: { name: "unit", include: ["tests/**/*.test.ts"] } },
      // Timing tests, kept out of the coverage-instrumented unit run.
      { extends: true, test: { name: "perf", include: ["tests/**/*.perf.ts"] } },
    ],
    coverage: {
      provider: "istanbul",
      // `json` writes coverage-final.json for fallow.
      reporter: ["text-summary", "json-summary", "json"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: ["**/*.d.ts"],
      // Floors just under the suite's figures: a change that drops the only
      // test of a branch fails. The fuzz properties draw new inputs each run,
      // so branches get a point of headroom. Raise these; never lower them to
      // land untested code.
      thresholds: { statements: 97, branches: 91, functions: 96, lines: 98, perFile: false },
    },
  },
});
