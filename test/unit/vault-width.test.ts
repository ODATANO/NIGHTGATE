// The slotWidth attribute of a registration. The width-parameterized builders are the kit's and tested with the circuits.
import { describe, test, expect, afterEach } from 'vitest';
import {
    registerContract,
    unregisterContract,
    getContractRegistration,
    slotWidthOf
} from '../../srv/submission/contract-registry';

const WIDE = 'width-test-vault-32';

afterEach(() => { unregisterContract(WIDE); });

describe('contract-registry slotWidth', () => {
    const base = { artifactPath: 'x/contract/index.js', privateStateId: 'ps', zkConfigPath: 'x' };

    test('defaults to 16 when absent (existing registrations unchanged)', () => {
        registerContract(WIDE, base);
        expect(slotWidthOf(getContractRegistration(WIDE))).toBe(16);
        expect(slotWidthOf(undefined)).toBe(16);
    });

    test('stores a frozen copy with an explicit width', () => {
        const given = { ...base, slotWidth: 32 };
        registerContract(WIDE, given);
        given.slotWidth = 16;
        expect(Object.isFrozen(getContractRegistration(WIDE))).toBe(true);
        expect(getContractRegistration(WIDE)?.slotWidth).toBe(32);
        expect(slotWidthOf(getContractRegistration(WIDE))).toBe(32);
    });

    // 64 is NOT supported: the mask path is 32-bit JS bitwise
    // ((1 << 64) wraps to an allowed range of 0..0) and a full unsigned
    // 64-bit mask survives neither Number nor a signed Integer64 column.
    test.each([0, 3, 8, 15, 17, 64, 128, -16])('rejects invalid width %d', (w) => {
        expect(() => registerContract(WIDE, { ...base, slotWidth: w })).toThrow(/slotWidth must be 16 or 32/);
    });
});
