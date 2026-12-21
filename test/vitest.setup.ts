/** Runs before every test file. Booted services skip initialize(), so no crawler or wallet worker starts. */
import '../scripts/lib/no-env-file.mjs';

process.env.SKIP_AUTO_INIT = 'true';
// The suites run on a test network. The default network is mainnet, where submission is gated off.
process.env.NIGHTGATE_NETWORK ??= 'preprod';

import { afterEach, beforeAll, vi } from 'vitest';
import cds from '@sap/cds';

// Requests without credentials pass @requires. A suite that mocks '@sap/cds' has no User and skips this.
if (cds.User && (cds.User as any).Privileged) {
    cds.User.default = (cds.User as any).Privileged as unknown as typeof cds.User.default;
}

// The generated entity classes resolve against cds.entities, so suites that do not boot a server still need the model.
beforeAll(async () => {
    if (typeof cds.load === 'function' && !cds.model) cds.model = cds.compile.for.nodejs(await cds.load(['db', 'srv']));
});

// A value set with vi.stubEnv holds for one test only.
afterEach(() => {
    vi.unstubAllEnvs();
});
