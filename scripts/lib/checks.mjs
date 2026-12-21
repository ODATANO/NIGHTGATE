// The checks of an integration lane. One lane runs per process, so the count lives in the module.
import './no-env-file.mjs';

let failures = 0;

/** Prints OK or FAIL for one check, with `detail` when it is given. */
export function ok(name, passed, detail) {
    const suffix = detail === undefined || detail === null || detail === '' ? '' : ` (${detail})`;
    if (passed) {
        console.log(`OK   ${name}${suffix}`);
    } else {
        console.error(`FAIL ${name}${suffix}`);
        failures++;
    }
}

/** Ends the lane: exit 0 with `summary` when every check passed, else exit 1 with the count. */
export function finish(summary) {
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log(`\n${summary}`);
    process.exit(0);
}
