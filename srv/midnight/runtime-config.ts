// Reads NIGHTGATE_* settings for code that also ships in `@odatano/nightgate-tx`.
// The server reads its config. The package has none, so it reads the environment.
import { enumConfigValue, type EnumConfigKey, type EnumConfigValue } from '../utils/config-table';

type ConfigModule = typeof import('../utils/config');

let table: ConfigModule | null | undefined;

function serverConfig(): ConfigModule | null {
    if (table !== undefined) return table;
    try {
        table = require('../utils/config') as ConfigModule; // slim-optional: server-only, absent in the package
    } catch (e) {
        if ((e as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw e;
        table = null;
    }
    return table;
}

/** The server's value for the setting, or the environment value outside the server. A value the table does not list counts as unset. */
export function runtimeConfigEnum<K extends EnumConfigKey>(key: K): EnumConfigValue<K> | undefined {
    const t = serverConfig();
    if (t) return t.configEnum(key);
    const v = process.env[key];
    return v === undefined ? undefined : enumConfigValue(key, v);
}
