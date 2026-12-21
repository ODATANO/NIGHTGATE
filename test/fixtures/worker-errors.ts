import { WorkerSubmitError, type SubmitFailureCode, type SubmitFailureInfo } from '../../srv/midnight/wallet-worker-protocol';

/** A submit failure as the worker sends it to the main thread: its classification code and a message. */
export function codedSubmitError(code: SubmitFailureCode, extra: Omit<SubmitFailureInfo, 'code'> = {}, message = 'worker failure'): WorkerSubmitError {
    return new WorkerSubmitError({ name: 'Error', message, causes: [], code, ...extra });
}
