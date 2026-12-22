// Shared by the operator tools under scripts/.

/** The value that follows `name` on the command line, else `fallback`. */
export function arg(name, fallback) {
    const i = process.argv.indexOf(name);
    if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
    return fallback;
}

/** Takes the lease a running server holds on `db`, so no server writes meanwhile or starts. Throws while a server holds it.
 *  With `wait` it first waits out a lease a stopped server left. Resolves to the function that gives the lease back. */
export async function holdDatabase(db, tool, fromServer, { wait = false } = {}) {
    const lease = fromServer('srv/utils/instance-lease.js');
    const ttlMs = fromServer('srv/utils/config.js').configMs('NIGHTGATE_INSTANCE_LEASE_TTL_MS');
    const holder = lease.newLeaseHolder(tool);
    if (wait) {
        await lease.acquireInstanceLease(db, lease.BACKGROUND_LEASE_ROLE, holder, ttlMs, {
            onWait: (by, leftMs) => console.log(`[${tool}] waiting up to ${Math.ceil(leftMs / 1000)} s for the lease of ${by} to expire`)
        });
    } else {
        const attempt = await lease.tryAcquireInstanceLease(db, lease.BACKGROUND_LEASE_ROLE, holder, ttlMs);
        if (!attempt.acquired) {
            throw new Error(`a server holds this database (${attempt.holder}, last sign of life ${Math.round(attempt.heartbeatAgeMs / 1000)} s ago). Stop it first, then wait ${Math.round(ttlMs / 1000)} s.`);
        }
    }
    const stopHeartbeat = lease.startInstanceLeaseHeartbeat(db, lease.BACKGROUND_LEASE_ROLE, holder, Math.floor(ttlMs / 3),
        () => console.error(`[${tool}] ! another process took the database while this ran`), () => undefined);
    return async () => {
        stopHeartbeat();
        await lease.releaseInstanceLease(db, lease.BACKGROUND_LEASE_ROLE, holder).catch(() => undefined);
    };
}

/** Why a copy of a database would miss rows: a server still renews `lease`, its row in InstanceLeases. Null when none does. */
export function serverStillRunning(lease, ttlMs, now = Date.now()) {
    const ageMs = lease?.heartbeatAt ? now - Date.parse(lease.heartbeatAt) : NaN;
    if (!(ageMs < ttlMs)) return null;
    return `a server holds the source database (${lease.instanceId}, last sign of life ${Math.max(0, Math.round(ageMs / 1000))} s ago). Stop it first, then wait ${Math.round(ttlMs / 1000)} s.`;
}

/** Why a wallet state file of presync-wallets.mjs must not be loaded into a server with these values. Empty when it may. */
export function walletExportRefusals(exp, { sponsors, sdkVersion, network }) {
    const reasons = [];
    if (exp.version !== 1) reasons.push(`file version ${exp.version}`);
    if (!exp.sessionId) reasons.push('no sessionId in the file');
    else if (!sponsors.includes(exp.sessionId)) reasons.push(`sessionId ${exp.sessionId.slice(0, 8)} is not a platform sponsor here`);
    if (exp.sdkVersion !== sdkVersion) reasons.push(`SDK ${exp.sdkVersion} != server ${sdkVersion} (the server would refuse the restore)`);
    if (exp.networkId !== network) reasons.push(`network ${exp.networkId ?? 'not named'} != server ${network} (the server would refuse the restore)`);
    if (!exp.states || !exp.states.shielded || !exp.states.unshielded || !exp.states.dust) reasons.push('states incomplete');
    return reasons;
}
