import cds from '@sap/cds';
import type { NightgateConfig } from '../../srv/utils/nightgate-config';

type CdsRequires = typeof cds.env.requires;

/** cds.env.requires as a test sets it. CAP types auth and db as always present, a test names only what the code reads. */
export interface TestRequires {
    auth?: Partial<CdsRequires['auth']>;
    db?: Partial<CdsRequires['db']>;
    multitenancy?: CdsRequires['multitenancy'];
    nightgate?: NightgateConfig;
}

/** Puts `requires` in place of cds.env.requires and returns it, so a test can change it in place. */
export function setRequires(requires: TestRequires): TestRequires {
    cds.env.requires = requires as CdsRequires;
    return requires;
}
