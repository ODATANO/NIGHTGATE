// A dust race: the node rejects with 1010/170 (old dust root), 171 (node behind the spend time) or 196 (note spent).
// No fee is paid. Rebuild the transaction, because resending the same bytes fails again.
import { classificationHaystack } from '../utils/format-error';
import { errorMessage } from '../utils/errors';
import { DUST_RACE_LEDGER_CODES, INVALID_TX_RE, LOW_PRIORITY_TEXT_RE, ledgerErrorCode, nodeAnswerText } from '../utils/node-rejects';

/**
 * A code like `'1010/170'` when the error or one of its causes is a dust race, else null. Matches the error text the same way `classifySubmissionError` does.
 */
export function dustRaceLedgerCode(err: unknown): string | null {
    const haystack = nodeAnswerText(`${errorMessage(err)} ${classificationHaystack(err)}`);
    // An error we already classified and that was thrown again further up.
    const own = /\b1010\/(170|171|196)\b/.exec(haystack);
    if (own) return `1010/${own[1]}`;
    if (LOW_PRIORITY_TEXT_RE.test(haystack) || !INVALID_TX_RE.test(haystack)) return null;
    const custom = ledgerErrorCode(haystack);
    return custom && DUST_RACE_LEDGER_CODES.has(custom) ? `1010/${custom}` : null;
}
