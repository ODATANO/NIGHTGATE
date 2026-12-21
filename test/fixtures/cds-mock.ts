import { vi, type Mock } from 'vitest';

/** Pieces of a mocked '@sap/cds'. A `vi.mock` factory loads them with `await import()`, since it runs before the imports. */

export type MockedLogger = Record<'info' | 'warn' | 'error' | 'debug' | 'trace', Mock>;

/** cds.log with one logger of mocks per channel, the same one on every call. */
export function mockedCdsLog(): (name: string) => MockedLogger {
    const channels: Record<string, MockedLogger> = {};
    return name => (channels[name] ??= { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() });
}

/** A service base class that keeps every handler registered with `on` in `registered`, under its event. */
export function mockedApplicationService(registered: Record<string, Function>) {
    return class {
        before(): void { /* the input hooks have their own tests on booted services */ }
        after(): void { /* the result hooks have their own tests on booted services */ }
        on(event: string, handler: Function): void { registered[event] = handler; }
        async init(): Promise<void> { /* the services under test register their handlers in their own init */ }
    };
}

/** A query as the tagged cds.ql builds it. The fake database of a test answers by `kind`. */
export interface TaggedQuery {
    kind: 'select' | 'selectOne' | 'insert' | 'update' | 'delete';
    entity: unknown;
    columns?: string[];
    where?: Record<string, unknown>;
    also?: unknown[];
    orderBy?: string;
    limitValue?: number;
    entry?: Record<string, unknown>;
    set?: Record<string, unknown>;
}

/** cds.ql whose statements are plain tagged objects, so a test can read what a query asks for. */
export function taggedQl() {
    const chain = (query: TaggedQuery) => {
        const self = query as TaggedQuery & Record<string, unknown>;
        self.columns = undefined;
        Object.assign(self, {
            columns: vi.fn((...cols: string[]) => { self.columns = cols.flat(); return self; }),
            where: vi.fn((where: Record<string, unknown>) => { self.where = where; return self; }),
            and: vi.fn((condition: unknown) => { (self.also ??= []).push(condition); return self; }),
            orderBy: vi.fn((orderBy: string) => { self.orderBy = orderBy; return self; }),
            limit: vi.fn((value: number) => { self.limitValue = value; return self; })
        });
        return self;
    };
    return {
        SELECT: {
            from: vi.fn((entity: unknown) => chain({ kind: 'select', entity, where: {} })),
            one: { from: vi.fn((entity: unknown) => chain({ kind: 'selectOne', entity, where: {} })) }
        },
        INSERT: {
            into: vi.fn((entity: unknown) => ({ entries: vi.fn((entry: Record<string, unknown>): TaggedQuery => ({ kind: 'insert', entity, entry })) }))
        },
        UPDATE: {
            entity: vi.fn((entity: unknown) => ({
                set: vi.fn((set: Record<string, unknown>) => ({
                    where: vi.fn((where: Record<string, unknown>): TaggedQuery => ({ kind: 'update', entity, set, where }))
                }))
            }))
        },
        DELETE: {
            from: vi.fn((entity: unknown) => ({ where: vi.fn((where: Record<string, unknown>): TaggedQuery => ({ kind: 'delete', entity, where })) }))
        }
    };
}
