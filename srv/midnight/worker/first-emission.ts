import { Observable, firstValueFrom, throwError, timeout } from 'rxjs';

/** Anything with an rxjs-style `subscribe`, as the wallet SDK returns. */
export interface Subscribable<T> { subscribe(observer: { next(v: T): void; error(e: unknown): void; complete(): void }): { unsubscribe?(): void } | undefined }

/** The first value of an SDK observable. Rejects after `timeoutMs`; the subscription ends either way. */
export function firstEmission<T>(source: Subscribable<T>, timeoutMs: number, what: string): Promise<T> {
    // Wrapped, because the SDK may bring its own rxjs copy and `from()` only takes its own kind.
    const observable = new Observable<T>(subscriber => {
        const sub = source.subscribe({ next: v => subscriber.next(v), error: e => subscriber.error(e), complete: () => subscriber.complete() });
        return () => sub?.unsubscribe?.();
    });
    return firstValueFrom(observable.pipe(timeout({ first: timeoutMs, with: () => throwError(() => new Error(`no ${what} within ${timeoutMs} ms`)) })));
}
