/** 32-byte hex parameters are typed `Hex64`, so CAP refuses a malformed value before any handler runs. */
import { describe, it, expect, beforeAll } from 'vitest';
import cds from '@sap/cds';
import { modelDefinitions, type ModelOperation } from '../../srv/utils/model-parts';

const HEX64_PARAMS: Record<string, string[]> = {
    'NightgateService.proveFieldPredicate': ['payloadHash', 'attesterId', 'fieldKey', 'fieldSalt', 'contentRoot', 'schemaId'],
    'NightgateService.proveClaims': ['payloadHash', 'attesterId', 'contentRoot', 'schemaId'],
    'NightgateService.proveFieldEquality': ['payloadHash', 'attesterId', 'fieldKey', 'expectedDigest', 'fieldSalt', 'contentRoot', 'schemaId'],
    'NightgateService.proveFieldMembership': ['payloadHash', 'attesterId', 'fieldKey', 'valueDigest', 'setRoot', 'fieldSalt', 'contentRoot', 'schemaId'],
    'NightgateService.proveDocumentIntegrity': ['payloadHashA', 'payloadHashB', 'attesterIdA', 'attesterIdB', 'contentRootA', 'contentRootB', 'schemaId'],
    'NightgateService.proveDocumentDiff': ['payloadHashA', 'payloadHashB', 'attesterIdA', 'attesterIdB', 'contentRootA', 'contentRootB', 'schemaId'],
    'NightgateService.verifyAttestation': ['attesterId', 'payloadHash', 'documentId', 'contentRoot', 'schemaId'],
    'NightgateService.verifyPredicate': ['attesterId', 'payloadHash', 'fieldKey', 'expectedDigest', 'setRoot', 'payloadHashB', 'attesterIdB'],
    'NightgateService.verifyDisclosure': ['attesterId', 'payloadHash', 'grantee'],
    'NightgateService.anchorDocument': ['payloadHash'],
    'NightgateService.verifyDocument': ['payloadHash'],
    'NightgateService.grantDisclosure': ['payloadHash', 'grantee'],
    'NightgateService.revokeDisclosure': ['payloadHash', 'grantee'],
    'NightgateService.registerDocument': ['documentId', 'ownerId'],
    'NightgateService.retractAttestation': ['payloadHash'],
    'NightgateService.purgeExpired': ['key'],
    'NightgateService.deployContract': ['recoveryId'],
    'NightgateService.grantDisclosureToHolders': ['payloadHash', 'tokenType'],
    'NightgateService.claimDisclosure': ['payloadHash', 'tokenType', 'claimSecret'],
    'NightgateService.sendToken': ['tokenType'],
    'NightgateService.prepareDocumentProof': ['saltSeed'],
    'NightgateService.prepareMembershipSet': ['valueDigest'],
    'NightgateService.attestAgentOutput': ['inputHash', 'outputHash', 'policyHash'],
    'NightgateVerifyService.verifyAttestation': ['attesterId', 'payloadHash', 'documentId', 'contentRoot', 'schemaId'],
    'NightgateVerifyService.verifyPredicate': ['attesterId', 'payloadHash', 'fieldKey', 'expectedDigest', 'setRoot', 'payloadHashB', 'attesterIdB'],
    'NightgateVerifyService.verifyDisclosure': ['attesterId', 'payloadHash', 'grantee']
};

/** `cds.validate` exists at runtime but is missing from the CAP type declarations. */
const validate = (cds as unknown as { validate(data: object, target: unknown, opts: object): Array<{ code: string; target: string }> | undefined }).validate;

const cases = Object.entries(HEX64_PARAMS).flatMap(([op, params]) => params.map(p => [op, p] as const));

describe('Hex64 parameters', () => {
    let model: ReturnType<typeof cds.linked>;
    beforeAll(async () => {
        model = cds.linked(cds.compile.for.nodejs(await cds.load('srv')) as unknown as Parameters<typeof cds.linked>[0]);
    });

    function operation(name: string): ModelOperation {
        const [service, op] = name.split('.');
        const definitions = modelDefinitions(model);
        const found = definitions[name] ?? definitions[service]?.actions?.[op];
        if (!found) throw new Error(`no operation ${name}`);
        return found;
    }

    function formatErrors(op: ModelOperation, param: string, value: string): unknown[] {
        return (validate({ [param]: value }, op, { mandatories: false }) ?? []).filter(e => e.code === 'ASSERT_FORMAT' && e.target === param);
    }

    it.each(cases)('%s(%s) rejects a malformed value and accepts 64 hex', (name, param) => {
        const op = operation(name);
        expect(op.params?.[param], `${name} has no parameter ${param}`).toBeDefined();
        expect(formatErrors(op, param, 'zz')).toHaveLength(1);
        expect(formatErrors(op, param, 'aB'.repeat(32))).toHaveLength(0);
    });
});
