/*eslint-disable no-undef */
const {StrKey} = require('@stellar/stellar-sdk')
const TxCache = require('../src/cache')

//Mocks
const mockXdrParseResult = jest.fn(() => [{amountBought: 1n, amountSold: 2n, assetBought: 'A', assetSold: 'B'}])
jest.mock('../src/dex/meta-processor', () => ({
    xdrParseResult: (...args) => mockXdrParseResult(...args)
}))
jest.mock('../src/pool-snapshot', () => ({
    takePoolSnapshot: jest.fn()
}))
const {takePoolSnapshot} = require('../src/pool-snapshot')
const SushiPoolProvider = require('../src/pools/sushi/sushi-pool-provider')
const {buildSushiPoolInstance, FIXTURE_POOL, FIXTURE_TOKEN0} = require('./helpers/sushi-fixture')
//mock console
console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

function createMockRpcConnector() {
    return {
        getLedgerInfo: jest.fn().mockResolvedValue({latestLedgerCloseTime: Date.now(), latestLedger: 1000}),
        loadPoolSnapshot: jest.fn().mockResolvedValue(null),
        generateLedgerRanges: jest.fn().mockResolvedValue([{from: 1, to: 2}]),
        fetchTransactions: jest.fn((from, to, cb) => {
            cb({txHash: 'tx1', createdAt: 1000, ledger: 1})
            return Promise.resolve()
        }),
        simulateTransaction: jest.fn().mockResolvedValue([8]),
        network: 'testnet'
    }
}

function createMockPoolProvider() {
    return {
        processPoolInstance: jest.fn().mockReturnValue({
            reserves: [100n, 200n],
            tokens: ['A', 'B']
        })
    }
}

describe('TxCache', () => {
    const caches = []

    afterEach(() => {
        jest.clearAllMocks()
        for (const cache of caches) {
            cache.dispose()
        }
        caches.length = 0
    })

    function createCache(rpc, period, size) {
        const cache = new TxCache(rpc || createMockRpcConnector(), period, size)
        caches.push(cache)
        return cache
    }

    test('constructor initializes properties', () => {
        const rpc = createMockRpcConnector()
        const cache = createCache(rpc, 60, 10)
        expect(cache.size).toBe(10)
        expect(cache.period).toBe(60)
        expect(cache.network).toBe('testnet')
        expect(cache.rpcConnector).toBe(rpc)
        expect(cache.timestampData instanceof Map).toBe(true)
        //unknown until the first updateCache: an empty set would mean "no pools" and let DEX trades count
        expect(cache.poolContracts).toBeNull()
        expect(cache.pendingPoolData instanceof Map).toBe(true)
    })

    test('addTxData adds transactions and updates lastCachedLedger', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        const tsData = {
            trades: [],
            poolData: new Map(),
            processedTxs: new Set(),
            ledgers: {min: Infinity, max: 0}
        }
        cache.__ensureTimestampData = jest.fn().mockReturnValue(tsData)
        const txData = new Map([[5, {timestamp: 60, txs: [{txHash: 'tx1', trades: [{amountBought: 1n}]}]}]])
        cache.addTxData(txData)
        expect(tsData.processedTxs.has('tx1')).toBe(true)
        expect(tsData.trades).toEqual([{amountBought: 1n}])
        expect(cache.lastCachedLedger).toBe(5)
    })

    test('addTxData does not process already processed tx', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        const tsData = {
            trades: [],
            poolData: new Map(),
            processedTxs: new Set(['tx1']),
            ledgers: {min: Infinity, max: 0}
        }
        cache.__ensureTimestampData = jest.fn().mockReturnValue(tsData)
        const txData = new Map([[5, {timestamp: 60, txs: [{txHash: 'tx1', trades: [{amountBought: 1n}]}]}]])
        cache.addTxData(txData)
        expect(tsData.trades).toEqual([]) //tx was skipped
    })

    test('addTxData updates ledger min/max across multiple ledgers', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        const tsData = {
            trades: [],
            poolData: new Map(),
            processedTxs: new Set(),
            ledgers: {min: Infinity, max: 0}
        }
        cache.__ensureTimestampData = jest.fn().mockReturnValue(tsData)
        const txData = new Map([
            [5, {timestamp: 60, txs: [{txHash: 'tx1', trades: [{amountBought: 1n}]}]}],
            [10, {timestamp: 60, txs: [{txHash: 'tx2', trades: [{amountBought: 2n}]}]}]
        ])
        cache.addTxData(txData)
        expect(tsData.ledgers.min).toBe(5)
        expect(tsData.ledgers.max).toBe(10)
        expect(cache.lastCachedLedger).toBe(10)
        expect(tsData.trades).toEqual([{amountBought: 1n}, {amountBought: 2n}])
    })

    test('getTradesForPeriod returns trades in range', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        cache.timestampData.set(0, {trades: [{amountBought: 1n}], poolData: new Map()})
        cache.timestampData.set(60, {trades: [{amountBought: 2n}], poolData: new Map()})
        const trades = cache.getTradesForPeriod(0, 120)
        expect(trades).toEqual([{amountBought: 1n}, {amountBought: 2n}])
    })

    test('getPoolVolumesForPeriod returns pools data in range', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        const poolsData1 = new Map([['id1', {tokens: ['A'], reserves: [1n]}]])
        const poolsData2 = new Map([['id2', {tokens: ['B'], reserves: [2n]}]])
        cache.timestampData.set(0, {trades: [], poolData: poolsData1})
        cache.timestampData.set(60, {trades: [], poolData: poolsData2})
        const pools = cache.getPoolVolumesForPeriod(0, 120)
        expect(pools).toEqual([{tokens: ['A'], reserves: [1n], poolId: 'id1'}, {tokens: ['B'], reserves: [2n], poolId: 'id2'}])
    })

    test('updateCache applies the pool data and evicts expired', async () => {
        const rpc = createMockRpcConnector()
        const cache = createCache(rpc, 60, 1)
        cache.__processPoolData = jest.fn()
        cache.__evictExpired = jest.fn()
        const poolContracts = new Map([['id', createMockPoolProvider()]])
        await cache.updateCache(60, 1, poolContracts)
        expect(cache.poolContracts).toEqual(poolContracts)
        expect(cache.__processPoolData).toHaveBeenCalled()
        expect(cache.__evictExpired).toHaveBeenCalled()
    })

    test('updateCache asks the RPC for no transactions', async () => {
        const rpc = createMockRpcConnector()
        const cache = createCache(rpc, 60, 1)
        await cache.updateCache(60, 1, new Map())
        expect(rpc.generateLedgerRanges).not.toHaveBeenCalled()
        expect(rpc.fetchTransactions).not.toHaveBeenCalled()
    })

    test('__evictExpired removes old entries', () => {
        const cache = createCache(createMockRpcConnector(), 60, 1)
        cache.timestampData.set(0, {})
        cache.timestampData.set(60, {})
        cache.timestampData.set(120, {})
        cache.__evictExpired()
        expect(cache.timestampData.size).toBe(1)
    })

    test('__ensureTimestampData creates new entry if missing', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        const tsData = cache.__ensureTimestampData(123)
        expect(tsData.trades).toEqual([])
        //poolData starts as null so the DEX-side guard can distinguish
        //"worker has never visited this period" (null) from "worker ran but
        //no pools applied" (empty Map). See hasPoolDataForPeriod.
        expect(tsData.poolData).toBeNull()
        expect(tsData.processedTxs instanceof Set).toBe(true)
        expect(tsData.ledgers.min).toBe(Infinity)
        expect(tsData.ledgers.max).toBe(0)
        expect(cache.timestampData.get(123)).toBe(tsData)
    })


    test('dispose clears worker timeout and sets disposed flag', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        expect(cache.__workerTimeout).toBeDefined()
        cache.dispose()
        expect(cache.__workerTimeout).toBeNull()
        expect(cache.__disposed).toBe(true)
    })

    test('dispose is idempotent', () => {
        const cache = createCache(createMockRpcConnector(), 60, 10)
        cache.dispose()
        cache.dispose() //second call should not throw
        expect(cache.__disposed).toBe(true)
        expect(cache.__workerTimeout).toBeNull()
    })

    test('should simulate transaction', async () => {
        const cache = createCache(createMockRpcConnector())
        await cache.updateTokenMeta(['CBQSUF57OYX4RIMCZV62DKN6JFOTEKPHIZASMJYOUOCNHGNG2P3XQLSE'], 'GDVZHC625I6YJRA5VM4UQWH4FYOFBY3HNLC2TCP5GQEFBPU7ZWUGAH3U')

        expect(cache.tokensMeta.get('CBQSUF57OYX4RIMCZV62DKN6JFOTEKPHIZASMJYOUOCNHGNG2P3XQLSE')).toEqual({decimals: 8})
    }, 300000)

    describe('token decimals retry', () => {
        const TOKEN = 'CBQSUF57OYX4RIMCZV62DKN6JFOTEKPHIZASMJYOUOCNHGNG2P3XQLSE'
        const ACCOUNT = 'GDVZHC625I6YJRA5VM4UQWH4FYOFBY3HNLC2TCP5GQEFBPU7ZWUGAH3U'
        const T0 = Date.parse('2026-12-15T12:00:00Z')
        const MIN = 60 * 1000

        async function withClock(fn) {
            jest.useFakeTimers({now: T0})
            try {
                await fn()
            } finally {
                jest.useRealTimers()
            }
        }

        test('a failed call is asked again 60 s later, and not in the same minute', async () => {
            await withClock(async () => {
                const rpc = createMockRpcConnector()
                rpc.simulateTransaction.mockRejectedValue(new Error('429'))
                const cache = createCache(rpc)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
                expect(cache.tokensMeta.get(TOKEN)).toMatchObject({failedAt: T0, failures: 1, droppedPools: 0})
                jest.setSystemTime(T0 + 30 * 1000)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
                jest.setSystemTime(T0 + MIN)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(2)
                expect(cache.tokensMeta.get(TOKEN).failures).toBe(2)
            })
        })

        test('after five failures in a row the token is asked once an hour', async () => {
            await withClock(async () => {
                const rpc = createMockRpcConnector()
                rpc.simulateTransaction.mockRejectedValue(new Error('429'))
                const cache = createCache(rpc)
                for (let i = 0; i < 5; i++) {
                    jest.setSystemTime(T0 + i * MIN)
                    await cache.updateTokenMeta([TOKEN], ACCOUNT)
                }
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(5)
                expect(cache.tokensMeta.get(TOKEN).failures).toBe(5)
                jest.setSystemTime(T0 + 6 * MIN)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(5)
                jest.setSystemTime(T0 + 4 * MIN + 61 * MIN)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(6)
            })
        })

        test('a success after two failures replaces the marker and is not asked again', async () => {
            await withClock(async () => {
                const rpc = createMockRpcConnector()
                rpc.simulateTransaction
                    .mockRejectedValueOnce(new Error('429'))
                    .mockRejectedValueOnce(new Error('429'))
                    .mockResolvedValue([8])
                const cache = createCache(rpc)
                for (let i = 0; i < 3; i++) {
                    jest.setSystemTime(T0 + i * MIN)
                    await cache.updateTokenMeta([TOKEN], ACCOUNT)
                }
                expect(cache.tokensMeta.get(TOKEN)).toEqual({decimals: 8})
                jest.setSystemTime(T0 + 10 * MIN)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(3)
            })
        })

        test('at most two simulations are in flight, and every token is asked in the call', async () => {
            const tokens = [
                TOKEN,
                'CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF',
                'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
                'CAKWXQDEVVUF2ABUEM3M2G7QJGJNDZNNVXJZYG4Z4QP6K54QTWV4DW2S',
                'CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF'
            ]
            const rpc = createMockRpcConnector()
            let inFlight = 0
            let maxInFlight = 0
            rpc.simulateTransaction.mockImplementation(async () => {
                inFlight++
                maxInFlight = Math.max(maxInFlight, inFlight)
                await new Promise(resolve => setTimeout(resolve, 5))
                inFlight--
                return [7]
            })
            const cache = createCache(rpc)
            await cache.updateTokenMeta(tokens, ACCOUNT)
            expect(rpc.simulateTransaction).toHaveBeenCalledTimes(5)
            expect(maxInFlight).toBe(2)
            for (const t of tokens)
                expect(cache.tokensMeta.get(t)).toEqual({decimals: 7})
        })

        test('a token listed twice is asked once', async () => {
            const rpc = createMockRpcConnector()
            const cache = createCache(rpc)
            await cache.updateTokenMeta([TOKEN, TOKEN], ACCOUNT)
            expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
        })

        //a failed ask ends about a second after its fetch started (3 RPC tries with pauses)
        function failSlowly(rpc) {
            rpc.simulateTransaction.mockImplementation(() => {
                jest.setSystemTime(Date.now() + 1000)
                return Promise.reject(new Error('429'))
            })
        }

        test('a failed token is asked at every fetch a minute apart, though each ask ends after its fetch started', async () => {
            await withClock(async () => {
                const rpc = createMockRpcConnector()
                failSlowly(rpc)
                const cache = createCache(rpc)
                const fetchAt = i => T0 + 20 * 1000 + i * MIN
                for (let i = 0; i < 5; i++) {
                    jest.setSystemTime(fetchAt(i))
                    await cache.updateTokenMeta([TOKEN], ACCOUNT)
                    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(i + 1)
                }
                expect(cache.tokensMeta.get(TOKEN).failures).toBe(5)
                //the fifth failure is in minute 4: no ask in the fetches up to minute 63
                for (let i = 5; i < 64; i++) {
                    jest.setSystemTime(fetchAt(i))
                    await cache.updateTokenMeta([TOKEN], ACCOUNT)
                }
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(5)
                jest.setSystemTime(fetchAt(64))
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(6)
            })
        })

        test('a hand-made marker without failures is asked in the next minute', async () => {
            await withClock(async () => {
                const rpc = createMockRpcConnector()
                const cache = createCache(rpc)
                cache.tokensMeta.set(TOKEN, {failedAt: T0 + 59 * 1000})
                jest.setSystemTime(T0 + 59 * 1000)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).not.toHaveBeenCalled()
                jest.setSystemTime(T0 + MIN)
                await cache.updateTokenMeta([TOKEN], ACCOUNT)
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
                expect(cache.tokensMeta.get(TOKEN)).toEqual({decimals: 8})
            })
        })

        test('overlapping calls ask a failing token once', async () => {
            await withClock(async () => {
                jest.setSystemTime(T0 + 20 * 1000)
                const rpc = createMockRpcConnector()
                failSlowly(rpc)
                const cache = createCache(rpc)
                await Promise.all([1, 2, 3].map(() => cache.updateTokenMeta([TOKEN], ACCOUNT)))
                expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
                expect(cache.tokensMeta.get(TOKEN).failures).toBe(1)
            })
        })

        test('two overlapping calls with five tokens each keep at most two simulations in flight', async () => {
            const tokens = Array.from({length: 10}, (_, i) => StrKey.encodeContract(Buffer.alloc(32, i + 1)))
            const rpc = createMockRpcConnector()
            let inFlight = 0
            let maxInFlight = 0
            rpc.simulateTransaction.mockImplementation(async () => {
                inFlight++
                maxInFlight = Math.max(maxInFlight, inFlight)
                await new Promise(resolve => setTimeout(resolve, 5))
                inFlight--
                return [7]
            })
            const cache = createCache(rpc)
            await Promise.all([
                cache.updateTokenMeta(tokens.slice(0, 5), ACCOUNT),
                cache.updateTokenMeta(tokens.slice(5), ACCOUNT)
            ])
            expect(rpc.simulateTransaction).toHaveBeenCalledTimes(10)
            expect(maxInFlight).toBe(2)
            for (const t of tokens)
                expect(cache.tokensMeta.get(t)).toEqual({decimals: 7})
        })

        test('a call that waited sees the decimals the call before it loaded', async () => {
            const rpc = createMockRpcConnector()
            const cache = createCache(rpc)
            await Promise.all([
                cache.updateTokenMeta([TOKEN], ACCOUNT),
                cache.updateTokenMeta([TOKEN], ACCOUNT)
            ])
            expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1)
            expect(cache.tokensMeta.get(TOKEN)).toEqual({decimals: 8})
        })

        test('a call that fails does not block the calls after it', async () => {
            const rpc = createMockRpcConnector()
            const cache = createCache(rpc)
            const failed = cache.updateTokenMeta(null, ACCOUNT)
            const next = cache.updateTokenMeta([TOKEN], ACCOUNT)
            await expect(failed).rejects.toThrow(TypeError)
            await next
            expect(cache.tokensMeta.get(TOKEN)).toEqual({decimals: 8})
        })
    })

    test('partial range failure preserves successfully-fetched lower-range data', async () => {
        const rpc = createMockRpcConnector()

        const cache = createCache(rpc, 60, 16)
        cache.dispose()

        //three parallel ledger ranges; the middle one fails.
        rpc.generateLedgerRanges.mockResolvedValueOnce([
            {from: 1000, to: 1100},
            {from: 1100, to: 1200},
            {from: 1200, to: 1300}
        ])
        rpc.fetchTransactions.mockImplementation(async (from, to, cb) => {
            if (from === 1000) {
                cb({txHash: 'tx-low', createdAt: 60, ledger: 1050})
                return
            }
            if (from === 1100) {
                throw new Error('RPC failure on middle range (simulated)')
            }
            if (from === 1200) {
                cb({txHash: 'tx-high', createdAt: 180, ledger: 1250})
            }
        })

        //the loading of transactions is not part of updateCache any more
        await cache.__processTxData(60, 5)

        const slot60 = cache.timestampData.get(60)
        const slot180 = cache.timestampData.get(180)

        expect({
            slot60TradeCount: slot60?.trades.length ?? 0,
            slot180TradeCount: slot180?.trades.length ?? 0,
            lastCachedLedgerStaysBelowGap: cache.lastCachedLedger < 1100
        }).toEqual({
            //lower-range tx preserved
            slot60TradeCount: 1,
            //higher-range tx discarded — gap below it makes it unreliable
            slot180TradeCount: 0,
            //cursor stays below the gap so the next tick refetches it
            lastCachedLedgerStaysBelowGap: true
        })
    })

    test('hasPoolDataForPeriod treats null as missing and empty Map as loaded', () => {
        const cache = createCache(createMockRpcConnector(), 60, 16)
        cache.dispose()

        //slot 60 — worker never visited
        cache.timestampData.set(60, {
            trades: [],
            poolData: null,
            processedTxs: new Set(),
            ledgers: {min: 1, max: 100}
        })
        //slot 120 — worker visited but no pools applied
        cache.timestampData.set(120, {
            trades: [],
            poolData: new Map(),
            processedTxs: new Set(),
            ledgers: {min: 100, max: 200}
        })
        //slot 180 — worker visited and pools applied
        cache.timestampData.set(180, {
            trades: [],
            poolData: new Map([['pool1', {tokens: ['A'], reserves: [1n]}]]),
            processedTxs: new Set(),
            ledgers: {min: 200, max: 300}
        })

        expect({
            //null → not loaded
            slot60: cache.hasPoolDataForPeriod(60, 120),
            //empty Map → loaded
            slot120: cache.hasPoolDataForPeriod(120, 180),
            //populated Map → loaded
            slot180: cache.hasPoolDataForPeriod(180, 240),
            //all slots loaded → true
            range120to240: cache.hasPoolDataForPeriod(120, 240),
            //one null in range → false
            range60to180: cache.hasPoolDataForPeriod(60, 180),
            //missing slot → false
            range240to300: cache.hasPoolDataForPeriod(240, 300)
        }).toEqual({
            slot60: false,
            slot120: true,
            slot180: true,
            range120to240: true,
            range60to180: false,
            range240to300: false
        })
    })

})

describe('TxCache pool snapshots', () => {
    //an hour ahead, so a tick the worker schedules after a test never fires before afterEach disposes the cache
    const T = Math.floor(Date.now() / 60000) * 60 + 3600
    let cache = null

    afterEach(async () => {
        jest.clearAllMocks()
        if (cache)
            await cache.dispose()
        cache = null
    })

    /**
     * A cache with no scheduled tick, for driving __worker and __processPoolData directly
     * @param {object} [rpc] - RPC connector mock
     * @param {number} [size] - cache size
     * @returns {TxCache}
     */
    function stoppedCache(rpc = createMockRpcConnector(), size = 16) {
        cache = new TxCache(rpc, 60, size)
        clearTimeout(cache.__workerTimeout)
        cache.__workerTimeout = null
        return cache
    }

    function slot() {
        return {trades: [], poolData: null, processedTxs: new Set(), ledgers: {min: Infinity, max: 0}}
    }

    test('the constructor schedules the first tick for the next boundary, five seconds ahead', () => {
        jest.useFakeTimers({now: new Date('2026-09-27T12:10:30Z')})
        const worker = jest.spyOn(TxCache.prototype, '__worker').mockResolvedValue()
        try {
            cache = new TxCache(createMockRpcConnector(), 60, 16)
            jest.advanceTimersByTime(24999)
            expect(worker).not.toHaveBeenCalled()
            jest.advanceTimersByTime(1)
            expect(worker).toHaveBeenCalledWith(Date.parse('2026-09-27T12:11:00Z'))
        } finally {
            worker.mockRestore()
            jest.useRealTimers()
        }
    })

    test('a token whose decimals are unknown is named in a warning while its pools are left out', async () => {
        const c = stoppedCache()
        const provider = new SushiPoolProvider()
        const stage = () => c.pendingPoolData.set(T, {
            slot: T, boundary: T, servedLedger: 1,
            poolData: new Map([[FIXTURE_POOL, {xdr: buildSushiPoolInstance(), lastModifiedLedgerSeq: 1}]]),
            poolContracts: new Map([[FIXTURE_POOL, provider]]), validPairs: new Set()
        })
        c.tokensMeta.set(FIXTURE_TOKEN0, {failedAt: Date.now(), failures: 2, droppedPools: 0})
        stage()
        c.__processPoolData()
        expect(console.warn).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Pools left out: token decimals unknown', token: FIXTURE_TOKEN0, pools: 1, failures: 2
        }))
        expect(c.tokensMeta.get(FIXTURE_TOKEN0).droppedPools).toBe(0)
        console.warn.mockClear()
        c.tokensMeta.set(FIXTURE_TOKEN0, {decimals: 6})
        stage()
        c.__processPoolData()
        expect(console.warn).not.toHaveBeenCalledWith(expect.objectContaining({msg: 'Pools left out: token decimals unknown'}))
    })

    test('the worker stages the snapshot for the period its boundary closes', async () => {
        const instances = new Map([['pool1', {xdr: 'x', lastModifiedLedgerSeq: 7}]])
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances})
        const c = stoppedCache()
        const poolContracts = new Map([['pool1', createMockPoolProvider()]])
        c.poolContracts = poolContracts
        c.validPairs = new Set(['B|A'])
        await c.__worker(T * 1000)
        expect(takePoolSnapshot).toHaveBeenCalledWith(expect.objectContaining({contracts: ['pool1'], boundary: T, deadline: T * 1000 + 10000, requestDeadline: T * 1000 + 14000}))
        expect([...c.pendingPoolData.values()]).toEqual([{
            slot: T - 60, boundary: T, servedLedger: 101, poolData: instances, poolContracts, validPairs: new Set(['B|A']), readyAfterMs: expect.any(Number)
        }])
    })

    test('staged snapshots older than the cache keeps are dropped at staging', async () => {
        const instances = new Map([['pool1', {xdr: 'x', lastModifiedLedgerSeq: 7}]])
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances})
        const c = stoppedCache()
        const poolContracts = new Map([['pool1', createMockPoolProvider()]])
        c.poolContracts = poolContracts
        //older than the cache keeps once the new slot (T - 60) lands, so it would only ever be evicted unapplied
        const staleSlot = T - 60 - c.size * c.period - 60
        c.pendingPoolData.set(staleSlot, {slot: staleSlot, boundary: staleSlot + 60, servedLedger: 1, poolData: new Map()})
        await c.__worker(T * 1000)
        expect(c.pendingPoolData.has(staleSlot)).toBe(false)
        expect(c.pendingPoolData.get(T - 60))
            .toEqual({
                slot: T - 60, boundary: T, servedLedger: 101, poolData: instances, poolContracts, validPairs: null,
                readyAfterMs: expect.any(Number)
            })
    })

    test('the worker stages nothing when the snapshot failed', async () => {
        takePoolSnapshot.mockResolvedValueOnce({failure: 'ledger gap', firstPastBoundary: 103})
        const c = stoppedCache()
        c.poolContracts = new Map()
        await c.__worker(T * 1000)
        expect(c.pendingPoolData.size).toBe(0)
        expect(console.warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'No pool snapshot for period', reason: 'ledger gap', boundary: T}))
    })

    test('the cache keeps why a period got no snapshot', async () => {
        const c = stoppedCache()
        //the pool set is not known before the first getPriceData call
        await c.__worker(T * 1000)
        expect(c.getSnapshotFailure(T - 60, T)).toBe('pool set not known yet')
        clearTimeout(c.__workerTimeout)
        c.poolContracts = new Map()
        takePoolSnapshot.mockResolvedValueOnce({failure: 'ledger gap', firstPastBoundary: 103})
        await c.__worker((T + 60) * 1000)
        clearTimeout(c.__workerTimeout)
        expect(c.getSnapshotFailure(T, T + 60)).toBe('ledger gap')
        takePoolSnapshot.mockRejectedValueOnce(new Error('boom'))
        await c.__worker((T + 120) * 1000)
        clearTimeout(c.__workerTimeout)
        expect(c.getSnapshotFailure(T + 60, T + 120)).toBe('snapshot error')
        //a period with a snapshot has no reason, and a range gives the reason of its newest period that has one
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances: new Map()})
        await c.__worker((T + 180) * 1000)
        expect(c.getSnapshotFailure(T + 120, T + 180)).toBeNull()
        expect(c.getSnapshotFailure(T - 60, T + 180)).toBe('snapshot error')
        expect(c.getSnapshotFailure(T - 600, T - 540)).toBeNull()
    })

    test('the snapshot line says how long after the end of its period the snapshot was ready', async () => {
        const c = stoppedCache()
        c.poolContracts = new Map()
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances: new Map()})
        const now = jest.spyOn(Date, 'now').mockReturnValue(T * 1000 + 2500)
        try {
            await c.__worker(T * 1000)
        } finally {
            now.mockRestore()
        }
        expect(c.pendingPoolData.get(T - 60).readyAfterMs).toBe(2500)
        c.__processPoolData()
        expect(console.info).toHaveBeenCalledWith(expect.objectContaining({msg: 'Pool reserves snapshot', timestamp: T - 60, servedLedger: 101, readyAfterMs: 2500}))
    })

    test('the worker hands takePoolSnapshot the plain pools the cache knows, the same set on every tick, and the band settings', async () => {
        takePoolSnapshot.mockResolvedValue({servedLedger: 101, instances: new Map()})
        const c = stoppedCache()
        c.poolContracts = new Map([['pool1', createMockPoolProvider()]])
        await c.__worker(T * 1000)
        //the first tick scheduled the next one: stop it, the second tick is driven here
        clearTimeout(c.__workerTimeout)
        await c.__worker((T + 60) * 1000)
        const [first, second] = takePoolSnapshot.mock.calls.map(call => call[0])
        expect(first.plainPools).toBeInstanceOf(Set)
        expect(second.plainPools).toBe(first.plainPools)
        expect(first.bandSettings).toEqual({spacings: 8, margin: 1, maxPercent: 3})
        takePoolSnapshot.mockReset()
    })

    test('updateCache sets the band settings that the next tick reads', async () => {
        const c = stoppedCache()
        c.rpcConnector.generateLedgerRanges = jest.fn().mockResolvedValue([])
        await c.updateCache(60, 1, new Map(), new Set(), '', {spacings: 2, margin: 1})
        expect(c.bandSettings).toEqual({spacings: 2, margin: 1})
        await c.updateCache(60, 1, new Map(), new Set(), '')
        expect(c.bandSettings).toEqual({spacings: 8, margin: 1, maxPercent: 3})
    })

    test('a staged band reaches the provider as its seventh argument; a concentrated pool the provider returns null for is left out beside a classic one', () => {
        const c = stoppedCache()
        const classic = createMockPoolProvider()
        const concentrated = {processPoolInstance: jest.fn().mockReturnValue(null)}
        const band = {keys: ['k'], bandTick: 5, spacings: 5, entries: new Map(), servedLedger: 101}
        c.pendingPoolData.set(T - 60, {slot: T - 60, boundary: T, servedLedger: 101,
            poolData: new Map([['classic', {xdr: 'x', lastModifiedLedgerSeq: 3}], ['conc', {xdr: 'y', lastModifiedLedgerSeq: 3, band}]]),
            poolContracts: new Map([['classic', classic], ['conc', concentrated]]), validPairs: new Set()})
        c.__processPoolData()
        expect(concentrated.processPoolInstance).toHaveBeenCalledWith('y', 'conc', 'testnet', c.tokensMeta, 3, T, band)
        const pools = c.timestampData.get(T - 60).poolData
        expect(pools.has('classic')).toBe(true)
        expect(pools.has('conc')).toBe(false)
    })

    test('the worker takes no snapshot before the pool contracts are known', async () => {
        const c = stoppedCache()
        await c.__worker(T * 1000)
        expect(takePoolSnapshot).not.toHaveBeenCalled()
        expect(c.pendingPoolData.size).toBe(0)
        expect(console.warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'Pool contracts not known yet - no pool snapshot for period'}))
    })

    test('each staged snapshot fills its own slot, priced at its boundary, and no other slot', () => {
        const c = stoppedCache()
        const provider = createMockPoolProvider()
        const poolContracts = new Map([['pool1', provider]])
        c.timestampData.set(T - 180, slot())
        c.pendingPoolData.set(T - 120, {slot: T - 120, boundary: T - 60, servedLedger: 95, poolData: new Map([['pool1', {xdr: 'x1', lastModifiedLedgerSeq: 3}]]), poolContracts, validPairs: new Set(['B|A'])})
        c.pendingPoolData.set(T - 60, {slot: T - 60, boundary: T, servedLedger: 107, poolData: new Map([['pool1', {xdr: 'x2', lastModifiedLedgerSeq: 3}]]), poolContracts, validPairs: new Set(['B|A'])})
        c.__processPoolData()
        //no backfill: an earlier period never receives a later reading
        expect(c.timestampData.get(T - 180).poolData).toBeNull()
        expect(c.timestampData.get(T - 120).poolData.get('pool1')).toEqual({reserves: [100n, 200n], tokens: ['A', 'B']})
        expect(c.timestampData.get(T - 60).poolData.get('pool1')).toEqual({reserves: [100n, 200n], tokens: ['A', 'B']})
        expect(c.timestampData.get(T - 60).validPairs).toEqual(new Set(['B|A']))
        expect(provider.processPoolInstance).toHaveBeenNthCalledWith(1, 'x1', 'pool1', 'testnet', c.tokensMeta, 3, T - 60, undefined)
        expect(provider.processPoolInstance).toHaveBeenNthCalledWith(2, 'x2', 'pool1', 'testnet', c.tokensMeta, 3, T, undefined)
        expect(c.pendingPoolData.size).toBe(0)
    })

    test('a snapshot with no pools still gives its period a snapshot', () => {
        const c = stoppedCache()
        c.pendingPoolData.set(T - 60,
            {slot: T - 60, boundary: T, servedLedger: null, poolData: new Map(), poolContracts: new Map(), validPairs: new Set()})
        c.__processPoolData()
        expect(c.timestampData.get(T - 60).poolData).toEqual(new Map())
        expect(c.hasPoolDataForPeriod(T - 60, T)).toBe(true)
    })

    test('a snapshot is decoded with the pool set it was read with, not the one the next call discovered', async () => {
        //the next discovery can lose a provider (it failed): its pools must still land beside the valid pairs
        //discovered with them, or the pair counts DEX trades with the pool missing
        const rpc = createMockRpcConnector()
        rpc.generateLedgerRanges.mockResolvedValue([])
        const c = stoppedCache(rpc)
        const provider = createMockPoolProvider()
        await c.updateCache(60, 1, new Map([['pool1', provider]]), new Set(['B|A']))
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances: new Map([['pool1', {xdr: 'x', lastModifiedLedgerSeq: 3}]])})
        await c.__worker(T * 1000)
        await c.updateCache(60, 1, new Map(), new Set())
        expect(c.timestampData.get(T - 60).poolData.get('pool1')).toEqual({reserves: [100n, 200n], tokens: ['A', 'B']})
        expect(c.isPairValidForPeriod(T - 60, T, 'B', 'A')).toBe(true)
    })

    test('a snapshot for a period older than the cache keeps does not survive the update', async () => {
        const rpc = createMockRpcConnector()
        rpc.generateLedgerRanges.mockResolvedValue([])
        const c = stoppedCache(rpc, 2)
        c.timestampData.set(T - 120, slot())
        c.timestampData.set(T - 60, slot())
        c.pendingPoolData.set(T - 600, {slot: T - 600, boundary: T - 540, servedLedger: 5, poolData: new Map()})
        await c.updateCache(60, 1, new Map())
        expect([...c.timestampData.keys()].sort((a, b) => a - b)).toEqual([T - 120, T - 60])
    })

    test('updateCache sets the pool set before the transaction backfill finishes', async () => {
        const rpc = createMockRpcConnector()
        let release = null
        rpc.generateLedgerRanges.mockReturnValueOnce(new Promise(resolve => {
            release = resolve
        }))
        const c = stoppedCache(rpc)
        const poolContracts = new Map([['pool1', createMockPoolProvider()]])
        const updating = c.updateCache(60, 1, poolContracts)
        //let updateCache reach the held-open backfill call
        await new Promise(resolve => setImmediate(resolve))
        expect(c.poolContracts).toEqual(poolContracts)
        release([])
        await updating
    })

    test('whenIdle waits for the running tick', async () => {
        const c = stoppedCache()
        let release = null
        c.__tick = new Promise(resolve => {
            release = resolve
        })
        const idle = c.whenIdle()
        const pending = Symbol('pending')
        expect(await Promise.race([idle, Promise.resolve(pending)])).toBe(pending)
        release()
        await expect(idle).resolves.toBeUndefined()
    })

    test('updateCache stores the valid pairs with the pool set before the transaction backfill', async () => {
        const rpc = createMockRpcConnector()
        let release = null
        rpc.generateLedgerRanges.mockReturnValue(new Promise(resolve => {
            release = () => resolve([])
        }))
        const c = stoppedCache(rpc)
        const validPairs = new Set(['B|A'])
        const update = c.updateCache(60, 1, new Map(), validPairs)
        await new Promise(resolve => setImmediate(resolve))
        expect(c.validPairs).toEqual(validPairs)
        release()
        await update
    })

    test('discoveries for different base assets are kept side by side, and each call replaces only its own', async () => {
        //one connector instance serves every base asset of a source: whichever call ran last must not decide what
        //the next tick reads, or two nodes with the same config mark different pairs valid
        const rpc = createMockRpcConnector()
        rpc.generateLedgerRanges.mockResolvedValue([])
        const c = stoppedCache(rpc)
        await c.updateCache(60, 1, new Map([['pool-usdc', createMockPoolProvider()]]), new Set(['USDC|A']), 'USDC')
        await c.updateCache(60, 1, new Map([['pool-xlm', createMockPoolProvider()]]), new Set(['XLM|B']), 'XLM')
        expect([...c.poolContracts.keys()].sort()).toEqual(['pool-usdc', 'pool-xlm'])
        expect([...c.validPairs].sort()).toEqual(['USDC|A', 'XLM|B'])
        await c.updateCache(60, 1, new Map(), new Set(['USDC|C']), 'USDC')
        expect([...c.poolContracts.keys()]).toEqual(['pool-xlm'])
        expect([...c.validPairs].sort()).toEqual(['USDC|C', 'XLM|B'])
    })

    test('isPairValidForPeriod needs every slot of the range to have tried the pair', () => {
        const c = stoppedCache()
        c.timestampData.set(T - 120, {...slot(), validPairs: new Set(['B|A'])})
        c.timestampData.set(T - 60, {...slot(), validPairs: new Set(['B|A', 'B|C'])})
        c.timestampData.set(T, slot())
        expect(c.isPairValidForPeriod(T - 60, T, 'B', 'C')).toBe(true)
        expect(c.isPairValidForPeriod(T - 120, T, 'B', 'A')).toBe(true)
        expect(c.isPairValidForPeriod(T - 120, T, 'B', 'C')).toBe(false)
        expect(c.isPairValidForPeriod(T, T + 60, 'B', 'A')).toBe(false) //no snapshot applied yet
        expect(c.isPairValidForPeriod(T + 60, T + 120, 'B', 'A')).toBe(false) //no slot at all
    })

    test('a newly added asset counts as untried for the period read with the old pool set, and tried after', async () => {
        const rpc = createMockRpcConnector()
        rpc.generateLedgerRanges.mockResolvedValue([])
        const c = stoppedCache(rpc)
        await c.updateCache(60, 1, new Map(), new Set(['BASE|OLD']))
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances: new Map()})
        await c.__worker(T * 1000)
        clearTimeout(c.__workerTimeout) //the worker scheduled its next tick; afterEach clears only the last one
        //the asset is added: the next getPriceData discovers it
        await c.updateCache(60, 1, new Map(), new Set(['BASE|OLD', 'BASE|NEW']))
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 113, instances: new Map()})
        await c.__worker((T + 60) * 1000)
        await c.updateCache(60, 1, new Map(), new Set(['BASE|OLD', 'BASE|NEW']))
        expect(c.isPairValidForPeriod(T - 60, T, 'BASE', 'OLD')).toBe(true)
        expect(c.isPairValidForPeriod(T - 60, T, 'BASE', 'NEW')).toBe(false)
        expect(c.isPairValidForPeriod(T, T + 60, 'BASE', 'NEW')).toBe(true)
    })

    //Review Focus
    test('an updateCache call without valid pairs leaves every pair untried', async () => {
        const rpc = createMockRpcConnector()
        rpc.generateLedgerRanges.mockResolvedValue([])
        const c = stoppedCache(rpc)
        await c.updateCache(60, 1, new Map())
        takePoolSnapshot.mockResolvedValueOnce({servedLedger: 101, instances: new Map()})
        await c.__worker(T * 1000)
        await c.updateCache(60, 1, new Map())
        expect(c.hasPoolDataForPeriod(T - 60, T)).toBe(true)
        expect(c.isPairValidForPeriod(T - 60, T, 'BASE', 'OLD')).toBe(false)
    })
})