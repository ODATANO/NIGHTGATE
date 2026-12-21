// Bookkeeping for a token mint that landed on chain, whatever path sent it.
// The token types become known platform-wide. Under a grant they are also stored on the grant.
import type { DbRunner } from '../utils/db-types';
import { recordLearnedTokenTypes, type LearnedTokenTypeOrigin } from './learned-token-types';
import { recordMintedTokenTypes } from '../sessions/agent-grants';

export async function recordPlatformMint(db: DbRunner, types: string[], origin: LearnedTokenTypeOrigin): Promise<void> {
    if (!types.length) return;
    await recordLearnedTokenTypes(db, types, origin);
    if (origin.grantId) await recordMintedTokenTypes(db, origin.grantId, types);
}
