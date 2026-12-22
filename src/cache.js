const {StrKey} = require('@stellar/stellar-sdk')
const {xdrParseResult} = require('./dex/meta-processor')
//a failed decimals() call is asked again in a later minute than the one it failed in, for five failures in a row,
//then 60 minutes later; two calls at a time. Minutes are counted on the clock, not from the failure: a failed ask ends
//about a second after its fetch started, and the next fetch, a minute after that start, must still ask it
const DECIMALS_RETRY_MINUTE = 60 * 1000
const SLOW_DECIMALS_RETRY_MINUTES = 60
const MAX_QUICK_DECIMALS_RETRIES = 5
const MAX_DECIMALS_REQUESTS = 2

const {normalizeTimestamp, encodeAssetContractId, DEFAULT_DECIMALS, poolPairKey} = require('./utils')
const {takePoolSnapshot} = require('./pool-snapshot')
const {DEFAULT_BAND_SETTINGS} = require('./pools/concentrated/band')

//a tick starts this long before its boundary, so it already holds a read of the period's last ledger when the next
//ledger closes
const snapshotLeadTime = 5000
//and gives up this long after it: a node whose RPC shows no ledger past the boundary by then has no snapshot
const snapshotDeadline = 10000
//and its last request ends this long after it at the latest: callers ask for prices 15 s after the boundary and wait for
//a running tick
const snapshotRequestDeadline = 14000

/**
 * @typedef {import('./rpc-connector')} RpcConnector
 * @typedef {import('./pools/pool-provider-base')} PoolProviderBase
 * @typedef {import('./dex/meta-processor').Trade} Trade
 */

/**
 * Cache containing recent transactions, grouped by timestamp (rounded to period)
 */
class TxCache {
    /**
     * @param {RpcConnector} rpcConnector - RPC connector instance
     * @param {number} period - Period in seconds for grouping transactions
     * @param {number} cacheSize - Number of periods to keep in cache
     */
    constructor(rpcConnector, period = 60, cacheSize = 16) {
        this.size = cacheSize
        this.period = period
        this.rpcConnector = rpcConnector
        this.__scheduleWorker(normalizeTimestamp(Date.now(), this.period * 1000) + this.period * 1000)
    }

    get network() {
        return this.rpcConnector.network
    }

    /**
     * Start the tick for a boundary snapshotLeadTime before it
     * @param {number} targetTimestamp - boundary, ms
     * @private
     */
    __scheduleWorker(targetTimestamp) {
        if (this.__disposed)
            return
        const timeout = targetTimestamp - snapshotLeadTime - Date.now()
        this.__workerTimeout = setTimeout(() => {
            this.__tick = this.__worker(targetTimestamp)
        }, Math.max(1, timeout))
    }

    /**
     * Take the pool snapshot for the period that ends at a boundary and stage it
     * @param {number} targetTimestamp - boundary, ms
     */
    async __worker(targetTimestamp) {
        const boundary = targetTimestamp / 1000
        const slot = boundary - this.period
        console.info({msg: 'Start stellar-connector pools instance worker', network: this.network, targetTimestamp})
        try {
            //no pool set yet: there is nothing to read for the period
            if (!this.poolContracts) {
                //a data source no contract prices from never gets a pool set: say so once, not every period
                const log = this.__noPoolsReported ? console.debug : console.warn
                this.__noPoolsReported = true
                log({msg: 'Pool contracts not known yet - no pool snapshot for period', network: this.network, boundary})
                this.__setSnapshotFailure(slot, 'pool set not known yet')
                return
            }
            this.__noPoolsReported = false
            //the pool set read and the pairs its discovery tried travel with the snapshot: decoding it with a later
            //discovery's set would drop the pools of a provider that failed since, beside pairs that still count
            const poolContracts = this.poolContracts
            const validPairs = this.validPairs
            const result = await takePoolSnapshot({
                rpcConnector: this.rpcConnector,
                contracts: [...poolContracts.keys()],
                boundary,
                deadline: targetTimestamp + snapshotDeadline,
                requestDeadline: targetTimestamp + snapshotRequestDeadline,
                isCancelled: () => this.__disposed,
                plainPools: this.__plainPools,
                bandSettings: this.bandSettings
            })
            if (this.__disposed)
                return
            if (result.failure) {
                const {failure, ...details} = result
                console.warn({msg: 'No pool snapshot for period', network: this.network, boundary, reason: failure, ...details})
                this.__setSnapshotFailure(slot, failure)
                return
            }
            //the state at the period's last ledger belongs to the period that the boundary closes
            const {servedLedger, instances: poolData} = result
            //for the log only: how long after the end of the period the snapshot was ready, by this node's clock
            const readyAfterMs = Date.now() - targetTimestamp
            this.pendingPoolData.set(slot, {slot, boundary, servedLedger, poolData, poolContracts, validPairs, readyAfterMs})
            this.__snapshotFailures.delete(slot)
            //an entry this old would be evicted on its next apply anyway (__evictExpired keeps only `size` slots), so
            //dropping it here unapplied cannot discard anything that could still land in a kept slot
            const oldestKeptSlot = slot - this.size * this.period
            for (const staleSlot of this.pendingPoolData.keys()) {
                if (staleSlot < oldestKeptSlot)
                    this.pendingPoolData.delete(staleSlot)
            }
        } catch (err) {
            console.error({err, msg: 'Error in stellar-connector pools instance', network: this.network})
            if (!this.__disposed)
                this.__setSnapshotFailure(slot, 'snapshot error')
        } finally {
            this.__scheduleWorker(targetTimestamp + this.period * 1000)
        }
    }

    /**
     * @type {number}
     * @readonly
     */
    size
    /**
     * @type {number}
     * @readonly
     */
    period
    /**
     * @type {number}
     * @readonly
     */
    lastCachedLedger = 0
    /**
     * Largest timestamp currently present in {@link timestampData}. Maintained by {@link __ensureTimestampData}.
     * @type {number}
     * @private
     */
    __latestTimestamp = 0
    /**
     * Pools data structure: key is the pool contract ID and value are the tokens and their reserves. poolData is null until the period's pool snapshot is applied; then a Map, empty when the snapshot holds no pools. validPairs is null until the period's snapshot is applied; then the pairs whose pools discovery tried for it.
     * @type {Map<number, {trades: Trade[], poolData: Map<string, {tokens: string[], reserves: BigInt[]}> | null, validPairs: Set<string>|null, processedTxs: Set<string>, ledgers: {min: number, max: number}}>}
     * @private
     */
    timestampData = new Map()
    /**
     * Tracked pools and their providers; null until the first updateCache
     * @type {Map<string, PoolProviderBase>|null}
     * @private
     */
    poolContracts = null
    /**
     * Pools known not to be concentrated; a snapshot does not ask for their tick
     * @type {Set<string>}
     * @private
     */
    __plainPools = new Set()
    /**
     * Width of the band of the concentrated pools, set by updateCache and read by the next tick
     * @type {{spacings: number, margin: number, maxPercent: number}}
     */
    bandSettings = DEFAULT_BAND_SETTINGS
    /**
     * Keys of the (base, asset) pairs whose pools discovery tried for poolContracts (poolPairKey); null until the
     * first updateCache
     * @type {Set<string>|null}
     * @private
     */
    validPairs = null
    /**
     * Discovery results by the base asset they were discovered for; poolContracts and validPairs are their union
     * @type {Map<string, {poolContracts: Map<string, PoolProviderBase>, validPairs: Set<string>}>}
     * @private
     */
    __discoveries = new Map()
    /**
     * Snapshots taken and not yet applied, by the slot they belong to, with the pool set they were read with
     * @type {Map<number, {slot: number, boundary: number, servedLedger: number|null, poolData: Map<string, {key: string, xdr: string, lastModifiedLedgerSeq: number}>, poolContracts: Map<string, PoolProviderBase>, validPairs: Set<string>}>}
     */
    pendingPoolData = new Map()
    /**
     * Why a period got no snapshot, by its slot; kept as long as the cache keeps a slot
     * @type {Map<number, string>}
     * @private
     */
    __snapshotFailures = new Map()
    /**
     * The promise of the tick currently running, so {@link dispose} can wait for it
     * @type {Promise<void>|null}
     * @private
     */
    __tick = null
    /**
     * Handle of the timer that starts the next tick. Declared here so it reads `null` before the first tick
     * completes instead of being absent, which is what makes the disposal tests deterministic
     * @type {object|null}
     * @private
     */
    __workerTimeout = null
    /**
     * @type {boolean}
     * @private
     */
    __disposed = false
    /**
     * @type {Map<string, {decimals: number}>}
     */
    tokensMeta = new Map()
    /**
     * The last updateTokenMeta call; the next one waits for it
     * @type {Promise<void>}
     * @private
     */
    __tokenMetaChain = Promise.resolve()

    /**
     * @param {Map<number, {timestamp: number, txs:[{txHash: string, trades: Trade[]}] }>} txData - ledger data
     */
    addTxData(txData) {
        //iterate over the transaction data
        for (const [ledger, data] of txData.entries()) {
            //get or create timestamp data
            const tsTransactions = this.__ensureTimestampData(data.timestamp)
            for (const tx of data.txs) {
                if (tsTransactions.processedTxs.has(tx.txHash)) //already processed
                    continue
                //mark as processed
                tsTransactions.processedTxs.add(tx.txHash)
                //append trades
                tsTransactions.trades.push(...tx.trades)
                //add ledgers info
                if (ledger < tsTransactions.ledgers.min)
                    tsTransactions.ledgers.min = ledger
                if (ledger > tsTransactions.ledgers.max)
                    tsTransactions.ledgers.max = ledger
            }
            if (this.lastCachedLedger < ledger)
                this.lastCachedLedger = ledger
        }
    }

    /**
     * @param {number} from
     * @param {number} to
     * @return {Trade[]}
     */
    getTradesForPeriod(from, to) {
        const trades = []
        for (let ts = from; ts < to; ts += this.period) {
            const periodData = this.timestampData.get(ts)
            if (periodData)
                trades.push(...periodData.trades)
        }
        return trades
    }

    /**
     * @param {number} from
     * @param {number} to
     * @return {{tokens: string[], reserves: BigInt[]}[]}
     */
    getPoolVolumesForPeriod(from, to) {
        const result = []
        //go through all timestamps in the range and collect pool data from the latest one
        for (let ts = from; ts < to; ts += this.period) {
            //get timestamp data
            const timestampData = this.timestampData.get(ts)
            if (timestampData && timestampData.poolData) {
                const preparedPoolData = []
                for (const [key, value] of timestampData.poolData.entries()) {
                    preparedPoolData.push({...value, poolId: key})
                }
                result.push(...preparedPoolData)
            }
        }
        return result
    }

    /**
     * Note why a period got no snapshot, and forget the periods the cache no longer keeps
     * @param {number} slot - start of the period
     * @param {string} reason - why it has no snapshot
     * @private
     */
    __setSnapshotFailure(slot, reason) {
        this.__snapshotFailures.set(slot, reason)
        const oldestKeptSlot = slot - this.size * this.period
        for (const kept of this.__snapshotFailures.keys()) {
            if (kept < oldestKeptSlot)
                this.__snapshotFailures.delete(kept)
        }
    }

    /**
     * Why the periods of a range have no snapshot: the reason of the newest period that has one
     * @param {number} from - period range start
     * @param {number} to - period range end
     * @return {string|null} the reason, or null when no period of the range has one
     */
    getSnapshotFailure(from, to) {
        for (let ts = to - this.period; ts >= from; ts -= this.period) {
            const reason = this.__snapshotFailures.get(ts)
            if (reason)
                return reason
        }
        return null
    }

    /**
     * Whether every slot in the range has its pool snapshot (poolData is a Map, possibly empty).
     * @param {number} from - period range start
     * @param {number} to - period range end
     * @return {boolean}
     */
    hasPoolDataForPeriod(from, to) {
        for (let ts = from; ts < to; ts += this.period) {
            const data = this.timestampData.get(ts)
            if (!data || data.poolData === null)
                return false
        }
        return true
    }

    /**
     * Whether every slot in the range was read with a pool set whose discovery tried the pair's pools
     * @param {number} from - period range start
     * @param {number} to - period range end
     * @param {string} baseAsset - base asset of the pair; the cross asset on the cross path
     * @param {string} asset - tracked asset
     * @return {boolean}
     */
    isPairValidForPeriod(from, to, baseAsset, asset) {
        const key = poolPairKey(baseAsset, asset)
        for (let ts = from; ts < to; ts += this.period) {
            const data = this.timestampData.get(ts)
            if (!data || !data.validPairs || !data.validPairs.has(key))
                return false
        }
        return true
    }


    /**
     * Update tokens metadata in cache by loading it from the blockchain
     * @param {string[]} assets - List of asset contract IDs to update metadata for
     * @param {string} accountId - Account ID to use for simulating transactions (default is the system account from Reflector pubnet cluster)
     * @return {Promise<void>}
     */
    updateTokenMeta(assets, accountId = "GDLMOS3LF2CRRFCWDJ6TX3YIEYBBTZGAF3BSSEXOXFZWYHSCOHT6DRFX") {
        //calls run one at a time: a call that arrives while another runs waits for it, then checks again which tokens
        //are due, so overlapping calls ask a token once and at most MAX_DECIMALS_REQUESTS asks are in flight in all
        const call = this.__tokenMetaChain.then(() => this.__loadTokenMeta(assets, accountId))
        //a call that fails does not block the calls after it
        this.__tokenMetaChain = call.catch(() => undefined)
        return call
    }

    /**
     * @param {string[]} assets - List of asset contract IDs to update metadata for
     * @param {string} accountId - Account ID to use for simulating transactions
     * @return {Promise<void>}
     * @private
     */
    async __loadTokenMeta(assets, accountId) {
        //a classic asset is always wrapped with 7 decimals, so its SAC metadata is known without an RPC round trip
        for (const asset of assets) {
            if (!asset || StrKey.isValidContract(asset))
                continue
            try {
                const contractId = encodeAssetContractId(asset, this.network)
                if (!this.tokensMeta.has(contractId))
                    this.tokensMeta.set(contractId, {decimals: DEFAULT_DECIMALS})
            } catch (err) {
                console.warn({msg: 'Unable to derive the contract id of a classic asset', asset, err: err.message})
            }
        }
        if (!accountId)
            return
        const minute = Math.floor(Date.now() / DECIMALS_RETRY_MINUTE)
        //find all tokens that are not loaded yet, or whose failed call is due again: in a later minute than the
        //failure for the first five failures in a row (so several calls within one minute ask it once), then 60
        //minutes after it. A marker without failures counts as none
        const tokensToLoad = [...new Set(assets.filter(a => StrKey.isValidContract(a)))]
            .filter(a => {
                const meta = this.tokensMeta.get(a)
                if (!meta)
                    return true
                if (meta.failedAt === undefined)
                    return false //loaded
                const minutesSinceFailure = minute - Math.floor(meta.failedAt / DECIMALS_RETRY_MINUTE)
                if ((meta.failures || 0) >= MAX_QUICK_DECIMALS_RETRIES)
                    return minutesSinceFailure >= SLOW_DECIMALS_RETRY_MINUTES
                return minutesSinceFailure > 0
            })
        if (tokensToLoad.length === 0)
            return
        //at most MAX_DECIMALS_REQUESTS simulations run at once; when one ends the next starts
        const queue = tokensToLoad.slice()
        const worker = async () => {
            while (queue.length > 0) {
                const token = queue.shift()
                try {
                    const result = await this.rpcConnector.simulateTransaction(accountId, {
                        function: 'decimals',
                        contract: token,
                        args: []
                    })
                    const res = Number(result[0])
                    if (isNaN(res) || res < 0 || res > 255)
                        throw new Error(`Invalid decimals value for token ${token}: ${result[0]}`)
                    this.tokensMeta.set(token, {decimals: res})
                    console.info({msg: 'Token decimals loaded', token, decimals: res})
                } catch (err) {
                    console.error({msg: 'Error loading token decimals', token, err})
                    const previous = this.tokensMeta.get(token)
                    //the marker keeps the failures in a row and the pools dropped since the last warning
                    this.tokensMeta.set(token, {
                        failedAt: Date.now(),
                        failures: (previous?.failures || 0) + 1,
                        droppedPools: previous?.droppedPools || 0
                    })
                }
            }
        }
        await Promise.all(Array.from({length: Math.min(MAX_DECIMALS_REQUESTS, tokensToLoad.length)}, worker))
    }

    /**
     * @param {number} period - Period in seconds
     * @param {number} limit - Number of periods to fetch
     * @param {Map<string, PoolProviderBase>} poolContracts - List of pool contracts to fetch with their providers
     * @param {Set<string>} [validPairs] - pairs whose pools discovery tried (poolPairKey); none when omitted
     * @param {string} [discoveryKey] - the base asset the discovery was made for
     * @param {{spacings: number, margin: number, maxPercent: number}} [bandSettings] - width of the band of the concentrated pools
     * @return {Promise<void>}
     */
    async updateCache(period, limit, poolContracts, validPairs = new Set(), discoveryKey = '', bandSettings = DEFAULT_BAND_SETTINGS) {
        this.bandSettings = bandSettings
        //update tracked contracts, and the pairs their discovery tried. Each base asset's call replaces its own
        //discovery and the tick reads the union, so calls for different base assets on one source cannot take turns
        //erasing each other's pools and pairs
        this.__discoveries.set(discoveryKey, {poolContracts, validPairs})
        this.poolContracts = new Map()
        this.validPairs = new Set()
        for (const discovery of this.__discoveries.values()) {
            for (const [contractId, provider] of discovery.poolContracts)
                this.poolContracts.set(contractId, provider)
            for (const pair of discovery.validPairs)
                this.validPairs.add(pair)
        }
        //process pending pool data
        this.__processPoolData()
        //clean up unneeded entries from cache
        this.__evictExpired()
    }

    async __processTxData(period, limit) {
        //generate ledger sequence ranges to load transactions
        const ranges = await this.rpcConnector.generateLedgerRanges(this.lastCachedLedger, period, limit + 1, 3)
        //we need to create temp tx storage to have an ability to remove all data that can have integrity issues
        const tempTxData = new Map()
        //function to add transaction data to the temporary map
        const addToTemp = (tx) => {
            try {
                //normalize timestamp
                const txTimestamp = normalizeTimestamp(tx.createdAt, this.period)

                //get or create timestamp data
                const tsTransactions = this.__ensureTimestampData(txTimestamp)
                if (tsTransactions.processedTxs.has(tx.txHash)) //already processed
                    return

                //try get trades from the transaction
                const trades = xdrParseResult(tx) || []
                let ledgerData = tempTxData.get(tx.ledger)
                if (!ledgerData) {
                    ledgerData = {txs: [], hashes: new Set(), timestamp: txTimestamp}
                    tempTxData.set(tx.ledger, ledgerData)
                }
                //push tx and trade data
                ledgerData.txs.push({trades, txHash: tx.txHash})
                ledgerData.hashes.add(tx.txHash)
            } catch (err) {
                //a single unusable transaction must never fail the range it arrived in
                console.error({msg: 'Error processing transaction', txHash: tx?.txHash, ledger: tx?.ledger, err})
            }
        }
        //load ranges in parallel
        const results = await Promise.all(ranges.map(range => this.rpcConnector.fetchTransactions(range.from, range.to, tx => addToTemp(tx))
            .then(() => ({range}))
            .catch(err => ({error: err, range}))
        ))

        //find earliest error — we evict everything from the first gap onward so the next tick refetches it
        const error = results.filter(r => r.error).sort((a, b) => a.range.from - b.range.from)[0]
        if (error) {
            console.error({msg: 'Error fetching transactions', err: error.error, range: error.range})
            //remove all ledgers that are newer or equal to the failed one
            const ledgers = [...tempTxData.keys()].filter(l => l >= error.range.from)
            for (const ledger of ledgers) {
                tempTxData.delete(ledger)
            }
            if (ledgers.length > 0)
                console.warn({msg: 'Evicted ledgers after range failure', evicted: ledgers.length, fromLedger: error.range.from})
        }

        //add tx data to cache
        this.addTxData(tempTxData)
    }

    /**
     * Apply every staged snapshot to its own slot. A slot holds its own period's snapshot and nothing else: no reading
     * is copied into another period
     * @private
     */
    __processPoolData() {
        for (const {slot, boundary, servedLedger, poolData, poolContracts, validPairs, readyAfterMs} of this.pendingPoolData.values()) {
            const slotPools = new Map()
            const appliedPools = []
            for (const [contractId, instanceData] of poolData) {
                const provider = poolContracts?.get(contractId)
                if (!provider)
                    continue //not in the pool set the snapshot was read with - skip
                //the state is taken at the boundary, so a stableswap amplification ramp is evaluated there
                const {reserves, tokens} = provider.processPoolInstance(instanceData.xdr, contractId, this.network,
                    this.tokensMeta, instanceData.lastModifiedLedgerSeq, boundary, instanceData.band) || {}
                if (!reserves || !tokens)
                    continue //invalid or unsupported pool - skip
                slotPools.set(contractId, {reserves, tokens})
                appliedPools.push({poolId: contractId, tokens, reserves: [reserves[0].toString(), reserves[1].toString()]})
            }
            //a period older than the cache keeps is recreated here and evicted by the same update
            const slotData = this.__ensureTimestampData(slot)
            slotData.poolData = slotPools
            slotData.validPairs = validPairs || new Set()
            //the reserves this node actually priced with, per period, so an excursion can be reconstructed instead of inferred
            console.info({msg: 'Pool reserves snapshot', network: this.network, timestamp: slot, boundary, servedLedger, readyAfterMs, pools: appliedPools})
        }
        this.pendingPoolData.clear()
        //one warning per token whose marker dropped pools since the last one
        for (const [token, meta] of this.tokensMeta) {
            if (!(meta.droppedPools > 0))
                continue
            console.warn({msg: 'Pools left out: token decimals unknown', token, pools: meta.droppedPools, failures: meta.failures})
            meta.droppedPools = 0
        }
    }

    /**
     * Remove expired periods from cache
     * @private
     */
    __evictExpired() {
        const removeCount = this.timestampData.size - this.size
        if (removeCount <= 0)
            return
        const timestamps = Array.from(this.timestampData.keys())
        timestamps.sort((a, b) => a - b)
        const keysToRemove = timestamps.slice(0, removeCount)
        for (const key of keysToRemove) {
            this.timestampData.delete(key)
        }
    }

    /**
     * Ensure that timestamp data entry exists
     * @param {number} timestamp
     * @return {{trades: Trade[], poolData: Map<string, Map<string, BigInt[]>>, processedTxs: Set<string>, ledgers: {min: number, max: number}}}
     * @private
     */
    __ensureTimestampData(timestamp) {
        let tsData = this.timestampData.get(timestamp)
        if (tsData)
            return tsData
        tsData = {trades: [], poolData: null, validPairs: null, processedTxs: new Set(), ledgers: {min: Infinity, max: 0}}
        this.timestampData.set(timestamp, tsData)
        if (timestamp > this.__latestTimestamp)
            this.__latestTimestamp = timestamp
        return tsData
    }

    /**
     * Resolves when no tick is running, so a read does not race the snapshot being taken
     * @return {Promise<void>}
     */
    async whenIdle() {
        await this.__tick
    }

    /**
     * Stop the worker and wait for a tick that is already running, so no request outlives the cache
     * @return {Promise<void>}
     */
    async dispose() {
        this.__disposed = true
        if (this.__workerTimeout) {
            clearTimeout(this.__workerTimeout)
            this.__workerTimeout = null
        }
        await this.__tick
    }
}

module.exports = TxCache