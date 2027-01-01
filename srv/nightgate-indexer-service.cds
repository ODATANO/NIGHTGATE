using {midnight} from '../db/schema';
using { HexEncoded, Network, ProvingMode, ReadinessPhase, SponsorWorkers, SyncStatus } from '../db/types';

/** Sync state, health checks and reorg history of the block indexer. Each element sets its own access rule.
 * getLiveness, getReadiness, getSyncStatus, getHealth, getBoardStatus and getReceiptKey are public, so health checks need no credentials.
 * Everything else needs a signed-in user or an admin. */
@path    : '/odata/v4/midnight-indexer'
@requires: 'any'
@impl: './nightgate-indexer-service.js'
service NightgateIndexerService {

    @readonly
    @requires: 'authenticated-user'
    entity SyncState as
        projection on midnight.SyncState
        excluding {
            nodeUrl,
            lastError,
            identifiersBackfilledAt,
            authorBackfillHeight,
            authorsBackfilledAt
        };

    @readonly
    @requires: 'authenticated-user'
    entity ReorgLog  as projection on midnight.ReorgLog;

    // Public probe. Holds no secrets and no per-user data. The text of the last error is in the admin service.
    @requires: 'any'
    function getSyncStatus()                      returns SyncState;

    // Public probe. Holds no secrets and no per-user data.
    @requires: 'any'
    function getHealth()                          returns {
        status          : String enum {
            healthy;
            degraded;
            unhealthy;
            unknown; // the crawler has not stored its state yet
        };
        chainHeight     : Integer64;
        indexedHeight   : Integer64;
        finalizedHeight : Integer64;
        lag             : Integer64;
        finalizedLag    : Integer64;
        blocksPerSecond : Decimal(10, 2);
        syncStatus      : SyncStatus;
        instanceId      : String;
        runtimeMode     : String;
        replicaCount    : Integer;
        databaseKind    : String;
        topologyValid   : Boolean;
        runtimeWarnings : array of String;
    };

    @requires: 'authenticated-user'
    function getReorgHistory(@assert.range: [1, 100] limit: Integer) returns array of ReorgLog; // limit: optional, default 10

    // Public probe. Answers 200 while the process runs. Does not touch the database.
    @requires: 'any'
    function getLiveness()                        returns {
        status     : String;
        timestamp  : Timestamp;
        uptime     : Integer; // seconds; time since the process started
        instanceId : String;
    };

    // Public probe. `ready` is true when every check passes, and while the server is still warming its sponsor wallets.
    @requires: 'any'
    function getReadiness()                       returns {
        ready              : Boolean;
        phase              : ReadinessPhase;
        crawlerEnabled     : Boolean;
        checks             : {
            database       : Boolean;
            crawler        : Boolean;   // false = the crawler stopped, or the index does not follow the node
            node           : Boolean;   // false = the node is silent, or its finalized head stands still or is behind the index
            runtime        : Boolean;
            initialization : Boolean;
        };
        initializationMode : String;
        instanceId         : String;
        runtimeMode        : String;
        replicaCount       : Integer;
        databaseKind       : String;
        runtimeWarnings    : array of String;
    };

    // Prometheus text format. It shows queues, pools and each wallet, so only the operator reads it.
    @requires: 'admin'
    function getMetrics()                         returns String;

    // Public. Counts for the swap offer board, without ids or amounts.
    // The figures are recomputed at most every 10 seconds.
    @requires: 'any'
    function getBoardStatus()                     returns {
        openOffers         : Integer not null;
        offersFilledToday  : Integer not null; // per UTC day
        swapsToday         : Integer not null; // per UTC day; sponsored swaps that succeeded on chain
        sponsorsConfigured : Integer not null;
        sponsorsReady      : Integer not null; // synced and holding DUST to pay a fee
        factoryContract    : HexEncoded; // null = none set; the token factory mintFactoryToken uses without a contractAddress
        version            : String not null; // the running NIGHTGATE version
        asOf               : Timestamp not null;
    };

    // Public. The key that signs job receipts, so a third party can check a receipt without reading the board.
    @requires: 'any'
    function getReceiptKey()                      returns {
        publicKey : HexEncoded not null; // Ed25519
        algorithm : String not null; // ed25519
    };

    @requires: 'authenticated-user'
    function getRuntimeInfo()                     returns {
        version      : String;
        apiVersion   : String;
        network      : Network;
        provingMode  : ProvingMode;
        instanceId   : String;
        runtimeMode  : String;
        databaseKind : String;
        uptime       : Integer; // seconds; time since the process started
        node         : { // null = no crawler runs
            version            : String;
            specName           : String;
            specVersion        : Integer;
            transactionVersion : Integer;
            ledgerVersion      : String;
            peers              : Integer;
            isSyncing          : Boolean;
            errors             : array of String; // the node calls that failed; an admin also gets each reason
        };
        contracts    : array of {
            name           : String;
            artifactDigest : HexEncoded;
            currentDigest  : HexEncoded;
            digestStale    : Boolean;
            digestError    : String; // null = both hashes were read; the reason for an admin, a fixed text for any other caller
            package        : String;
            version        : String;
            slotWidth      : Integer;
            privateStateId : String;
        };
    };

    // Health of the thread that runs the wallets. For one session use getWalletSyncProgress.
    @requires: 'admin'
    function getWorkerStatus()                    returns {
        started       : Boolean;
        running       : Boolean;
        inFlightRpcs  : Integer;
        exitCount     : Integer;
        rotationCount : Integer;
        lastExitCode  : Integer;
        lastExitAt    : Timestamp;
        rpcTimeoutMs  : Integer;
        pool          : { walletWorkers: Integer; sponsorWorkers: SponsorWorkers }; // as configured
        workers       : array of {
            id           : String;
            running      : Boolean;
            inFlightRpcs : Integer;
            facadeCount  : Integer;
            walletKeys   : array of String;
        };
        facadeCount   : Integer;
        facades       : array of {
            walletKey : String; // derived from the wallet; the same in every session of that wallet
            label     : String;
            caughtUp  : Boolean; // null = no progress reported yet
            updatedAt : Timestamp;
        };
    };

    /** `partial`: the rollback is done, the crawler did not start again. */
    type CrawlerActionStatus : String enum {
        ok;
        running; // the reindex goes on in the background
        partial;
    }

    @requires: 'admin'
    action   pauseCrawler()                       returns {
        status  : CrawlerActionStatus;
        running : Boolean;
        message : String;
    };

    @requires: 'admin'
    action   resumeCrawler()                      returns {
        status  : CrawlerActionStatus;
        running : Boolean;
        message : String;
    };

    // Deletes indexed data from `height` up. Resumes the indexer if it was running, so it indexes those blocks again.
    @requires: 'admin'
    action   reindexFromHeight(height: Integer64) returns {
        status                 : CrawlerActionStatus;
        message                : String;
        requestedHeight        : Integer64;
        effectiveStartHeight   : Integer64;
        blocksRolledBack       : Integer;
        transactionsRolledBack : Integer;
        crawlerResumed         : Boolean;
    };
}

annotate NightgateIndexerService.SyncState with @(Capabilities: {
    InsertRestrictions: {Insertable: false},
    DeleteRestrictions: {Deletable: false}
}) {
    syncStatus        @title: 'Sync Status';
    lastIndexedHeight @title: 'Last Indexed Height';
};
