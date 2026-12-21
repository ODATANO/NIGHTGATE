// Runs `cds-serve` with a 12 GB Node heap for long wallet syncs.
// Unlike `cds watch` it does not restart when the SQLite file grows.
import { runWithHeap } from './lib/run-with-heap.mjs';

runWithHeap('serve.mjs', 'cds-serve');
