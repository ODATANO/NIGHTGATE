// CAP copies the project's .env into process.env. Tests and lanes import this file first, so they never read it.
// A test sets the variables it needs itself.
import { createRequire } from 'node:module';

const config = createRequire(import.meta.url)('@sap/cds/lib/env/cds-env.js');
if (typeof config._add_to_env !== 'function') throw new Error('@sap/cds loads .env in a new way, adapt scripts/lib/no-env-file.mjs');
config._add_to_env = () => {};

/** Node arguments that keep .env out of a child process as well. */
export const NO_ENV_FILE = ['--import', import.meta.url];
