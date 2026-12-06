#!/usr/bin/env node
// Deploys the model to the database in the CDS configuration, the same call `cds deploy` makes.
// The image runs it instead of the cds CLI, which is a development tool and not installed there.
import cds from '@sap/cds';

const db = await cds.connect.to('db');
try {
    await cds.deploy('*').to(db);
} finally {
    await db.disconnect?.();
}
