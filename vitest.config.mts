import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: {
        // The build compiles in place, so stale `.js` twins sit next to every
        // `.ts` source. Prefer `.ts` for extensionless imports; otherwise the
        // suite would silently exercise the last build instead of the sources.
        extensions: ['.ts', '.mts', '.js', '.mjs', '.json'],
        alias: [
            // ESM-style relative imports with a `.js` extension (used by the
            // dynamic-import sites in srv/) → strip so the `.ts` source wins.
            { find: /^(\.{1,2}\/.*)\.js$/, replacement: '$1' },
            // The same for `.mjs`, so a `.mts` source wins over its compiled twin.
            { find: /^(\.{1,2}\/.*)\.mjs$/, replacement: '$1' },
            // cds-typer models; mirrors the tsconfig `#cds-models/*` path.
            {
                find: /^#cds-models\/(.*)$/,
                replacement: path.resolve(import.meta.dirname, '@cds-models') + '/$1/index.js'
            }
        ]
    },
    test: {
        globals: true,
        environment: 'node',
        include: ['test/**/*.test.ts'],
        setupFiles: ['test/vitest.setup.ts'],
        // CAP-bootstrap suites (cds.test()) need headroom.
        testTimeout: 60000,
        hookTimeout: 60000,
        // At most 6 forks, fewer on small machines. More forks land on slow cores and starve the timing tests.
        maxWorkers: Math.min(6, Math.max(os.availableParallelism() - 1, 1)),
        // Test files run in parallel fork processes, each with its own env, database and ports.
        // The forks are killed after the run, which also ends the ledger WASM threads.
        coverage: {
            provider: 'v8',
            reportsDirectory: 'coverage',
            // The sources and their compiled .js twins: cds.test() boots the services through Node's require,
            // so that execution shows only on the .js. The v8 provider maps it back through the sourcemaps.
            include: ['srv/**/*.ts', 'srv/**/*.js'],
            exclude: ['srv/**/*.d.ts', 'srv/**/index.{ts,js}', 'srv/types/**', 'srv/**/*.js.map']
        }
    }
});
