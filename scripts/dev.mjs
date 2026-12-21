// Runs `cds watch` with a 12 GB Node heap, since first shielded chain scans run out of the 4 GB default.
import { runWithHeap } from './lib/run-with-heap.mjs';

runWithHeap('dev.mjs', 'cds', ['watch']);
