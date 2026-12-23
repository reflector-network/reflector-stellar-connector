const RpcConnector = require('./rpc-connector')
const {getPoolVolumes, getPoolContracts, resolvePoolSources, configure: configurePools} = require('./pools')
const {resolvePoolGuards} = require('./pools/pool-guards')
const {resolveBandSettings} = require('./pools/concentrated/band')
const {getVWAP, scaleValue, TARGET_DECIMALS, poolPairKey} = require('./utils')
const TxCache = require('./cache')

/**
 * @typedef {import('./asset-volumes-accumulator')} AssetVolumesAccumulator
 */

/**
 * Discovers all pools for the given assets, and the (base, asset) pairs whose pools discovery tried
 * @param {string} baseAsset - base asset
 * @param {string[]} assets - assets
 * @param {string} network - network
 * @param {string[]} crossAssets - cross assets
 * @param {Object.<string, object>|string[]} [sources] - the data source's providers block
 * @returns {Promise<{contracts: Map<string, any>, validPairs: Set<string>}>}
 */
async function discoverPools(baseAsset, assets, network, crossAssets, sources) {
    const enabledProviders = resolvePoolSources(sources)
    const filteredCrossAssets = crossAssets.filter(asset => asset !== baseAsset)
    const bases = [baseAsset, ...filteredCrossAssets]
    //load base and cross-price pool contracts in parallel; the cross path prices the base asset too
    const discoveries = await Promise.all([
        getPoolContracts(baseAsset, assets, network, enabledProviders),
        ...filteredCrossAssets.map(crossPriceAsset => getPoolContracts(crossPriceAsset, [baseAsset, ...assets], network, enabledProviders))
    ])
    const contracts = new Map()
    const validPairs = new Set()
    discoveries.forEach((discovery, i) => {
        for (const [k, v] of discovery.contracts)
            contracts.set(k, v)
        for (const asset of discovery.validAssets)
            validPairs.add(poolPairKey(bases[i], asset))
    })
    return {contracts, validPairs}
}

/**
 * @param {TxCache} cache - transaction cache
 * @param {string} baseAsset - base asset
 * @param {string[]} assets - assets
 * @param {string} network - network
 * @param {number} from - from timestamp
 * @param {number} period - period in seconds
 * @param {number} count - count of periods
 * @param {string[]} crossAssets - list of cross-price assets
 * @param {{minBaseVolume: number}} guards - resolved pool guards
 * @returns {{volume: BigInt, quoteVolume: BigInt}[]}
 */
function getVolumesData(cache, baseAsset, assets, network, from, period, count, crossAssets, guards) {
    //the pool reserves of a period's snapshot are the one observation of the period
    const volumesData = [
        getPoolVolumes(cache, baseAsset, assets, network, from, period, count, guards)
    ]
    for (const crossAsset of crossAssets.filter(asset => asset !== baseAsset)) {
        const crossAssetPoolsData = getPoolVolumes(
            cache,
            crossAsset,
            [baseAsset, ...assets],
            network,
            from,
            period,
            count,
            guards,
            //the floor of this path is an amount of the base asset
            baseAsset
        )
        const normalized = normalizeCrossVolumes([crossAssetPoolsData], count, assets.length, crossAsset)
        volumesData.push(...normalized)
    }
    return volumesData
}

/**
 * Sum volumes and quote volumes, and returns aggregated result
 * @param {{volume: BigInt, quoteVolume: BigInt}[]} volumeData - volume data
 * @returns {{volume: BigInt, quoteVolume: BigInt}}
 */
function aggregateVolumes(volumeData) {
    const volume = volumeData.reduce((sum, data) => sum + (data?.volume || 0n), 0n)
    const quoteVolume = volumeData.reduce((sum, data) => sum + (data?.quoteVolume || 0n), 0n)
    return {volume, quoteVolume}
}

/**
 * Compute the price of the summed volumes
 * @param {{volume: BigInt, quoteVolume: BigInt}[]} volumeData - volume data
 * @return {BigInt}
 */
function getPrice(volumeData) {
    const {volume, quoteVolume} = aggregateVolumes(volumeData)
    return getVWAP(volume, quoteVolume)
}

/**
 * Restate cross-asset-denominated volumes in baseAsset units, so they can be
 * aggregated alongside direct baseAsset/asset volumes.
 * For each period, slot 0 of every source is the crossAsset/baseAsset
 * accumulator and slots 1..assetCount are crossAsset/assets[c] accumulators.
 * Output is reindexed to the tracked-asset list only.
 * @param {Array} volumesData - cross-pair accumulators, one row per source
 * @param {number} count - number of periods
 * @param {number} assetCount - number of tracked assets
 * @param {string} crossAsset - cross-price asset (for logging)
 * @return {Array}
 */
function normalizeCrossVolumes(volumesData, count, assetCount, crossAsset) {
    const sourceCount = volumesData.length
    const result = Array.from({length: sourceCount}, () =>
        Array.from({length: count}, () =>
            Array.from({length: assetCount}, () => null)
        )
    )
    const scale = scaleValue(1n, TARGET_DECIMALS)
    for (let period = 0; period < count; period++) {
        //crossAsset-to-baseAsset rate aggregated across all sources
        const crossToBaseRate = getPrice(volumesData.map(src => src?.[period]?.[0]))
        if (crossToBaseRate === 0n)
            continue //skip period if no crossAsset/baseAsset data available
        console.debug({msg: 'Cross rate applied', crossAsset, period, crossToBaseRate: crossToBaseRate.toString()})
        for (let c = 0; c < assetCount; c++) {
            for (let src = 0; src < sourceCount; src++) {
                //slot c + 1 because slot 0 is the baseAsset accumulator
                const acc = volumesData[src]?.[period]?.[c + 1]
                if (!acc)
                    continue
                result[src][period][c] = {
                    volume: acc.volume * scale / crossToBaseRate,
                    quoteVolume: acc.quoteVolume
                }
            }
        }
    }
    return result
}

class StellarProvider {

    async init({rpcUrls, network, cacheDir}) {
        if (!rpcUrls || rpcUrls.length === 0) {
            throw new Error('Invalid RPC URLs')
        }
        if (!network) {
            throw new Error('Invalid network passphrase')
        }
        if (!cacheDir) {
            throw new Error('Invalid cache directory')
        }
        //a previous cache keeps a minute timer and an RPC poll alive until it is disposed
        await this.dispose()
        this.connector = new RpcConnector(rpcUrls, network)
        this.cache = new TxCache(this.connector)
        configurePools(cacheDir, this.connector)
    }

    get network() {
        return this.connector.network
    }

    /**
     * Aggregate volumes per period and asset. Collapses all sources into a single volume/quoteVolume pair; caller aggregates across periods.
     * @param {Object} options
     * @param {string} options.baseAsset - base asset
     * @param {string[]} options.assets - tracked assets
     * @param {number} options.from - start timestamp (seconds)
     * @param {number} options.period - period length (seconds)
     * @param {number} options.count - number of periods
     * @param {string} [options.simSource] - account ID for simulateTransaction
     * @param {string[]} [options.crossAssets] - cross-price assets
     * @param {{poolGuards: {minBaseVolume: number}, concentratedBand: {spacings: number, margin: number, maxPercent: number}, sources: Object.<string, object>}} [options.options] - caller options; this connector reads `poolGuards`, `concentratedBand` (band of the concentrated pools, defaults `{spacings: 8, margin: 1, maxPercent: 3}`) and `sources` (the data source's providers block)
     * @return {Array<Array<Array<{volume: BigInt, quoteVolume: BigInt, ts: number}>>>}
     */
    async getPriceData({baseAsset, assets, from, period, count, simSource, crossAssets, options}) {
        //the cache keeps the pool snapshots by its own period; any other value silently mis-weights pools
        if (period !== this.cache.period)
            throw new Error(`Unsupported period ${period}. This connector aggregates ${this.cache.period}-second periods.`)
        //set crossAssets if not provided
        if (!crossAssets) {
            crossAssets = []
        }
        //the pool liquidity floor; overriding it on one node only removes that node from the cluster majority
        const guards = resolvePoolGuards(options?.poolGuards)
        //the band of the concentrated pools; every node must run the same `spacings` and `maxPercent`; `margin` may differ between nodes
        const bandSettings = resolveBandSettings(options?.concentratedBand)
        //load pool contracts for the specified assets, from the providers the data source enables
        const {contracts, validPairs} = await discoverPools(baseAsset, assets, this.network, crossAssets, options?.sources)
        //update cache with tokens metadata (cross assets included - their decimals scale cross-denominated pools)
        await this.cache.updateTokenMeta([baseAsset, ...assets, ...crossAssets], simSource)
        //a tick still taking the snapshot for the period asked for has not staged it yet
        await this.cache.whenIdle()
        //hand the cache the pools to read and apply the pool snapshots taken since the last call
        await this.cache.updateCache(period, count, contracts, validPairs, baseAsset, bandSettings)
        //with no pool snapshot for any of the periods there is nothing to hand out: the call fails, so the caller sees it
        const hasSnapshot = Array.from({length: count}, (_, i) => {
            const ts = from + period * i
            return !!this.cache.hasPoolDataForPeriod(ts, ts + period)
        })
        if (count > 0 && !hasSnapshot.includes(true)) {
            const reason = this.cache.getSnapshotFailure(from, from + period * count) || 'none was taken'
            throw new Error(`No pool snapshot for the requested periods: ${reason}`)
        }
        //load the pool volumes for the base and cross assets
        const volumes = getVolumesData(this.cache, baseAsset, assets, this.network, from, period, count, crossAssets, guards)
        //init result array of [period][asset] = [{volume, quoteVolume, ts}]
        const data = Array.from({length: count})
            .map(() => Array.from({length: assets.length}).map(() => null))
        for (let i = 0; i < count; i++) {
            const ts = from + period * i
            //a period without its pool snapshot has no volume: say so for the period asked for
            if (!hasSnapshot[i])
                console.warn({msg: 'No pool snapshot for period', network: this.network, from: ts, to: ts + period})
            const summary = []
            for (let j = 0; j < assets.length; j++) {
                const assetVolumes = volumes.map(v => v?.[i]?.[j])
                const {volume, quoteVolume} = aggregateVolumes(assetVolumes)
                data[i][j] = [{
                    volume,
                    quoteVolume,
                    ts
                }]
                if (volume > 0n || quoteVolume > 0n) {
                    summary.push({asset: assets[j], volume: volume.toString(), quoteVolume: quoteVolume.toString()})
                }
            }
            //compact always-on trail of the final per-asset values handed to the node
            if (summary.length > 0) {
                console.info({msg: 'Volumes aggregated', baseAsset, ts, volumes: summary})
            }
        }
        return data
    }

    dispose() {
        return this.cache ? this.cache.dispose() : Promise.resolve()
    }
}

module.exports = StellarProvider
