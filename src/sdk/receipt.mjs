// Checks the receipts a NIGHTGATE instance signs for landed sponsored swaps and transfers.

import { createRequire } from 'node:module';

export const { verifyReceipt } = createRequire(import.meta.url)('../../srv/utils/receipt-signature.js');
