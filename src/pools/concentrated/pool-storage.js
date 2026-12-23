const {xdr, Address, scValToNative} = require('@stellar/stellar-sdk')
const {adjustPrecision} = require('../../utils')
const {extractInstanceStorage, getContractInstanceValues} = require('../utils')
const {activeRangeLower, bandCrossingTicks, bandAmounts, isPriceInsideTick} = require('./band')
const {MIN_TICK, MAX_TICK} = require('./tick-math')

//number of ticks in one Aqua tick chunk, the contract layout
const AQUA_CHUNK_SIZE = 16

//largest tick spacing a pool is read with; a larger stored value is not a pool of this kind
const MAX_TICK_SPACING = 16384

const INSTANCE_KEYS = ['params', 'pstate', 'Slot0', 'TickSpacing', 'Liquidity']

/**
 * Read the pool state of a concentrated pool contract instance
 * @param {string} instanceXdr - contract instance entry in base64 XDR
 * @returns {object|null} {layout: 'sushi'|'aqua', tick, spacing, liquidity, sqrtPriceX96}; null when the instance is not a concentrated pool
 */
function readConcentratedState(instanceXdr) {
    let storage
    try {
        storage = getContractInstanceValues(extractInstanceStorage(instanceXdr), INSTANCE_KEYS)
    } catch (e) {
        return null
    }
    let layout
    let slot0
    let spacing
    let liquidity
    if (storage.pstate?.slot0 && storage.params?.tick_spacing !== undefined) {
        layout = 'sushi'
        slot0 = storage.pstate.slot0
        spacing = storage.params.tick_spacing
        liquidity = storage.pstate.liquidity
    } else if (storage.Slot0 && storage.TickSpacing !== undefined) {
        layout = 'aqua'
        slot0 = storage.Slot0
        spacing = storage.TickSpacing
        liquidity = storage.Liquidity
    } else
        return null
    if (!Number.isInteger(slot0.tick) || slot0.tick < MIN_TICK || slot0.tick > MAX_TICK)
        return null
    if (!Number.isInteger(spacing) || spacing <= 0 || spacing > MAX_TICK_SPACING)
        return null
    if (liquidity === undefined || slot0.sqrt_price_x96 === undefined)
        return null
    return {layout, tick: slot0.tick, spacing, liquidity: BigInt(liquidity), sqrtPriceX96: BigInt(slot0.sqrt_price_x96)}
}

function buildKey(contractId, name, index) {
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvI32(index)]),
        durability: xdr.ContractDataDurability.persistent
    })).toXdr('base64')
}

//the entry key that holds a tick: its own entry (SushiSwap) or its chunk (Aqua)
function tickKey(contractId, layout, tick, spacing) {
    if (layout === 'sushi')
        return buildKey(contractId, 'Tick', tick)
    return buildKey(contractId, 'TickChunk', Math.floor(tick / spacing / AQUA_CHUNK_SIZE))
}

/**
 * Ledger keys of the tick data to read around a tick: a' + k s, with a' the lower tick of its range, for k = -(N + M - 1) … N + M
 * @param {string} contractId - pool contract id
 * @param {string} layout - 'sushi' or 'aqua'
 * @param {number} bandTick - tick the read is centred on
 * @param {number} spacing - tick spacing
 * @param {{spacings: number, margin: number}} settings - band settings
 * @returns {string[]} base64 LedgerKey XDR, persistent contract data, without duplicates
 */
function getBandKeys(contractId, layout, bandTick, spacing, settings) {
    const a = activeRangeLower(bandTick, spacing)
    const reach = settings.spacings + settings.margin
    const keys = new Set()
    for (let k = -(reach - 1); k <= reach; k++) {
        keys.add(tickKey(contractId, layout, a + k * spacing, spacing))
    }
    return [...keys]
}

//liquidity_net of a SushiSwap tick entry, null when the entry is malformed
function sushiNet(entryXdr) {
    const value = scValToNative(xdr.LedgerEntryData.fromXdr(entryXdr, 'base64').value.val)
    const net = value?.liquidity_net
    return typeof net === 'bigint' ? net : null
}

//liquidity_net of the 16 ticks of an Aqua chunk, null when the entry is malformed
function aquaChunkNets(entryXdr) {
    const value = scValToNative(xdr.LedgerEntryData.fromXdr(entryXdr, 'base64').value.val)
    if (!Array.isArray(value) || value.length !== AQUA_CHUNK_SIZE)
        return null
    const nets = []
    for (const element of value) {
        if (!Array.isArray(element) || element.length !== 4 || typeof element[3] !== 'bigint')
            return null
        nets.push(element[3])
    }
    return nets
}

/**
 * Whether every tick the band of a pool state crosses was asked for
 * @param {string} contractId - pool contract id
 * @param {{layout: string, tick: number, spacing: number}} state - pool state
 * @param {{keys: string[], spacings: number}} [band] - requested keys and band width
 * @returns {boolean}
 */
function isBandCovered(contractId, state, band) {
    if (!band)
        return false
    const requested = new Set(band.keys)
    return bandCrossingTicks(state.tick, state.spacing, band.spacings)
        .every(t => requested.has(tickKey(contractId, state.layout, t, state.spacing)))
}

/**
 * Turn the tick entries of a read into the amounts the pool offers within its band and the amounts it is counted with
 * @param {string} contractId - pool contract id
 * @param {{layout: string, tick: number, spacing: number, liquidity: bigint, sqrtPriceX96: bigint}} state - pool state of the same read
 * @param {{keys: string[], entries: Map<string, string>, spacings: number, maxPercent: number}} band - requested keys, the answered entries (LedgerEntryData XDR by key), band width in tick spacings and its limit in percent
 * @returns {{status: 'ok', amount0: bigint, amount1: bigint, counted0: bigint, counted1: bigint, lowerTick: number, upperTick: number, ranges: Array<[number, bigint, bigint, bigint]>}|{status: 'uncovered'}|{status: 'inconsistent'}}
 * `inconsistent`: the price is not inside its tick, a tick entry cannot be read, or the liquidity would turn negative
 */
function computeBand(contractId, state, band) {
    if (!isBandCovered(contractId, state, band))
        return {status: 'uncovered'}
    //the count starts at the price inside the tick range that the tick names: the two must agree
    if (!isPriceInsideTick(state.tick, state.sqrtPriceX96))
        return {status: 'inconsistent'}
    const crossing = bandCrossingTicks(state.tick, state.spacing, band.spacings)
    const keyOf = new Map(crossing.map(t => [t, tickKey(contractId, state.layout, t, state.spacing)]))
    //a requested key that is absent from the answer is net 0; an entry is used whatever its TTL
    const nets = new Map()
    const chunks = new Map()
    try {
        for (const t of crossing) {
            const key = keyOf.get(t)
            const entry = band.entries.get(key)
            if (entry === undefined)
                continue
            if (state.layout === 'sushi') {
                const net = sushiNet(entry)
                if (net === null)
                    return {status: 'inconsistent'}
                nets.set(t, net)
            } else {
                if (!chunks.has(key))
                    chunks.set(key, aquaChunkNets(entry))
                const chunkNets = chunks.get(key)
                if (chunkNets === null)
                    return {status: 'inconsistent'}
                const compressed = t / state.spacing
                nets.set(t, chunkNets[compressed - Math.floor(compressed / AQUA_CHUNK_SIZE) * AQUA_CHUNK_SIZE])
            }
        }
    } catch (e) {
        return {status: 'inconsistent'}
    }
    const amounts = bandAmounts({
        sqrtPriceX96: state.sqrtPriceX96,
        tick: state.tick,
        spacing: state.spacing,
        liquidity: state.liquidity,
        nets,
        spacings: band.spacings,
        maxPercent: band.maxPercent
    })
    if (!amounts)
        return {status: 'inconsistent'}
    return {status: 'ok', ...amounts}
}

/**
 * Reserves a concentrated pool is counted with within its band, restated at the target precision
 * @param {string} contractId - pool contract id
 * @param {string} instanceXdr - contract instance entry in base64 XDR
 * @param {object} [band] - {keys, bandTick, entries, servedLedger, spacings, maxPercent}: the band read of the same ledger, if any
 * @param {number[]} digits - decimals of token0 and token1
 * @returns {object|null} {reserves, tick, spacing, activeLiquidity, lowerTick, upperTick, amounts, offered, bandTick, tickEntries, ranges}, where `amounts` are the tokens the pool is counted with (`reserves` are made from them), `offered` the tokens it offers, `tickEntries` is {requested, found} and `ranges`, for the log, is [lower tick, liquidity, token0, token1] of each tick range, the last three as decimal strings; null when the pool is not concentrated, the band is not covered or not consistent, or a counted side of it is empty
 */
function bandReserves(contractId, instanceXdr, band, digits) {
    const state = readConcentratedState(instanceXdr)
    if (!state) {
        console.warn({msg: 'Concentrated pool left out: tick data not consistent', poolId: contractId})
        return null
    }
    const bandTick = band?.bandTick ?? null
    //an Aqua entry holds 16 ticks, a SushiSwap entry one; a tick with no liquidity change has no entry
    const tickEntries = {requested: band?.keys.length ?? 0, found: band?.entries.size ?? 0}
    const result = bandTick === null ? {status: 'uncovered'} : computeBand(contractId, state, band)
    if (result.status === 'uncovered') {
        console.info({msg: 'Concentrated pool left out of the read: band not covered', poolId: contractId, tick: state.tick, bandTick, tickEntries, servedLedger: band?.servedLedger})
        return null
    }
    if (result.status === 'inconsistent') {
        console.warn({msg: 'Concentrated pool left out: tick data not consistent', poolId: contractId, tick: state.tick, bandTick, tickEntries})
        return null
    }
    //the tokens the pool is counted with follow the liquidity at its price; the tokens it offers are kept beside them
    const amounts = [result.counted0, result.counted1]
    const offered = [result.amount0, result.amount1]
    const ranges = result.ranges.map(([lowerTick, ...values]) => [lowerTick, ...values.map(String)])
    if (amounts.some(a => a === 0n)) {
        console.debug({
            msg: 'Concentrated pool has no liquidity in its band', poolId: contractId, tick: state.tick, bandTick, tickEntries,
            amounts: amounts.map(String), offered: offered.map(String), ranges
        })
        return null
    }
    return {
        reserves: amounts.map((a, i) => adjustPrecision(a, digits[i])),
        tick: state.tick,
        spacing: state.spacing,
        activeLiquidity: state.liquidity,
        lowerTick: result.lowerTick,
        upperTick: result.upperTick,
        amounts,
        offered,
        bandTick,
        tickEntries,
        ranges
    }
}

module.exports = {
    AQUA_CHUNK_SIZE,
    readConcentratedState,
    getBandKeys,
    computeBand,
    bandReserves,
    isBandCovered
}
