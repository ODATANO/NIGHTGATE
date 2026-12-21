// OData handlers for the submit actions. They validate and start jobs.
// The SDK calls happen in TransactionSubmitter.

import cds from '@sap/cds';
import { TransactionSubmitter, type TransactionSubmitterDeps } from './TransactionSubmitter';
import { resolveContract } from './contract-registry';
import { buildWalletMaterialForSession, attesterIdForSession, type WalletMaterialFactory } from './wallet-material-factory';
import { refuseSponsorAsActor } from '../utils/session-expiry';
import { loadCircuitArgTypes } from './arg-coercion';
import { registerBackgroundJobProcessor, registerBackgroundJobReconciliationFinalizer, type BackgroundJobProcessor, type BackgroundJobReconciliationFinalizer } from './background-jobs';
import { JOB_KINDS, type JobExecutor, type JobFinalizer } from './job-kinds';
import { reindexDisclosuresForContract } from './disclosure-indexer';
import { readAttestationStateForContract } from './attestation-state';
import { registerVerifyStateHandlers } from './verify-state';
import { readPredicateStateForContract } from './predicate-state';
import type { readDisclosureLevelForContract } from './disclosure-grants';
import { readAttestationStateInWorker, readPredicateStateInWorker } from '../midnight/decode-worker-client';
import { loadPureCircuitsFromRegistry } from './document-proof';
import { tokenFactoryOps, type TokenFactoryOps } from './token-factory';
import type { DbRunner } from '../utils/db-types';
import { createStateVerifiers, createDisclosureProjection, createSubmissionSupport, type SubmissionContext, type SubmissionDeps } from './actions/context';
import { registerContractActions } from './actions/contracts';
import { registerTokenActions } from './actions/tokens';
import { registerSponsoringActions } from './actions/sponsoring';
import { registerDocumentActions } from './actions/documents';
import { registerPredicateActions } from './actions/predicates';
import { registerDisclosureActions } from './actions/disclosure';
import { registerSwapOfferActions } from './actions/swap-offers';
import { registerHolderDisclosureActions } from './actions/holder-disclosure';
import { createContractCommandExecutor } from './executors/contract-command';
import { createSponsorExecutors } from './executors/sponsor';
import { createReconciliationFinalizers } from './finalizers/reconciliation';

/** Dependency overrides for tests. */
export interface SubmissionHandlersOptions {
    walletMaterialFactory?: WalletMaterialFactory;
    attesterIdResolver?: typeof attesterIdForSession;
    resolveContractImpl?: typeof resolveContract;
    submitterFactory?: (deps: TransactionSubmitterDeps) => TransactionSubmitter;
    circuitArgTypesLoader?: typeof loadCircuitArgTypes;
    disclosureReindexer?: typeof reindexDisclosuresForContract;
    attestationStateReader?: typeof readAttestationStateForContract;
    predicateStateReader?: typeof readPredicateStateForContract;
    disclosureLevelReader?: typeof readDisclosureLevelForContract;
    pureCircuitsLoader?: typeof loadPureCircuitsFromRegistry;
    tokenFactory?: TokenFactoryOps;
}

export function registerSubmissionHandlers(
    srv: cds.ApplicationService,
    db: DbRunner,
    options: SubmissionHandlersOptions = {}
): void {
    const buildWalletMaterial = options.walletMaterialFactory ?? buildWalletMaterialForSession;
    // The wallet an action acts as. A fee sponsor is refused here, so no handler or job can sign with one.
    const walletFactory: WalletMaterialFactory = async (opts) => {
        refuseSponsorAsActor(opts.sessionId);
        return buildWalletMaterial(opts);
    };
    const attesterIdResolver = options.attesterIdResolver ?? attesterIdForSession;
    const contractResolver = options.resolveContractImpl ?? resolveContract;
    const submitterFactory = options.submitterFactory ?? ((deps: TransactionSubmitterDeps) => new TransactionSubmitter(deps));
    const argTypesLoader = options.circuitArgTypesLoader ?? loadCircuitArgTypes;
    const disclosureReindexer = options.disclosureReindexer ?? reindexDisclosuresForContract;
    const attestationStateReader = options.attestationStateReader ?? readAttestationStateInWorker;
    const predicateStateReader = options.predicateStateReader ?? readPredicateStateInWorker;
    const pureCircuitsLoader = options.pureCircuitsLoader ?? loadPureCircuitsFromRegistry;
    const tokenFactory = options.tokenFactory ?? tokenFactoryOps;

    const deps: SubmissionDeps = {
        srv, db, walletFactory, attesterIdResolver, contractResolver, submitterFactory, argTypesLoader,
        disclosureReindexer, attestationStateReader, predicateStateReader, pureCircuitsLoader, tokenFactory
    };
    const projection = createDisclosureProjection(deps);
    const ctx: SubmissionContext = { ...deps, ...createStateVerifiers(deps), ...projection, ...createSubmissionSupport(deps) };
    const executeContractCommand = createContractCommandExecutor(ctx);
    const { executeSponsorFinalized, executeSponsorUnbound } = createSponsorExecutors(ctx);
    const { finalizeSponsoredSubmission, finalizeContract } = createReconciliationFinalizers(ctx);

    const executors: Record<Exclude<JobExecutor, 'wallet'>, BackgroundJobProcessor> = {
        contract: executeContractCommand,
        sponsorFinalized: executeSponsorFinalized,
        sponsorUnbound: executeSponsorUnbound,
        reindexDisclosures: projection.executeReindexDisclosures
    };
    // The wallet kinds register theirs with their executor.
    const finalizers: Record<Exclude<JobFinalizer, 'wallet'>, BackgroundJobReconciliationFinalizer> = {
        contract: finalizeContract,
        sponsored: finalizeSponsoredSubmission
    };
    for (const [kind, def] of Object.entries(JOB_KINDS)) {
        if (def.executor === 'wallet') continue;
        registerBackgroundJobProcessor(kind, 1, def.traits, executors[def.executor]);
        if (def.finalizer && def.finalizer !== 'wallet') registerBackgroundJobReconciliationFinalizer(kind, 1, finalizers[def.finalizer]);
    }

    registerContractActions(ctx);
    registerTokenActions(ctx);
    registerSponsoringActions(ctx);
    registerDocumentActions(ctx);
    registerPredicateActions(ctx);
    registerDisclosureActions(ctx);
    registerSwapOfferActions(ctx);
    registerHolderDisclosureActions(ctx);
    registerVerifyStateHandlers(srv, { contractResolver, attestationStateReader, predicateStateReader, disclosureLevelReader: options.disclosureLevelReader });
}
