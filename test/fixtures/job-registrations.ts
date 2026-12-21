import type { BackgroundJobProcessor, BackgroundJobReconciliationFinalizer } from '../../srv/submission/job-registry';
import type { JobKindTraits } from '../../srv/submission/job-kinds';

// Each test file loads its own copy of this module, so each file sees only what its own imports registered.
const processors = new Map<string, BackgroundJobProcessor>();
const finalizers = new Map<string, BackgroundJobReconciliationFinalizer>();
const keyOf = (kind: string, version: number): string => `${kind}\0${version}`;

/** The registration functions of srv/submission/background-jobs for its mock. They keep what is registered instead of running it. */
export const jobRegistrations = {
    registerBackgroundJobProcessor(kind: string, version: number, _traits: JobKindTraits, processor: BackgroundJobProcessor): void {
        processors.set(keyOf(kind, version), processor);
    },
    registerBackgroundJobReconciliationFinalizer(kind: string, version: number, finalizer: BackgroundJobReconciliationFinalizer): void {
        finalizers.set(keyOf(kind, version), finalizer);
    }
};

/** The processor registered for a kind and command version. */
export function processorOf(kind: string, version = 1): BackgroundJobProcessor {
    const processor = processors.get(keyOf(kind, version));
    if (!processor) throw new Error(`no processor registered for ${kind} version ${version}`);
    return processor;
}

/** The reconciliation finalizer registered for a kind and command version. */
export function finalizerOf(kind: string, version = 1): BackgroundJobReconciliationFinalizer {
    const finalizer = finalizers.get(keyOf(kind, version));
    if (!finalizer) throw new Error(`no finalizer registered for ${kind} version ${version}`);
    return finalizer;
}

/** The command versions a kind has a processor for, in ascending order. */
export function processorVersionsOf(kind: string): number[] {
    return [...processors.keys()].filter(key => key.startsWith(`${kind}\0`)).map(key => Number(key.slice(kind.length + 1))).sort((a, b) => a - b);
}
