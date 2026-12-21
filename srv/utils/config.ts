// Typed getters for the settings listed in `config-table.ts`.
// In the wallet worker thread the values come from a copy made by the main thread.
// This module does not import `@sap/cds`, because the worker loads it too.

import {
    CONFIG_TABLE, configSpec, resolveOne, resolveConfigTable, capConfigKey, capConfigValue, isEnvOnlyKey, enumConfigValue,
    type ConfigValue, type ConfigSpec, type EnumConfigKey, type EnumConfigValue
} from './config-table';

type WarnSink = (message: string) => void;

/** The CAP config a getter reads in place of the registered one. `null` reads the environment only. */
export type CapConfig = Record<string, unknown> | null;

// eslint-disable-next-line no-console -- cds-free module: the console is the sink until one is installed
let warnSink: WarnSink = (message) => console.warn(`[nightgate:config] ${message}`);
let overrideSource: (() => Record<string, unknown> | undefined | null) | undefined;
let pinned: Record<string, ConfigValue> | undefined;
const warned = new Set<string>();

let workerDataChecked = false;

/** In the worker thread, takes the main thread's copy of the settings from `workerData` on first use.
 *  `node:worker_threads` is required lazily because some tests mock it. */
function pinFromWorkerDataOnce(): void {
    if (workerDataChecked) return;
    workerDataChecked = true;
    try {
        const { workerData } = require('node:worker_threads') as { workerData?: { config?: Record<string, ConfigValue> } };
        if (workerData?.config && pinned === undefined) pinned = { ...workerData.config };
    } catch {
        // No worker_threads module available. The environment is used instead.
    }
}

/** Sets where warnings about invalid values go. `nightgate-config.ts` installs the cds logger. */
export function setConfigWarnSink(sink: WarnSink): void {
    warnSink = sink;
}

/** Sets the source of the `cds.requires.nightgate` config. It is read on every access. */
export function setConfigOverrideSource(source: (() => Record<string, unknown> | undefined | null) | undefined): void {
    overrideSource = source;
}

export function __resetConfigForTests(): void {
    pinned = undefined;
    workerDataChecked = true;
    overrideSource = undefined;
    warned.clear();
}

/** All current values, for handing to the worker thread. Secrets are left out and passed separately. */
export function resolvedConfigSnapshot(env: Record<string, string | undefined> = process.env): Record<string, ConfigValue> {
    const { values, warnings } = resolveConfigTable(env, overrideSource?.());
    for (const w of warnings) warnOnce(w);
    for (const spec of CONFIG_TABLE) if (spec.kind === 'secret') delete values[spec.key];
    return values;
}

function warnOnce(message: string): void {
    if (warned.has(message)) return;
    warned.add(message);
    warnSink(message);
}

function read(spec: ConfigSpec, cap?: CapConfig): ConfigValue {
    pinFromWorkerDataOnce();
    if (pinned) {
        // A key missing from the copy keeps its default.
        return Object.prototype.hasOwnProperty.call(pinned, spec.key) ? pinned[spec.key] : spec.default;
    }
    const { value, warning } = resolveOne(spec, process.env, cap === undefined ? overrideSource?.() : cap);
    if (warning) warnOnce(warning);
    return value;
}

/** True when the key is set in the environment or the CAP config. A default value does not count. */
export function configIsSet(key: string): boolean {
    const spec = configSpec(key);
    pinFromWorkerDataOnce();
    if (pinned) return Object.prototype.hasOwnProperty.call(pinned, key) && pinned[key] !== undefined && pinned[key] !== spec.default;
    const fromEnv = process.env[key];
    if (fromEnv !== undefined && fromEnv.trim() !== '') return true;
    const cap = overrideSource?.();
    if (!cap || isEnvOnlyKey(key)) return false;
    const v = capConfigValue(cap, capConfigKey(spec));
    return v !== undefined && v !== null && v !== '';
}

export function configInt(key: string, cap?: CapConfig): number | undefined {
    const spec = configSpec(key);
    if (spec.kind !== 'int' && spec.kind !== 'ms') throw new Error(`config: '${key}' is a ${spec.kind}, not a number`);
    const v = read(spec, cap);
    return typeof v === 'number' ? v : undefined;
}

/** Like `configInt`, for keys that have a default and so always have a value. */
export function configNumber(key: string, cap?: CapConfig): number {
    const v = configInt(key, cap);
    if (v === undefined) throw new Error(`config: '${key}' has no value and no default`);
    return v;
}

/** Like `configNumber`, and the key must be a duration in ms. */
export function configMs(key: string): number {
    if (configSpec(key).kind !== 'ms') throw new Error(`config: '${key}' is not a duration in ms`);
    return configNumber(key);
}

export function configBool(key: string, cap?: CapConfig): boolean | undefined {
    const spec = configSpec(key);
    if (spec.kind !== 'bool') throw new Error(`config: '${key}' is a ${spec.kind}, not a boolean`);
    const v = read(spec, cap);
    return typeof v === 'boolean' ? v : undefined;
}

export function configFlag(key: string): boolean {
    return configBool(key) === true;
}

export function configString(key: string, cap?: CapConfig): string | undefined {
    const spec = configSpec(key);
    if (spec.kind === 'list' || spec.kind === 'bool' || spec.kind === 'int' || spec.kind === 'ms') {
        throw new Error(`config: '${key}' is a ${spec.kind}, not a string`);
    }
    const v = read(spec, cap);
    return typeof v === 'string' && v !== '' ? v : undefined;
}

export function configEnum<K extends EnumConfigKey>(key: K, cap?: CapConfig): EnumConfigValue<K> | undefined {
    const v = configString(key, cap);
    return v === undefined ? undefined : enumConfigValue(key, v);
}

export function configList(key: string, cap?: CapConfig): string[] {
    const spec = configSpec(key);
    if (spec.kind !== 'list') throw new Error(`config: '${key}' is a ${spec.kind}, not a list`);
    const v = read(spec, cap);
    return Array.isArray(v) ? v : [];
}

/** Reads from a given env map. For `process.env` this is the same as `configNumber`. Other maps are read on their own. */
export function configNumberFrom(key: string, env: Record<string, string | undefined>): number {
    if (env === process.env) return configNumber(key);
    const spec = configSpec(key);
    const { value, warning } = resolveOne(spec, env, undefined);
    if (warning) warnOnce(warning);
    if (typeof value !== 'number') throw new Error(`config: '${key}' has no value and no default`);
    return value;
}

export function configStringFrom(key: string, env: Record<string, string | undefined>): string | undefined {
    if (env === process.env) return configString(key);
    const spec = configSpec(key);
    const { value, warning } = resolveOne(spec, env, undefined);
    if (warning) warnOnce(warning);
    return typeof value === 'string' && value !== '' ? value : undefined;
}
