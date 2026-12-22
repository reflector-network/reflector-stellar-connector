const {StrKey} = require('@stellar/stellar-sdk')
const {readConcentratedState, getBandKeys, isBandCovered} = require('./pools/concentrated/pool-storage')
const {DEFAULT_BAND_SETTINGS} = require('./pools/concentrated/band')

/**
 * @typedef {import('./rpc-connector')} RpcConnector
 */

//ledgers close about every 5 s, so polling at this pace sees every ledger in normal operation
const pollInterval = 500

/**
 * Why a tick has no snapshot
 */
const SnapshotFailure = {
    noProvenRead: 'no proven read',
    ledgerGap: 'ledger gap',
    noLedgerPastBoundary: 'no ledger past the boundary',
    cancelled: 'cancelled'
}

/**
 * @param {number} ms - milliseconds
 * @return {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {RpcConnector} rpcConnector - RPC connector
 * @param {{deadline: number}} options - time, ms, at which the request ends at the latest
 * @return {Promise<{ledger: number, closeTime: number}|null>} the latest ledger and its close time, null when unusable
 */
async function readLedgerInfo(rpcConnector, options) {
    try {
        const info = await rpcConnector.getLedgerInfo(options)
        const ledger = Number(info?.latestLedger)
        const closeTime = Number(info?.latestLedgerCloseTime)
        if (Number.isSafeInteger(ledger) && ledger > 0 && Number.isFinite(closeTime) && closeTime > 0)
            return {ledger, closeTime}
        console.warn({msg: 'Unusable ledger info from RPC', network: rpcConnector.network})
    } catch (err) {
        console.warn({msg: 'Unable to load ledger info', network: rpcConnector.network, err})
    }
    return null
}

/**
 * @param {RpcConnector} rpcConnector - RPC connector
 * @param {string[]} contracts - pools to read
 * @param {Map<string, object>} bandKeys - tick entry keys to read with the concentrated pools' instances
 * @param {number} spacings - band width, for the pools read without band keys
 * @param {{deadline: number}} options - time, ms, at which the requests end at the latest
 * @return {Promise<{instances: Map, servedLedger: number, droppedPools: number}|null>} the read, null when it failed or was discarded
 */
async function readPools(rpcConnector, contracts, bandKeys, spacings, options) {
    try {
        return await rpcConnector.loadPoolSnapshot(contracts, bandKeys, spacings, options)
    } catch (err) {
        console.warn({msg: 'Unable to load pool entries', network: rpcConnector.network, err})
        return null
    }
}

/**
 * @param {string} contract - pool contract id
 * @param {{xdr: string}} instance - its instance entry
 * @return {{layout: string, tick: number, spacing: number}|null} the state of a concentrated pool, null for any other pool
 */
function readState(contract, instance) {
    try {
        return readConcentratedState(instance.xdr)
    } catch (err) {
        //one pool that cannot be read must not stop the others
        console.debug({msg: 'Pool state not readable', poolId: contract, err})
        return null
    }
}

/**
 * Ask for the current tick of every pool that can be concentrated, and build the keys of the tick entries around it.
 * The answer only says where to look: the pools are read again together with these entries
 * @param {RpcConnector} rpcConnector - RPC connector
 * @param {string[]} contracts - pools to read
 * @param {Set<string>} plainPools - pools known not to be concentrated
 * @param {{spacings: number, margin: number, maxPercent: number}} bandSettings - band settings
 * @param {{deadline: number}} options - time, ms, at which the requests end at the latest
 * @return {Promise<Map<string, {keys: string[], bandTick: number, spacings: number, maxPercent: number}>>} band keys by pool, with the settings the band is counted with; a pool whose tick was not answered has none
 */
async function loadBandKeys(rpcConnector, contracts, plainPools, bandSettings, options) {
    const bandKeys = new Map()
    const candidates = contracts.filter(contract => StrKey.isValidContract(contract) && !plainPools.has(contract))
    if (candidates.length === 0)
        return bandKeys
    const read = await readPools(rpcConnector, candidates, new Map(), bandSettings.spacings, options)
    if (!read)
        return bandKeys
    for (const [contract, instance] of read.instances) {
        const state = readState(contract, instance)
        if (state)
            bandKeys.set(contract, {
                keys: getBandKeys(contract, state.layout, state.tick, state.spacing, bandSettings),
                bandTick: state.tick,
                spacings: bandSettings.spacings,
                maxPercent: bandSettings.maxPercent
            })
    }
    return bandKeys
}

/**
 * Find the concentrated pools of a read whose band its tick entries do not cover, and note which pools are plain
 * @param {Map<string, {xdr: string, band: object}>} instances - the read's instances
 * @param {Set<string>} plainPools - pools known not to be concentrated; updated
 * @return {Set<string>}
 */
function findUncovered(instances, plainPools) {
    const uncovered = new Set()
    for (const [contract, instance] of instances) {
        const state = readState(contract, instance)
        if (!state) {
            plainPools.add(contract)
            continue
        }
        plainPools.delete(contract)
        if (!isBandCovered(contract, state, instance.band))
            uncovered.add(contract)
    }
    return uncovered
}

/**
 * Read the pools' state at the last ledger that closed before a period boundary, and prove it is that ledger. A ledger
 * closing exactly at the boundary belongs to the next period: a ledger is counted in the period of its close time
 * rounded down. A read at ledger N is inside the period once a ledger at or after N is seen closing before the
 * boundary, because close times rise with the sequence. It is the period's last ledger when the first ledger seen
 * closing at or after the boundary is N + 1. The proof uses only ledger numbers and close times, which are the same on
 * every RPC server, so it holds whichever URL answered which call
 * @param {object} options - pool snapshot options
 * @param {RpcConnector} options.rpcConnector - RPC connector
 * @param {string[]} options.contracts - pools to read; an empty list needs only a ledger past the boundary
 * @param {number} options.boundary - period boundary, unix seconds
 * @param {number} options.deadline - time after which nothing is read any more, ms
 * @param {number} [options.requestDeadline] - time at which a request that is still running is cancelled, ms
 * @param {function(): boolean} [options.isCancelled] - stops the tick when it returns true
 * @param {function(): number} [options.now] - clock, ms
 * @param {function(number): Promise<void>} [options.wait] - waits between polls
 * @param {Set<string>} [options.plainPools] - pools known not to be concentrated, which are not asked for their tick; updated by every read. It only saves traffic: a pool wrongly in it is read again with its ticks
 * @param {{spacings: number, margin: number, maxPercent: number}} [options.bandSettings] - width of the band to read and to count
 * @return {Promise<object>} snapshot or failure
 */
async function takePoolSnapshot({
    rpcConnector, contracts, boundary, deadline, requestDeadline = Infinity, isCancelled = () => false, now = Date.now, wait = sleep,
    plainPools = new Set(), bandSettings = DEFAULT_BAND_SETTINGS
}) {
    //the highest ledger seen closing before the boundary, and the first seen closing at or after it
    let highestInPeriod = 0
    let firstPastBoundary = 0
    //reads by the ledger they were served at; a ledger already read is not read again
    const reads = new Map()
    let lastReadLedger = 0
    const requestOptions = {deadline: requestDeadline}
    while (now() < deadline) {
        if (isCancelled())
            return {failure: SnapshotFailure.cancelled}
        const info = await readLedgerInfo(rpcConnector, requestOptions)
        if (info) {
            if (info.closeTime >= boundary) {
                firstPastBoundary = info.ledger
                break
            }
            //an answer from a lagging URL must not lower it
            if (info.ledger > highestInPeriod)
                highestInPeriod = info.ledger
            if (contracts.length > 0 && info.ledger > lastReadLedger) {
                const bandKeys = await loadBandKeys(rpcConnector, contracts, plainPools, bandSettings, requestOptions)
                const read = await readPools(rpcConnector, contracts, bandKeys, bandSettings.spacings, requestOptions)
                if (read) {
                    const uncovered = findUncovered(read.instances, plainPools)
                    if (uncovered.size > 0)
                        console.debug({msg: 'Concentrated pools not covered by their tick entries - the ledger is read again', network: rpcConnector.network, servedLedger: read.servedLedger, pools: [...uncovered]})
                    //a read can be partial (requests at another ledger are dropped): reads of one ledger are merged.
                    //Pools only in the held read stay; a pool in both takes the later read unless that one does not
                    //cover it (both are from the same ledger, each pool whole from one request)
                    const held = reads.get(read.servedLedger)
                    if (held) {
                        for (const [contract, instance] of read.instances) {
                            if (!held.has(contract) || !uncovered.has(contract))
                                held.set(contract, instance)
                        }
                    } else
                        reads.set(read.servedLedger, new Map(read.instances))
                    //a read that dropped pools or left one uncovered leaves its ledger to be read again; the deadline
                    //ends the polling
                    if (!read.droppedPools && uncovered.size === 0 && read.servedLedger > lastReadLedger)
                        lastReadLedger = read.servedLedger
                }
            }
        }
        if (now() < deadline)
            await wait(pollInterval)
    }
    if (isCancelled())
        return {failure: SnapshotFailure.cancelled}
    if (!firstPastBoundary)
        return {failure: SnapshotFailure.noLedgerPastBoundary, highestInPeriod}
    if (contracts.length === 0)
        return {servedLedger: null, instances: new Map()}
    const lastInPeriod = firstPastBoundary - 1
    const instances = reads.get(lastInPeriod)
    if (instances && lastInPeriod <= highestInPeriod)
        return {servedLedger: lastInPeriod, instances}
    //a proven read of an earlier ledger means a ledger of the period was never read
    const readLedgers = [...reads.keys()]
    const failure = readLedgers.some(ledger => ledger < lastInPeriod && ledger <= highestInPeriod)
        ? SnapshotFailure.ledgerGap
        : SnapshotFailure.noProvenRead
    return {failure, firstPastBoundary, highestInPeriod, readLedgers}
}

module.exports = {takePoolSnapshot, SnapshotFailure}
