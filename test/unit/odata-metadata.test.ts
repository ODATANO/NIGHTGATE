// $metadata of every service, rendered as CAP's endpoint does, against committed files.
// A compiler update can change it without a model change.
import { describe, test, expect } from 'vitest';

// The CAP types do not declare cds.localize, which renders $metadata as the endpoint does.
const cds = require('@sap/cds');

const SERVICES = [
    'NightgateService',
    'NightgateIndexerService',
    'NightgateAnalyticsService',
    'NightgateAdminService',
    'NightgateVerifyService'
];

describe('OData $metadata', () => {
    test.each(SERVICES)('%s', async (service) => {
        const model = cds.compile.for.nodejs(await cds.load('*'));
        const edmx = cds.localize(model, 'en', cds.compile.to.edmx(model, { service }));
        await expect(edmx).toMatchFileSnapshot(`../snapshots/metadata/${service}.xml`);
    });
});
