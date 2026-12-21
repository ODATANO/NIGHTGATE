/** The public verify service repeats three functions of the Nightgate service. Its callers must get the same contract. */

import cds from '@sap/cds';
import path from 'path';

const SHARED = {
    verifyAttestation: 'AttestationVerification',
    verifyPredicate: 'PredicateVerification',
    verifyDisclosure: 'DisclosureVerification'
};

describe('the verify functions of the two services', () => {
    let definitions: Record<string, unknown>;

    beforeAll(async () => {
        const csn = await cds.load(path.resolve(__dirname, '../../srv'));
        definitions = csn.definitions as unknown as Record<string, unknown>;
    });

    it.each(Object.entries(SHARED))('%s has the same parameters, documentation and answer type in both', (fn, answer) => {
        const main = definitions[`NightgateService.${fn}`];
        const open = definitions[`NightgateVerifyService.${fn}`];
        expect(main).toBeDefined();
        expect(open).toEqual(main);
        expect(main).toMatchObject({ returns: { type: answer } });
    });
});
