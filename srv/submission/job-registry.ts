// Registry of background job kinds, their processors and their finalizers.
// A finalizer does the database writes that must follow a confirmed transaction.
import type { BackgroundJob } from '#cds-models/midnight';
import { JOB_KIND_TRAITS, LIGHT_KIND, type JobKindTraits } from './job-kinds';
import { decrypt as decryptAtRest, getEncryptionKey } from '../utils/crypto';
import { jobCommandBinding } from '../utils/envelope-bindings';
import { ReconciliationEvidence } from './job-store';
import type { DbRunner } from '../utils/db-types';

const kindTraits = new Map<string, JobKindTraits>();

function isTraits(value: unknown): value is JobKindTraits {
    return typeof value === 'object' && value !== null
        && 'heavy' in value && typeof value.heavy === 'boolean'
        && 'workflowParent' in value && typeof value.workflowParent === 'boolean'
        && 'identifierKeyed' in value && typeof value.identifierKeyed === 'boolean';
}

export function declareJobKind(kind: string, traits: JobKindTraits): void {
    if (!kind || !isTraits(traits)) throw new Error(`declareJobKind(${kind}): heavy, workflowParent and identifierKeyed must be booleans`);
    kindTraits.set(kind, { ...traits });
}

/** An unknown kind, for example a row of a removed kind, counts as light. */
export function jobKindTraits(kind: string): JobKindTraits {
    return kindTraits.get(kind) ?? LIGHT_KIND;
}

export function kindsWithTrait(trait: 'heavy' | 'workflowParent' | 'identifierKeyed' | 'serial' | 'sessionBound'): string[] {
    return [...kindTraits.entries()].filter(([, t]) => t[trait] === true).map(([k]) => k);
}

export function __workflowParentKindsForTests(): ReadonlySet<string> { return new Set(kindsWithTrait('workflowParent')); }

export type BackgroundJobProcessor = (command: unknown, row: BackgroundJob) => Promise<unknown>;

/** Runs inside the transaction that confirms the job; `afterCommit` work runs only once that commits. */
export type BackgroundJobReconciliationFinalizer = (
    command: unknown,
    row: BackgroundJob,
    evidence: ReconciliationEvidence,
    tx: DbRunner,
    afterCommit: (work: () => Promise<void>) => void
) => Promise<Record<string, unknown>>;

export const processors = new Map<string, BackgroundJobProcessor>();

const reconciliationFinalizers = new Map<string, BackgroundJobReconciliationFinalizer>();

export const processorKey = (kind: string, version: number): string => `${kind}\0${version}`;

export function registerBackgroundJobProcessor(kind: string, version: number, traits: JobKindTraits, processor: BackgroundJobProcessor): void {
    if (!kind || !Number.isInteger(version) || version < 1 || typeof processor !== 'function') {
        throw new Error('registerBackgroundJobProcessor: kind, positive version, traits and processor are required');
    }
    declareJobKind(kind, traits);
    processors.set(processorKey(kind, version), processor);
}

/** Every kind and command version with a processor. */
export function registeredProcessors(): Array<{ kind: string; version: number }> {
    return [...processors.keys()].map(key => {
        const [kind, version] = key.split('\0');
        return { kind, version: Number(version) };
    });
}

/** Declared kinds without a processor. The job runner refuses to start if there are any. */
export function kindsWithoutProcessor(): string[] {
    const registered = new Set(registeredProcessors().map(p => p.kind));
    return Object.keys(JOB_KIND_TRAITS).filter(kind => !registered.has(kind));
}

/** Register the finalizer of one command. It must be safe to run more than once. */
export function registerBackgroundJobReconciliationFinalizer(
    kind: string,
    version: number,
    finalizer: BackgroundJobReconciliationFinalizer
): void {
    if (!kind || !Number.isInteger(version) || version < 1 || typeof finalizer !== 'function') {
        throw new Error('registerBackgroundJobReconciliationFinalizer: kind, positive version and finalizer are required');
    }
    reconciliationFinalizers.set(processorKey(kind, version), finalizer);
}

export function __resetRegistryForTests(): void {
    processors.clear();
    reconciliationFinalizers.clear();
}

/** The stored command of a job, decrypted. Throws for a row read without its command. */
function storedCommand(row: BackgroundJob): unknown {
    if (!row.command) throw new Error(`Background job ${row.ID} was read without its stored command`);
    const serialized = row.commandEncoding === 'aes-gcm-v1'
        ? decryptAtRest(row.command, getEncryptionKey(), jobCommandBinding(String(row.ID)))
        : row.command;
    return JSON.parse(serialized);
}

export async function executePersistedCommand(row: BackgroundJob): Promise<unknown> {
    const processor = processors.get(processorKey(row.kind, row.commandVersion));
    if (!processor) throw new Error(`No background-job processor registered for '${row.kind}' v${row.commandVersion}`);
    return processor(storedCommand(row), row);
}

/** Runs when a job is confirmed from the chain without its executor finishing, so it gets the writes and the result of a normal run. */
export async function runReconciliationFinalizer(
    job: BackgroundJob, evidence: ReconciliationEvidence, tx: DbRunner, afterCommit: (work: () => Promise<void>) => void
): Promise<Record<string, unknown>> {
    const finalizer = reconciliationFinalizers.get(processorKey(job.kind, job.commandVersion));
    // Settling without it would skip the job's table writes, so the job stays parked.
    if (!finalizer) throw new Error(`no reconciliation finalizer is registered for ${job.kind} v${job.commandVersion}`);
    return finalizer(storedCommand(job), job, evidence, tx, afterCommit);
}
