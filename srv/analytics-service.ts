import cds from '@sap/cds';
import { Transactions, ContractActions, Blocks } from '#cds-models/midnight';
import { getAverageTransactionsPerBlock, getBlockCount, getContractCount, getTransactionCount } from '#cds-models/NightgateAnalyticsService';
import { normalizeHttpError } from './utils/http-errors';
import { attachHexInput } from './utils/hex-input';
import { attachExactNumberAnswers } from './utils/numbers';
import { attachReadLimits } from './utils/runtime-gate';
import { attachIndexedReads } from './utils/indexed-reads';
import { countOf, type DbRunner } from './utils/db-types';

const { SELECT } = cds.ql;

export default class NightgateAnalyticsService extends cds.ApplicationService {
    private db!: DbRunner;

    async init(): Promise<void> {
        this.on('error', normalizeHttpError);
        attachReadLimits(this, ['getBlockCount', 'getTransactionCount', 'getContractCount', 'getAverageTransactionsPerBlock']);
        attachHexInput(this);
        attachIndexedReads(this, ['BlockStatistics']);
        attachExactNumberAnswers(this);
        this.db = await cds.connect.to('db');

        this.on(getBlockCount, () => countOf(this.db, SELECT.one.from(Blocks).columns('count(*) as count')));

        this.on(getTransactionCount, () => countOf(this.db, SELECT.one.from(Transactions).columns('count(*) as count')));

        this.on(getContractCount, () => countOf(this.db,
            SELECT.one.from(ContractActions).columns('count(distinct contractAddress) as count')
        ));

        this.on(getAverageTransactionsPerBlock, async () => {
            const blockCount = await countOf(this.db, SELECT.one.from(Blocks).columns('count(*) as count'));
            const txCount = await countOf(this.db, SELECT.one.from(Transactions).columns('count(*) as count'));
            if (blockCount === 0) return 0;
            return Math.round((txCount / blockCount) * 100) / 100;
        });

        await super.init();
    }
}
