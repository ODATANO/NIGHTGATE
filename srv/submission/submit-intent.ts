// Data stored in an attempt row's `submitIntentData` just before a transaction is sent.

export interface SubmitIntentSegment { segment: number; calls: string[] }

/** Facts recorded before sending. A job result is rebuilt from them if the send outcome got lost. */
export interface SubmitIntentCoordinates {
    channel?: 'bound';
    feeSponsor?: string;
    sponsorAccountId?: string | null;
    circuits?: string[];
    contractAddress?: string | null;
    note?: string;
    ttl?: string;
    segments?: SubmitIntentSegment[];
    deployed?: string[];
    minted?: string[];
    nullifiers?: string[];
    deployReservation?: { grantId: string; count: number };
    /** Contracts a maintenance update in this transaction changes. */
    maintained?: string[];
    maintenanceReservation?: { grantId: string; count: number };
    /** Unshielded tokens the calls moved into a contract. */
    unshielded?: UnshieldedMove[];
    /** The terms of a sponsored transfer. */
    transfer?: DeclaredTransfer;
    swap?: SwapTerms;
}

/** Unshielded tokens a sponsored call moves into a contract. Amounts in atoms. */
export interface UnshieldedMove { type: string; amount: string; to: string }
/** A shielded transfer hides its terms, so they are the caller's statement. An unshielded one shows them and names the recipient in `to`. */
export interface DeclaredTransfer { tokenType: string; amount: string; to?: string }
export interface TokenAmount { tokenType: string; amount: string }
/** What a swap exchanges, from the maker's side. Amounts in atoms. */
export interface SwapTerms { gives: TokenAmount; wants: TokenAmount }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string';
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isSegment = (v: unknown): v is SubmitIntentSegment => isRecord(v) && Number.isInteger(v.segment) && isTextList(v.calls);
const isMove = (v: unknown): v is UnshieldedMove => isRecord(v) && isText(v.type) && isText(v.amount) && isText(v.to);
const isTransfer = (v: unknown): v is DeclaredTransfer =>
    isRecord(v) && isText(v.tokenType) && isText(v.amount) && (v.to === undefined || isText(v.to));
const isTokenAmount = (v: unknown): v is TokenAmount => isRecord(v) && isText(v.tokenType) && isText(v.amount);
const isSwap = (v: unknown): v is SwapTerms => isRecord(v) && isTokenAmount(v.gives) && isTokenAmount(v.wants);

function reservationIn(v: unknown): { grantId: string; count: number } | undefined {
    if (!isRecord(v) || !isText(v.grantId) || !v.grantId) return undefined;
    return typeof v.count === 'number' && Number.isInteger(v.count) && v.count > 0 ? { grantId: v.grantId, count: v.count } : undefined;
}

/** Parse a row's `submitIntentData`. Missing or malformed data reads as no coordinates, a field of the wrong shape as absent. */
export function parseSubmitIntent(data: string | null | undefined): SubmitIntentCoordinates {
    if (!data) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return {}; }
    if (!isRecord(parsed)) return {};
    const deployReservation = reservationIn(parsed.deployReservation);
    const maintenanceReservation = reservationIn(parsed.maintenanceReservation);
    return {
        ...(parsed.channel === 'bound' ? { channel: 'bound' as const } : {}),
        ...(isText(parsed.feeSponsor) ? { feeSponsor: parsed.feeSponsor } : {}),
        ...(isText(parsed.sponsorAccountId) || parsed.sponsorAccountId === null ? { sponsorAccountId: parsed.sponsorAccountId } : {}),
        ...(isTextList(parsed.circuits) ? { circuits: parsed.circuits } : {}),
        ...(isText(parsed.contractAddress) || parsed.contractAddress === null ? { contractAddress: parsed.contractAddress } : {}),
        ...(isText(parsed.note) ? { note: parsed.note } : {}),
        ...(isText(parsed.ttl) ? { ttl: parsed.ttl } : {}),
        ...(Array.isArray(parsed.segments) && parsed.segments.every(isSegment) ? { segments: parsed.segments } : {}),
        ...(isTextList(parsed.deployed) ? { deployed: parsed.deployed } : {}),
        ...(isTextList(parsed.minted) ? { minted: parsed.minted } : {}),
        ...(isTextList(parsed.nullifiers) ? { nullifiers: parsed.nullifiers } : {}),
        ...(deployReservation ? { deployReservation } : {}),
        ...(isTextList(parsed.maintained) ? { maintained: parsed.maintained } : {}),
        ...(maintenanceReservation ? { maintenanceReservation } : {}),
        ...(Array.isArray(parsed.unshielded) && parsed.unshielded.every(isMove) ? { unshielded: parsed.unshielded } : {}),
        ...(isTransfer(parsed.transfer) ? { transfer: parsed.transfer } : {}),
        ...(isSwap(parsed.swap) ? { swap: parsed.swap } : {})
    };
}
