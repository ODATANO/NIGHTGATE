#!/usr/bin/env node
// Deploys the model to the database in the CDS configuration, the same call `cds deploy` makes.
// `npm run deploy` and the image run it. The cds CLI is a development tool and not installed.
import cds from '@sap/cds';

const db = await cds.connect.to('db');
try {
    await cds.deploy('*').to(db);
} finally {
    await db.disconnect?.();
}
