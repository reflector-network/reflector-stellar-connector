const {xdr, Address, TransactionBuilder, Account, Keypair, scValToNative, Operation, StrKey} = require('@stellar/stellar-sdk')
const {invokeRpcMethod, rpcHost} = require('./utils')
const {DEFAULT_BAND_SETTINGS} = require('./pools/concentrated/band')

/**
 * Derive contract instance ledger key from contract address
 * @param {String} contractId
 * @return {xdr.LedgerKey}
 * @private
 */
function generateInstanceLedgerKey(contractId) {
    return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
            contract: new Address(contractId).toScAddress(),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent
        })
    )
}

/**
 * Generate ledger key for a liquidity pool
 * @param {string} poolId - hex string
 * @returns
 */
function generateLiquidityPoolKey(poolId) {
    return xdr.LedgerKey.liquidityPool(
        new xdr.LedgerKeyLiquidityPool({liquidityPoolId: xdr.PoolId.fromXdr(Buffer.from(poolId, 'hex'))})
    )
}


const maxLedgersPerRequest = 200
//ledger keys in one getLedgerEntries request
const maxEntriesPerRequest = 200

/**
 * @param {object} result - getLedgerEntries answer
 * @param {string} rpcUrl - the URL that answered
 */
function validateEntriesResult(result, rpcUrl) {
    //a response without entries is indistinguishable from "no such pools" downstream, so it must fail here
    if (!result || !Array.isArray(result.entries))
        throw new Error(`getLedgerEntries response has no entries array (${rpcHost(rpcUrl)})`)
}

class RpcConnector {
    /**
     * Create RPC connector instance
     * @param {string[]} rpcUrls - URLs of the RPC servers with enabled `getTransaction`, `getLedgerEntries` and `simulateTransaction` endpoints
     * @param {string} network - Network passphrase
     */
    constructor(rpcUrls, network) {
        this.rpcUrls = rpcUrls
        this.network = network
    }

    /**
     * @type {string[]}
     * @readonly
     */
    rpcUrls

    /**
     * @type {string}
     * @readonly
     */
    network

    /**
     * @param {number} from - Range lower bound ledger (inclusive)
     * @param {number} to - Range upper bound ledger (inclusive)
     * @param {function} onSuccessTxCb - Callback to process each successful transaction
     */
    async fetchTransactions(from, to, onSuccessTxCb) {
        const processTransactions = async (params) => {
            const res = await invokeRpcMethod(this.rpcUrls, 'getTransactions', params)
            const transactions = res.transactions || []
            if (transactions.length === 0)
                return //no transactions to process - stop processing
            for (const tx of transactions) {
                if (tx.ledger > to) { //reached the upper boundary - stop processing transactions here
                    return
                }
                if (tx.status === 'SUCCESS') { //ignore failed transactions
                    onSuccessTxCb(tx)
                }
            }
            return res.cursor //continue processing transactions
        }

        const limit = maxLedgersPerRequest
        let cursor = undefined
        do {
            const params = cursor ?
                {pagination: {limit, cursor}} :
                {startLedger: from, pagination: {limit}}
            //if we reached the upper boundary or no more transactions returned
            cursor = await processTransactions(params)
        } while (cursor)
    }

    /**
     * @param {number} lastCachedLedger - Last cached ledger sequence
     * @param {number} period - Period in seconds
     * @param {number} periodCount - Number of periods to fetch
     * @param {number} rangeLimit - Max number of ranges to return
     * @return {Promise<{from: number, to: number}[]>}
     */
    async generateLedgerRanges(lastCachedLedger, period, periodCount, rangeLimit) {

        const {secondsPerLedger, latestLedger} = await this.getLedgerInfo()
        //guess first ledger to load
        let firstLedgerToLoad = latestLedger - Math.ceil(period / secondsPerLedger) * periodCount
        if (lastCachedLedger > firstLedgerToLoad) {
            firstLedgerToLoad = lastCachedLedger + 1
        }
        //determine range size
        const rangeSize = Math.ceil((latestLedger - firstLedgerToLoad) / rangeLimit)
        //init result array
        const ranges = new Array(rangeLimit)
        //generate ranges
        for (let i = 0; i < rangeLimit; i++) {
            const from = firstLedgerToLoad + rangeSize * i
            const to = from + rangeSize - 1
            ranges[i] = {from, to}
        }
        //set upper boundary for the last range to overcome possible rounding issues
        //if response from the server is null, the loading process will crash. To avoid this, we subtract 1 from the last range
        ranges[rangeLimit - 1].to = latestLedger - 1
        //filter out invalid ranges where from > to (can happen when totalLedgers < rangeLimit)
        return ranges.filter(r => r.from <= r.to)
    }

    /**
     * @param {{deadline: number}} [options] - time, ms, at which the request ends at the latest
     * @return {Promise<{secondsPerLedger: number, latestLedger: number, oldestLedger: number, oldestLedgerCloseTime: number, latestLedgerCloseTime: number}>}
     */
    async getLedgerInfo(options = undefined) {
        //retrieve latest available ledger sequence
        const {latestLedgerCloseTime: latestLedgerCloseTimeStr, latestLedger, oldestLedgerCloseTime: oldestLedgerCloseTimeStr, oldestLedger} = await this.getTransaction('0'.repeat(64), options)

        const latestLedgerCloseTime = Number(latestLedgerCloseTimeStr)
        const oldestLedgerCloseTime = Number(oldestLedgerCloseTimeStr)
        //compute seconds per ledger
        const secondsPerLedger = (latestLedgerCloseTime - oldestLedgerCloseTime) / (latestLedger - oldestLedger)
        return {secondsPerLedger, latestLedger, oldestLedger, oldestLedgerCloseTime, latestLedgerCloseTime}
    }

    /**
     * Read the current state of every pool, with the tick entries of the concentrated ones, as of the ledger the RPC served it at.
     * One pool's keys (its instance key and its band keys) are always in the same request; whole pools are packed in
     * pool-list order into requests of at most 200 keys, and the requests are sent in parallel. The ledger request 1 was
     * served at is the expected ledger: a request served at another ledger is dropped with its pools
     * @param {string[]} contracts - pool contract IDs, or classic liquidity pool IDs (hex)
     * @param {Map<string, {keys: string[], bandTick: number, spacings: number, maxPercent: number}>} [bandKeys] - tick entry keys to read with the instance of a concentrated pool, by pool, with the settings of its band
     * @param {number} [spacings] - band width the pools without band keys are read for
     * @param {{deadline: number}} [options] - time, ms, at which the requests end at the latest
     * @return {Promise<{instances: Map<string, object>, servedLedger: number, droppedPools: number}|null>} the pools' entries (a pool with no entry is omitted; every entry has `band`: {keys, bandTick, spacings, maxPercent, entries, servedLedger}, with no keys and `bandTick` null for a pool read without band keys), the ledger they were read at and the number of pools dropped for being served at another ledger; null when a request failed or request 1 has no usable ledger
     */
    async loadPoolSnapshot(contracts, bandKeys = new Map(), spacings = DEFAULT_BAND_SETTINGS.spacings, options = undefined) {
        //a request holds whole pools: the instance key, then the pool's band keys
        const requests = []
        let current = null
        for (const contract of new Set(contracts)) {
            const key = StrKey.isValidContract(contract)
                ? generateInstanceLedgerKey(contract)
                : generateLiquidityPoolKey(contract)
            const instanceKey = key.toXdr('base64')
            const band = bandKeys.get(contract)
            const poolKeys = [instanceKey, ...(band ? band.keys : [])]
            if (!current || (current.keys.length + poolKeys.length > maxEntriesPerRequest)) {
                current = {keys: [], pools: []}
                requests.push(current)
            }
            current.keys.push(...poolKeys)
            current.pools.push({contract, instanceKey, band})
        }
        if (requests.length === 0)
            return null
        let results
        try {
            results = await Promise.all(requests.map(request =>
                invokeRpcMethod(this.rpcUrls, 'getLedgerEntries', {keys: request.keys}, {...options, validateResult: validateEntriesResult})
            ))
        } catch (err) {
            console.warn({msg: 'Pool read failed', network: this.network, err})
            return null
        }
        const servedLedgers = results.map(result => Number(result.latestLedger))
        //the ledger request 1 was served at is the ledger of the read
        const servedLedger = servedLedgers[0]
        if (!Number.isSafeInteger(servedLedger) || servedLedger <= 0) {
            console.debug({msg: 'Pool read discarded', network: this.network, servedLedgers})
            return null
        }
        const instances = new Map()
        let droppedPools = 0
        let requested = 0
        requests.forEach((request, i) => {
            if (servedLedgers[i] !== servedLedger) {
                droppedPools += request.pools.length
                return
            }
            requested += request.pools.length
            const byKey = new Map(results[i].entries.map(entry => [entry.key, entry]))
            for (const {contract, instanceKey, band} of request.pools) {
                const entry = byKey.get(instanceKey)
                if (!entry)
                    continue
                const entries = new Map()
                if (!band) {
                    instances.set(contract, {...entry, band: {keys: [], bandTick: null, spacings, entries, servedLedger}})
                    continue
                }
                for (const key of band.keys) {
                    const tickEntry = byKey.get(key)
                    if (tickEntry)
                        entries.set(key, tickEntry.xdr)
                }
                const {keys, bandTick, spacings: bandSpacings, maxPercent} = band
                instances.set(contract, {...entry, band: {keys, bandTick, spacings: bandSpacings, maxPercent, entries, servedLedger}})
            }
        })
        if (droppedPools > 0)
            console.debug({
                msg: 'Pool read: requests served at another ledger were dropped',
                network: this.network, expectedLedger: servedLedger, servedLedgers, droppedPools
            })
        console.debug({msg: 'Loaded pool instances', requested, loaded: instances.size, servedLedger})
        return {instances, servedLedger, droppedPools}
    }

    /**
     * Load arbitrary ledger entries from RPC (chunked to respect the per-request key limit)
     * @param {string[]} keys - base64 ledger keys
     * @return {Promise<{entries: {key: string, xdr: string, lastModifiedLedgerSeq: number}[], latestLedger: number, servedLedgers: number[]}>} - existing entries (missing keys are omitted), the highest ledger they were served at and the ledger of each chunk
     */
    async loadLedgerEntries(keys) {
        if (!keys || keys.length === 0)
            return {entries: [], latestLedger: 0, servedLedgers: []}
        const chunks = []
        for (let i = 0; i < keys.length; i += maxEntriesPerRequest) {
            chunks.push(keys.slice(i, i + maxEntriesPerRequest))
        }
        const chunkResults = await Promise.all(chunks.map(chunk =>
            invokeRpcMethod(this.rpcUrls, 'getLedgerEntries', {keys: chunk}, {validateResult: validateEntriesResult})
        ))
        const entries = []
        //the ledger each chunk was served at, in chunk order: a caller that needs one state checks they agree
        const servedLedgers = []
        let latestLedger = 0
        for (const chunkData of chunkResults) {
            entries.push(...chunkData.entries)
            const servedLedger = Number(chunkData.latestLedger)
            servedLedgers.push(servedLedger)
            if (Number.isFinite(servedLedger) && servedLedger > latestLedger)
                latestLedger = servedLedger
        }
        return {entries, latestLedger, servedLedgers}
    }

    /**
     * @param {string} hash - transaction hash
     * @param {{deadline: number}} [options] - time, ms, at which the request ends at the latest
     * @return {Promise<object>}
     */
    async getTransaction(hash, options = undefined) {
        if (!hash)
            throw new Error('Transaction hash is required')
        return await invokeRpcMethod(this.rpcUrls, 'getTransaction', {hash}, options)
    }

    /**
     * Simulate transaction on RPC
     * @param {string} source - Source account for the transaction
     * @param {{function: string, args: any[], contract: string}} invocationOp - Operation to invoke in the transaction
     * @return {Promise<any[]>} Simulation result from RPC
     */
    async simulateTransaction(source, invocationOp) {
        const options = {
            networkPassphrase: this.network,
            timebounds: {
                minTime: 0,
                maxTime: 0
            },
            fee: 10000
        }

        const response = await invokeRpcMethod(this.rpcUrls, 'getLedgerEntries', {keys: [xdr.LedgerKey.account(new xdr.LedgerKeyAccount({
            accountId: Keypair.fromPublicKey(source).xdrPublicKey()
        })).toXdr('base64')]})

        if (!response || !response.entries || response.entries.length === 0) {
            throw new Error('Source account not found')
        }

        const sourceAccount = new Account(source, xdr.LedgerEntryData.fromXdr(response.entries[0].xdr, 'base64').value.seqNum.toString())

        //keep original source account for the restore transaction
        const transaction = new TransactionBuilder(sourceAccount, options)
            .addOperation(Operation.invokeContractFunction(invocationOp))
            .build()

        /**@type {rpc.Api.SimulateTransactionSuccessResponse} */
        const simulationResponse = await invokeRpcMethod(this.rpcUrls, 'simulateTransaction', {transaction: transaction.toXdr()})
        if (simulationResponse.error)
            throw new Error(simulationResponse.error)
        return simulationResponse.results.map(r => scValToNative(xdr.ScVal.fromXdr(r.xdr, 'base64')))
    }
}

module.exports = RpcConnector