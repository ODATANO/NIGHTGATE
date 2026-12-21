import cds from '@sap/cds';
import { getEncryptionKey } from './utils/crypto';
import { exportContractSigningKeyForSession, SigningKeyExportError } from './submission/signing-key-export';
import { runWithoutAmbientTx } from './submission/background-jobs';
import { WalletSessions, BackgroundJobs, type WalletSession } from '#cds-models/midnight';
import { listContracts, registerContractAtRuntime, unregisterContractAtRuntime, ContractRegistrationError } from './submission/contract-registrations';
import { walletCpuProfile } from './midnight/wallet-worker-client';
import { PROFILE_ROOT, profileCurrentThread, resolveProfileDir } from './midnight/cpu-profile';
import { recordedNetworkId } from './submission/actions/common';
import { reconcileNightBalances } from './crawler/night-balance-reconcile';
import { redecodeFromHeight } from './crawler/redecode';
import { describeSponsorPolicy } from './sessions/agent-grants';
import { closedSession, evictSessionFacade, forgetClosedSessions } from './sessions/wallet-session-lifecycle';
import { NightgateError, SessionNotFoundError, errorMessage } from './utils/errors';
import { affectedRows, countIn, type Row } from './utils/db-types';
import { normalizeHttpError } from './utils/http-errors';
import { attachHexInput } from './utils/hex-input';
import { attachExactNumberAnswers } from './utils/numbers';
import { attachReadLimits } from './utils/runtime-gate';
import {
    exportContractSigningKey, getJobStats, getSponsorPolicy, invalidateAllSessions, invalidateSession, profileWorker, registerContract, unregisterContract,
    listContracts as listContractsAction, reconcileNightBalances as reconcileNightBalancesAction, redecodeFromHeight as redecodeFromHeightAction
} from '#cds-models/NightgateAdminService';

const { SELECT, UPDATE } = cds.ql;

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

export default class NightgateAdminService extends cds.ApplicationService {
    private db!: cds.DatabaseService;

    async init(): Promise<void> {
        this.on('error', normalizeHttpError);
        attachReadLimits(this);
        attachHexInput(this);
        attachExactNumberAnswers(this);
        this.db = await cds.connect.to('db');

        this.on(reconcileNightBalancesAction, async (req) => {
            const { address, after, limit } = req.data;
            return reconcileNightBalances(this.db, { address, after, limit });
        });

        this.on(redecodeFromHeightAction, async (req) => redecodeFromHeight(this.db, req.data.height));

        this.on(getSponsorPolicy, async (req) => {
            const { grantId } = req.data;
            const described = await describeSponsorPolicy(this.db, grantId ?? null);
            if (!described) return req.reject(404, 'Grant not found');
            return described;
        });

        this.on(getJobStats, async (req) => {
            const { windowHours } = req.data;
            const hours = Math.min(Math.max(Number(windowHours) || 24, 1), 720);
            const since = new Date(Date.now() - hours * 3600_000).toISOString();

            const [statusRows, errorRows, oldestPending] = await Promise.all([
                this.db.run(
                    SELECT.from(BackgroundJobs)
                        .columns('status', 'count(*) as count')
                        .where({ createdAt: { '>=': since } })
                        .groupBy('status')
                ),
                this.db.run(
                    SELECT.from(BackgroundJobs)
                        .columns('errorCode', 'count(*) as count')
                        .where({ createdAt: { '>=': since }, and: { errorCode: { '!=': null } } })
                        .groupBy('errorCode')
                ),
                this.db.run(
                    SELECT.one.from(BackgroundJobs)
                        .columns('createdAt')
                        // Not limited to the window: a job stuck for days is the one this number exists for.
                        .where({ status: 'pending', createdAt: { '!=': null } })
                        .orderBy('createdAt')
                )
            ]);

            const byStatus = (statusRows ?? [])
                .flatMap(row => (row.status ? [{ status: row.status, count: countIn(row) }] : []))
                .sort((a, b) => b.count - a.count);

            const topErrors = (errorRows ?? [])
                .flatMap(row => (row.errorCode ? [{ errorCode: row.errorCode, count: countIn(row) }] : []))
                .sort((a, b) => b.count - a.count)
                .slice(0, 10);

            const oldest = oldestPending?.createdAt;
            const oldestMs = oldest ? new Date(oldest).getTime() : NaN;

            return {
                windowHours: hours,
                since,
                total: byStatus.reduce((sum, row) => sum + row.count, 0),
                byStatus,
                topErrors,
                oldestQueuedSeconds: Number.isFinite(oldestMs)
                    ? Math.max(0, Math.round((Date.now() - oldestMs) / 1000))
                    : 0
            };
        });

        this.on(listContractsAction, async () => listContracts());

        this.on(profileWorker, async (req) => {
            const data = req.data;
            const seconds = Number(data.seconds ?? 20);
            if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120) {
                return req.reject(400, 'seconds must be between 1 and 120');
            }
            const thread = data.thread ?? 'worker';
            const dir = resolveProfileDir(typeof data.dir === 'string' ? data.dir : null);
            if (!dir) return req.reject(400, `dir must name a folder inside ${PROFILE_ROOT}`);
            try {
                if (thread === 'main') {
                    const p = await profileCurrentThread(seconds, { dir, filePrefix: 'main' });
                    return { thread: 'main' as const, facadeCount: null, ...p };
                }
                return await walletCpuProfile(seconds, dir);
            } catch (e: unknown) {
                return req.reject(new NightgateError('UNAVAILABLE', `${thread} profile failed: ${errorMessage(e)}`, { exposeMessage: true }));
            }
        });

        this.on(registerContract, async (req) => {
            const { name, artifactPath, zkConfigPath, privateStateId, slotWidth } = req.data;
            if (!isText(name)) return req.reject(400, 'name is required');
            if (!isText(artifactPath)) return req.reject(400, 'artifactPath is required');
            if (!isText(zkConfigPath)) return req.reject(400, 'zkConfigPath is required');
            if (!isText(privateStateId)) return req.reject(400, 'privateStateId is required');
            try {
                return await registerContractAtRuntime(this.db, { name, artifactPath, zkConfigPath, privateStateId, slotWidth: slotWidth ?? null }, {
                    registeredBy: req.user?.id,
                    network: recordedNetworkId() ?? undefined
                });
            } catch (err) {
                if (err instanceof ContractRegistrationError) return req.reject(err);
                throw err;
            }
        });

        this.on(unregisterContract, async (req) => {
            const { name } = req.data;
            if (typeof name !== 'string' || !name.trim()) return req.reject(400, 'name is required');
            try {
                return await unregisterContractAtRuntime(this.db, name.trim());
            } catch (err) {
                if (err instanceof ContractRegistrationError) return req.reject(err);
                throw err;
            }
        });

        this.on(invalidateSession, async (req) => {
            const { sessionId } = req.data;

            if (!sessionId) {
                return req.reject(400, 'sessionId is required');
            }

            // Outside the request transaction: the evict waits for the wallet's last save, which needs a connection of its own.
            const session = await runWithoutAmbientTx(() => this.db.run(
                SELECT.one.from(WalletSessions).where({ sessionId })
            ));

            if (!session) return req.reject(new SessionNotFoundError(sessionId));

            if (!session.isActive) {
                return req.reject(409, `Session ${sessionId} is already inactive`);
            }

            // Deactivate first, so a job still running for the session cannot rebuild the wallet after the evict.
            const closed = await runWithoutAmbientTx(() => this.db.run(
                UPDATE.entity(WalletSessions).set(closedSession()).where({ sessionId, isActive: true })
            ));
            if (!affectedRows(closed)) return req.reject(409, `Session ${sessionId} is already inactive`);
            forgetClosedSessions([sessionId]);
            await evictSessionFacade(session, 'invalidateSession');
            return { sessionId, isActive: false };
        });

        this.on(exportContractSigningKey, async (req) => {
            const { sessionId, contractAddress, password } = req.data;
            try {
                const out = await exportContractSigningKeyForSession(this.db, getEncryptionKey(), String(sessionId ?? ''), String(contractAddress ?? ''), String(password ?? ''));
                cds.log('nightgate:admin').info('signing key exported', out.contractAddress.slice(0, 16), 'account', out.accountId.slice(0, 16), 'by', req.user?.id);
                return out;
            } catch (err) {
                if (err instanceof SigningKeyExportError) return req.reject(err);
                throw err;
            }
        });

        this.on(invalidateAllSessions, async () => {
            // Read the viewing keys before they are cleared. Both statements run outside the request transaction, like invalidateSession.
            const active: Row<WalletSession, 'sessionId'>[] = (await runWithoutAmbientTx(() => this.db.run(
                SELECT.from(WalletSessions).columns('sessionId', 'encryptedViewingKey').where({ isActive: true })
            ))) || [];

            const result = await runWithoutAmbientTx(() => this.db.run(
                UPDATE.entity(WalletSessions).set(closedSession()).where({ isActive: true })
            ));
            forgetClosedSessions(active.map(s => s.sessionId));
            for (const s of active) await evictSessionFacade(s, 'invalidateAllSessions');
            return { invalidated: affectedRows(result) };
        });

        await super.init();
    }
}
