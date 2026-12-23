/*eslint-disable no-undef */
const os = require('os')
const path = require('path')
const fs = require('fs')
const StellarProvider = require('../src')
const TxCache = require('../src/cache')
const RpcConnector = require('../src/rpc-connector')
const {getPoolContracts, getPoolVolumes, resolvePoolSources, configure: configurePools} = require('../src/pools')
const {getDexVolumes} = require('../src/dex')

jest.mock('../src/rpc-connector')
jest.mock('../src/cache')
jest.mock('../src/dex', () => ({
    getDexVolumes: jest.fn()
}))
jest.mock('../src/pools', () => ({
    getPoolVolumes: jest.fn(),
    getPoolContracts: jest.fn(),
    resolvePoolSources: jest.fn(() => 'resolved-sources'),
    configure: jest.fn()
}))
jest.mock('../src/utils', () => {
    const actual = jest.requireActual('../src/utils')
    return {
        ...actual,
        convertToStellarAsset: jest.fn(a => a)
    }
})
//mock console
console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

describe('StellarProvider', () => {
    /**@type {StellarProvider} */
    let provider
    let cacheDir

    beforeEach(() => {
        jest.clearAllMocks()
        //every period has its pool snapshot unless a test says otherwise
        TxCache.prototype.hasPoolDataForPeriod.mockReturnValue(true)
        provider = new StellarProvider()
        RpcConnector.mockClear()
        TxCache.mockClear()
        cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-provider-test-'))
    })

    afterEach(() => {
        fs.rmSync(cacheDir, {recursive: true, force: true})
    })

    test('init throws on missing rpcUrls', async () => {
        await expect(provider.init({rpcUrls: [], network: 'network', cacheDir})).rejects.toThrow('Invalid RPC URLs')
        await expect(provider.init({rpcUrls: null, network: 'network', cacheDir})).rejects.toThrow('Invalid RPC URLs')
    })

    test('init throws on missing network', async () => {
        await expect(provider.init({rpcUrls: ['url'], network: null, cacheDir})).rejects.toThrow('Invalid network passphrase')
    })

    test('init throws on missing cacheDir', async () => {
        await expect(provider.init({rpcUrls: ['url'], network: 'network'})).rejects.toThrow('Invalid cache directory')
        await expect(provider.init({rpcUrls: ['url'], network: 'network', cacheDir: ''})).rejects.toThrow('Invalid cache directory')
    })

    test('init sets up connector, network, cache, and configures pool providers', async () => {
        await provider.init({rpcUrls: ['url1', 'url2'], network: 'testnet', cacheDir})
        expect(provider.connector).toBeInstanceOf(RpcConnector)
        expect(provider.cache).toBeInstanceOf(TxCache)
        expect(configurePools).toHaveBeenCalledWith(cacheDir, provider.connector)
    })

    test('getData returns correct structure', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([
            [{asset: {type: 1, code: 'USD'}, volume: 5n, quoteVolume: 10n, ts: 1000}, {asset: {type: 1, code: 'EUR'}, volume: 15n, quoteVolume: 30n, ts: 1000}],
            [{asset: {type: 1, code: 'USD'}, volume: 10n, quoteVolume: 20n, ts: 2000}, {asset: {type: 1, code: 'EUR'}, volume: 30n, quoteVolume: 60n, ts: 2000}]
        ])

        const options = {
            baseAsset: 'XLM',
            assets: ['USD:GISSUER', 'EUR:GISSUER'],
            from: 1000,
            period: 1000,
            count: 2
        }
        const result = await provider.getPriceData(options)
        expect(result).toHaveLength(2)
        expect(result[0]).toHaveLength(2)
        //period 0, USD: pool(5/10)
        expect(result[0][0]).toEqual([{volume: 5n, quoteVolume: 10n, ts: 1000}])
        //period 1, EUR: pool(30/60)
        expect(result[1][1]).toEqual([{volume: 30n, quoteVolume: 60n, ts: 2000}])
    })

    test('getPriceData waits for a running pool tick before it reads the cache', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        getPoolVolumes.mockReturnValue([[]])
        const order = []
        let release = null
        provider.cache.whenIdle = jest.fn(() => new Promise(resolve => {
            release = () => {
                order.push('idle')
                resolve()
            }
        }))
        provider.cache.updateCache = jest.fn(() => {
            order.push('update')
            return Promise.resolve()
        })
        const result = provider.getPriceData({baseAsset: 'XLM', assets: ['USD:GISSUER'], from: 1000, period: 1000, count: 1})
        await new Promise(resolve => setImmediate(resolve))
        expect(provider.cache.updateCache).not.toHaveBeenCalled()
        release()
        await result
        expect(order).toEqual(['idle', 'update'])
    })

    test('getPriceData handles empty data', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[], null])

        const options = {
            baseAsset: 'XLM',
            assets: ['USD:GISSUER'],
            from: 0,
            period: 1000,
            count: 2
        }
        const result = await provider.getPriceData(options)
        expect(result).toHaveLength(2)
        expect(result[0][0][0].volume).toBe(0n)
        expect(result[0][0][0].quoteVolume).toBe(0n)
    })

    test('getPriceData fetches XLM cross-price data when baseAsset is not XLM', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        const usdcBase = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        const asset = 'TOKEN:GISSUER'
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        //no direct USDC data for the token
        getPoolVolumes.mockReturnValue([[null]])

        const crossAssets = ['XLM']
        const result = await provider.getPriceData({
            baseAsset: usdcBase,
            assets: [asset],
            from: 1000,
            period: 1000,
            count: 1,
            crossAssets
        })
        //getPoolContracts should be called once for USDC base + once per cross asset (XLM, yUSDC)
        expect(getPoolContracts).toHaveBeenCalledTimes(crossAssets.length + 1)
        expect(getPoolContracts).toHaveBeenCalledWith('XLM', [usdcBase, asset], undefined, 'resolved-sources')
        //the pool volumes are read once for the USDC base and once per cross asset
        expect(getPoolVolumes).toHaveBeenCalledTimes(crossAssets.length + 1)
        expect(getPoolVolumes).toHaveBeenCalledWith(expect.anything(), 'XLM', [usdcBase, asset], undefined, 1000, 1000, 1, {minBaseVolume: 1000}, usdcBase)
        expect(getPoolVolumes).toHaveBeenCalledWith(expect.anything(), usdcBase, [asset], undefined, 1000, 1000, 1, {minBaseVolume: 1000})
        expect(getDexVolumes).not.toHaveBeenCalled()
        expect(result).toHaveLength(1)
    })

    test('getPriceData resolves options.sources once and hands the cache the pools and valid pairs of every discovery', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        const usdcBase = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        const asset = 'TOKEN:GISSUER'
        getPoolContracts.mockImplementation(base => Promise.resolve({
            contracts: new Map([[`${base}-pool`, {}]]),
            validAssets: new Set(base === usdcBase ? [asset] : [usdcBase])
        }))
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[null]])
        await provider.getPriceData({baseAsset: usdcBase, assets: [asset], from: 1000, period: 1000, count: 1,
            crossAssets: ['XLM'], options: {sources: {AQUA: {}}}})
        expect(resolvePoolSources).toHaveBeenCalledTimes(1)
        expect(resolvePoolSources).toHaveBeenCalledWith({AQUA: {}})
        const [, , contracts, validPairs, discoveryKey] = provider.cache.updateCache.mock.calls[0]
        //the discovery is kept per base asset, beside the discoveries of other base assets on this source
        expect(discoveryKey).toBe(usdcBase)
        expect([...contracts.keys()].sort()).toEqual([`${usdcBase}-pool`, 'XLM-pool'])
        //the XLM discovery answered for the base only, so the XLM|TOKEN pair is not valid
        expect([...validPairs].sort()).toEqual([`${usdcBase}|${asset}`, `XLM|${usdcBase}`])
    })

    test('getPriceData resolves options.concentratedBand: bad values reject, none gives the defaults', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[null]])
        const args = {baseAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', assets: ['TOKEN:GISSUER'], from: 1000, period: 1000, count: 1}
        await expect(provider.getPriceData({...args, options: {concentratedBand: {spacings: 0}}})).rejects.toThrow('Invalid concentrated band')
        expect(provider.cache.updateCache).not.toHaveBeenCalled()
        await provider.getPriceData({...args})
        expect(provider.cache.updateCache.mock.calls[0][5]).toEqual({spacings: 8, margin: 1, maxPercent: 3})
        await provider.getPriceData({...args, options: {concentratedBand: {spacings: 4}}})
        expect(provider.cache.updateCache.mock.calls[1][5]).toEqual({spacings: 4, margin: 1, maxPercent: 3})
    })

    test('getPriceData does not fetch XLM cross-price data when baseAsset is XLM', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[null]])

        await provider.getPriceData({
            baseAsset: 'XLM',
            assets: ['TOKEN:GISSUER'],
            from: 1000,
            period: 1000,
            count: 1,
            crossAssets: ['XLM']
        })
        //getPoolContracts should be called once for XLM base + once for yUSDC cross asset (XLM excluded from cross since it's the base)
        expect(getPoolContracts).toHaveBeenCalledTimes(1)
        expect(getPoolVolumes).toHaveBeenCalledTimes(1)
    })

    test('getCrossVolumes incorporates XLM price into asset volumes', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        const usdcBase = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        const asset = 'TOKEN:GISSUER'
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()

        //no direct USDC pair for the token
        getPoolVolumes.mockImplementation((_cache, baseAsset) => {
            if (baseAsset === 'XLM') {
                return [[
                    {volume: 1000n, quoteVolume: 500n}, //XLM/USDC accumulator
                    {volume: 2000n, quoteVolume: 800n}  //XLM/TOKEN accumulator
                ]]
            }
            return [[null]] //no direct USDC data
        })

        const result = await provider.getPriceData({
            baseAsset: usdcBase,
            assets: [asset],
            from: 1000,
            period: 1000,
            count: 1,
            crossAssets: ['XLM']
        })
        //quoteVolume should be non-zero because XLM cross-price provides
        //volumes that get folded into the per-period accumulator
        expect(result[0][0][0].quoteVolume).toBeGreaterThan(0n)
    })

    //XLM/USDC rate of 1.0 and XLM/TOKEN volumes of 200 XLM per 400 TOKEN
    //must yield TOKEN priced in USDC at 200/400 = 0.5.
    test('getPriceData computes TOKEN price in USDC via XLM cross pair', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        const usdcBase = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        const asset = 'TOKEN:GISSUER'
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()

        getPoolVolumes.mockImplementation((_cache, baseAsset) => {
            if (baseAsset === 'XLM') {
                return [[
                    {volume: 300n, quoteVolume: 300n}, //XLM/USDC pool: 300 XLM against 300 USDC
                    {volume: 200n, quoteVolume: 400n}  //XLM/TOKEN pool: 200 XLM against 400 TOKEN
                ]]
            }
            return [[null]]
        })

        const result = await provider.getPriceData({
            baseAsset: usdcBase,
            assets: [asset],
            from: 1000,
            period: 1000,
            count: 1,
            crossAssets: ['XLM']
        })

        expect(result[0][0]).toEqual([{volume: 200n, quoteVolume: 400n, ts: 1000}])
        //getVWAP on these volumes yields the cross-price 0.5 * 10^14
        const {volume, quoteVolume} = result[0][0][0]
        expect(volume * (10n ** 14n) / quoteVolume).toBe(5n * (10n ** 13n))
    })

    //a missing cross/base rate in one period must not skip later periods
    test('getPriceData fills later periods even when an earlier period has no cross/base data', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        const usdcBase = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
        const asset = 'TOKEN:GISSUER'
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()

        getPoolVolumes.mockImplementation((_cache, baseAsset) => {
            if (baseAsset === 'XLM') {
                return [
                    [   //period 0: no XLM/USDC volume, rate is unavailable
                        {volume: 0n, quoteVolume: 0n},
                        {volume: 200n, quoteVolume: 400n}
                    ],
                    [   //period 1: full data
                        {volume: 300n, quoteVolume: 300n},
                        {volume: 200n, quoteVolume: 400n}
                    ]
                ]
            }
            return [[null], [null]]
        })

        const result = await provider.getPriceData({
            baseAsset: usdcBase,
            assets: [asset],
            from: 1000,
            period: 1000,
            count: 2,
            crossAssets: ['XLM']
        })

        //period 0 has no rate so cross volumes drop out
        expect(result[0][0]).toEqual([{volume: 0n, quoteVolume: 0n, ts: 1000}])
        //period 1 still folds the cross contribution
        expect(result[1][0]).toEqual([{volume: 200n, quoteVolume: 400n, ts: 2000}])
    })

    test('init disposes the cache built by a previous init', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        const firstCache = provider.cache
        firstCache.dispose = jest.fn().mockResolvedValue(undefined)
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        expect(firstCache.dispose).toHaveBeenCalledTimes(1)
        expect(provider.cache).not.toBe(firstCache)
    })

    test('getPriceData rejects a period the cache does not aggregate', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 60
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        await expect(provider.getPriceData({baseAsset: 'XLM', assets: ['USD:GISSUER'], from: 60, period: 300, count: 1}))
            .rejects.toThrow('Unsupported period')
        expect(getPoolContracts).not.toHaveBeenCalled()
    })

    test('pool volumes are computed with the resolved guards', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[null]])

        await provider.getPriceData({baseAsset: 'XLM', assets: ['USD:GISSUER'], from: 1000, period: 1000, count: 1})

        expect(getPoolVolumes).toHaveBeenCalledWith(
            expect.anything(),
            'XLM',
            ['USD:GISSUER'],
            undefined,
            1000,
            1000,
            1,
            {minBaseVolume: 1000}
        )
    })

    test('a malformed pool guard override rejects the call', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        await expect(provider.getPriceData({
            baseAsset: 'XLM',
            assets: ['USD:GISSUER'],
            from: 1000,
            period: 1000,
            count: 1,
            options: {poolGuards: {minBaseVolume: -1}}
        })).rejects.toThrow('Invalid pool guard value for minBaseVolume')
    })

    test('getPriceData rejects when none of the requested periods has a pool snapshot, and names the reason', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        provider.cache.hasPoolDataForPeriod = jest.fn(() => false)
        provider.cache.getSnapshotFailure = jest.fn(() => 'no ledger past the boundary')
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        const args = {baseAsset: 'XLM', assets: ['A:G1'], from: 1000, period: 1000, count: 2}
        await expect(provider.getPriceData(args)).rejects.toThrow('No pool snapshot for the requested periods: no ledger past the boundary')
        //the snapshots staged since the last call are applied before the periods are looked at
        expect(provider.cache.updateCache).toHaveBeenCalledTimes(1)
        expect(provider.cache.getSnapshotFailure).toHaveBeenCalledWith(1000, 3000)
        expect(getPoolVolumes).not.toHaveBeenCalled()
        //a period the cache has no reason for
        provider.cache.getSnapshotFailure = jest.fn(() => null)
        await expect(provider.getPriceData(args)).rejects.toThrow('No pool snapshot for the requested periods: none was taken')
    })

    test('getPriceData counts pools only', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getDexVolumes.mockReturnValue([[{volume: 5n, quoteVolume: 20n}]])
        getPoolVolumes.mockReturnValue([[{volume: 10n, quoteVolume: 40n}]])
        const res = await provider.getPriceData({baseAsset: 'XLM', assets: ['A:G1'], from: 1000, period: 1000, count: 1})
        expect(res[0][0][0]).toMatchObject({volume: 10n, quoteVolume: 40n})
        expect(getDexVolumes).not.toHaveBeenCalled()
    })

    test('getPriceData warns for each requested period that has no pool snapshot', async () => {
        await provider.init({rpcUrls: ['url'], network: 'network', cacheDir})
        provider.cache.period = 1000
        provider.cache.hasPoolDataForPeriod = jest.fn(from => from !== 2000)
        getPoolContracts.mockResolvedValue({contracts: new Map(), validAssets: new Set()})
        provider.cache.updateCache = jest.fn().mockResolvedValue()
        getPoolVolumes.mockReturnValue([[null], [null]])
        await provider.getPriceData({baseAsset: 'XLM', assets: ['A:G1'], from: 1000, period: 1000, count: 2})
        const lines = console.warn.mock.calls.map(c => c[0]).filter(l => l.msg === 'No pool snapshot for period')
        //the connector is mocked in this file and has no network
        expect(lines).toEqual([{msg: 'No pool snapshot for period', network: undefined, from: 2000, to: 3000}])
        expect(provider.cache.hasPoolDataForPeriod.mock.calls).toEqual([[1000, 2000], [2000, 3000]])
    })
})
