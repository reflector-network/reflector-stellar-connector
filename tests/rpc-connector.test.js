/*eslint-disable no-undef */
const RpcConnector = require('../src/rpc-connector')
const {invokeRpcMethod} = require('../src/utils')

//Mocks
jest.mock('../src/utils', () => ({
    ...jest.requireActual('../src/utils'),
    invokeRpcMethod: jest.fn()
}))
//mock console
console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

describe('RpcConnector.loadPoolSnapshot', () => {
    let connector
    const contracts = ['CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA', 'CCKCKCPHYVXQD4NECBFJTFSCU2AMSJGCNG4O6K4JVRE2BLPR7WNDBQIQ']
    //the instance ledger keys of the two contracts above, in the same order
    const keys = ['AAAABgAAAAEltPzYWa7C+mNIQ4xImzw8EMmLbSG+T9PLMMtolT75dwAAABQAAAAB', 'AAAABgAAAAGUJQnnxW8B8aQQSpmWQqaAySTCabjvK4msSaCt8f2aMAAAABQAAAAB']

    beforeEach(() => {
        connector = new RpcConnector(['http://rpc-url'], 'testnet')
        jest.clearAllMocks()
    })

    it('maps each entry to its pool and reports the ledger the read was served at', async () => {
        const entries = [
            {key: keys[0], xdr: 'xdr1', lastModifiedLedgerSeq: 12},
            {key: keys[1], xdr: 'xdr2', lastModifiedLedgerSeq: 99}
        ]
        invokeRpcMethod.mockResolvedValueOnce({entries, latestLedger: 100})
        const {instances, servedLedger} = await connector.loadPoolSnapshot(contracts)
        expect(servedLedger).toBe(100)
        expect(instances.get(contracts[0])).toMatchObject(entries[0])
        expect(instances.get(contracts[1])).toMatchObject(entries[1])
    })

    it('keeps a pool last modified long ago and one whose modification ledger is missing', async () => {
        //the served ledger dates the read; an entry's own lastModifiedLedgerSeq plays no part
        const entries = [
            {key: keys[0], xdr: 'untouched-for-days', lastModifiedLedgerSeq: 3},
            {key: keys[1], xdr: 'no-modification-ledger'}
        ]
        invokeRpcMethod.mockResolvedValueOnce({entries, latestLedger: 100})
        const {instances} = await connector.loadPoolSnapshot(contracts)
        expect([...instances.values()].map(e => e.xdr)).toEqual(['untouched-for-days', 'no-modification-ledger'])
    })

    it('discards a read with no usable served ledger', async () => {
        invokeRpcMethod.mockResolvedValueOnce({entries: []})
        expect(await connector.loadPoolSnapshot(contracts)).toBeNull()
    })

    it('makes one request and returns null when it fails', async () => {
        invokeRpcMethod.mockRejectedValueOnce(new Error('rpc down'))
        expect(await connector.loadPoolSnapshot(contracts)).toBeNull()
        expect(invokeRpcMethod).toHaveBeenCalledTimes(1)
    })
})

describe('RpcConnector.loadPoolSnapshot with tick entries', () => {
    const {StrKey} = require('@stellar/stellar-sdk')
    let connector
    const poolIds = n => Array.from({length: n}, (_, i) => StrKey.encodeContract(Buffer.alloc(32, i + 1)))
    const bandOf = (pool, count) => ({keys: Array.from({length: count}, (_, j) => `band-${pool}-${j}`), bandTick: 10, spacings: 5})
    //answers every requested key with an entry; band keys come back archived (liveUntilLedgerSeq 0)
    const serve = (ledgers) => {
        let call = 0
        invokeRpcMethod.mockImplementation((urls, method, params) => {
            const ledger = ledgers[call++]
            if (ledger instanceof Error)
                return Promise.reject(ledger)
            return Promise.resolve({
                latestLedger: ledger,
                entries: params.keys.map(key => ({key, xdr: `x:${key}`, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: key.startsWith('band-') ? 0 : 900}))
            })
        })
    }

    beforeEach(() => {
        connector = new RpcConnector(['http://rpc-url'], 'testnet')
        jest.clearAllMocks()
        invokeRpcMethod.mockReset()
    })

    it('the band data of a pool keeps maxPercent', async () => {
        const [pool, other] = poolIds(2)
        serve([500])
        const result = await connector.loadPoolSnapshot([pool, other], new Map([[pool, {...bandOf(pool, 4), maxPercent: 3}]]))
        expect(result.instances.get(pool).band).toMatchObject({bandTick: 10, spacings: 5, maxPercent: 3})
        //a pool read without band keys is not counted by a band: its band data does not change
        expect(result.instances.get(other).band).toEqual({keys: [], bandTick: null, spacings: 8, entries: new Map(), servedLedger: 500})
    })

    it('keeps the keys of a pool in one request and sends the requests in parallel', async () => {
        const pools = poolIds(95)
        const bandKeys = new Map(pools.slice(0, 21).map(p => [p, bandOf(p, 8)]))
        //the answer arrives only when both requests are out
        let release
        const gate = new Promise(resolve => release = resolve)
        let calls = 0
        invokeRpcMethod.mockImplementation(async (urls, method, params) => {
            if (++calls === 2)
                release()
            await gate
            return {latestLedger: 500, entries: params.keys.map(key => ({key, xdr: `x:${key}`, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: key.startsWith('band-') ? 0 : 900}))}
        })
        const result = await connector.loadPoolSnapshot(pools, bandKeys)
        expect(invokeRpcMethod).toHaveBeenCalledTimes(2)
        const sent = invokeRpcMethod.mock.calls.map(c => c[2].keys)
        expect(sent[0]).toHaveLength(200)
        expect(sent[1]).toHaveLength(63)
        //no request holds part of a pool's keys
        for (const pool of bandKeys.keys()) {
            const keys = bandKeys.get(pool).keys
            const holders = sent.filter(request => keys.some(k => request.includes(k)))
            expect(holders).toHaveLength(1)
            expect(keys.every(k => holders[0].includes(k))).toBe(true)
        }
        expect(result.servedLedger).toBe(500)
        expect(result.droppedPools).toBe(0)
        expect(result.instances.size).toBe(95)
        const banded = result.instances.get(pools[0])
        expect(banded.band.bandTick).toBe(10)
        expect(banded.band.spacings).toBe(5)
        expect(banded.band.servedLedger).toBe(500)
        expect(banded.band.keys).toEqual(bandKeys.get(pools[0]).keys)
        expect([...banded.band.entries.keys()]).toEqual(bandKeys.get(pools[0]).keys)
        expect(banded.band.entries.get('band-' + pools[0] + '-0')).toBe('x:band-' + pools[0] + '-0')
        //every instance carries a band: pools without band keys have none to read, with the spacings of the read
        expect(result.instances.get(pools[50]).band).toEqual({keys: [], bandTick: null, spacings: 8, entries: new Map(), servedLedger: 500})
    })

    it('gives pools without band keys the spacings it was asked for', async () => {
        const pools = poolIds(1)
        serve([500])
        const result = await connector.loadPoolSnapshot(pools, new Map(), 3)
        expect(result.instances.get(pools[0]).band).toMatchObject({keys: [], bandTick: null, spacings: 3, servedLedger: 500})
    })

    it('starts the next request with a pool that does not fit into the keys left', async () => {
        const pools = poolIds(3)
        //pool 0 has 190 keys, so 10 are left; pool 1 has 17 keys and starts request 2, pool 2 (one key) follows it
        const bandKeys = new Map([[pools[0], bandOf(pools[0], 189)], [pools[1], bandOf(pools[1], 16)]])
        serve([500, 500])
        const result = await connector.loadPoolSnapshot(pools, bandKeys)
        const sent = invokeRpcMethod.mock.calls.map(c => c[2].keys)
        expect(sent.map(k => k.length)).toEqual([190, 18])
        expect(sent[1].filter(k => k.startsWith('band-'))).toHaveLength(16)
        expect(result.instances.size).toBe(3)
    })

    it('drops the pools of a request served at another ledger and keeps the others', async () => {
        const pools = poolIds(3)
        const bandKeys = new Map([[pools[0], bandOf(pools[0], 198)], [pools[1], bandOf(pools[1], 198)], [pools[2], bandOf(pools[2], 198)]])
        serve([500, 501, 500])
        const result = await connector.loadPoolSnapshot(pools, bandKeys)
        expect(result.servedLedger).toBe(500)
        expect([...result.instances.keys()]).toEqual([pools[0], pools[2]])
        expect(result.droppedPools).toBe(1)
        expect(console.debug).toHaveBeenCalledWith(expect.objectContaining({msg: 'Pool read: requests served at another ledger were dropped', expectedLedger: 500, servedLedgers: [500, 501, 500], droppedPools: 1}))
    })

    it('drops a request served at a lagging ledger', async () => {
        const pools = poolIds(2)
        const bandKeys = new Map([[pools[0], bandOf(pools[0], 198)], [pools[1], bandOf(pools[1], 198)]])
        serve([500, 499])
        const result = await connector.loadPoolSnapshot(pools, bandKeys)
        expect([...result.instances.keys()]).toEqual([pools[0]])
        expect(result.droppedPools).toBe(1)
    })

    it('expects the ledger of request 1: later requests at another ledger are all dropped', async () => {
        const pools = poolIds(3)
        const bandKeys = new Map(pools.map(p => [p, bandOf(p, 198)]))
        serve([500, 501, 501])
        const result = await connector.loadPoolSnapshot(pools, bandKeys)
        expect([...result.instances.keys()]).toEqual([pools[0]])
        expect(result.servedLedger).toBe(500)
        expect(result.droppedPools).toBe(2)
    })

    it('fails the read when a request rejects', async () => {
        const pools = poolIds(2)
        const bandKeys = new Map(pools.map(p => [p, bandOf(p, 198)]))
        serve([500, new Error('rpc down')])
        expect(await connector.loadPoolSnapshot(pools, bandKeys)).toBeNull()
    })
})

describe('RpcConnector.loadPoolSnapshot read through the band', () => {
    const {xdr, Address} = require('@stellar/stellar-sdk')
    const {buildSushiPoolInstance, buildSushiTickEntry, FIXTURE_POOL} = require('./helpers/sushi-fixture')
    const {readConcentratedState, getBandKeys, bandReserves} = require('../src/pools/concentrated/pool-storage')
    const {DEFAULT_BAND_SETTINGS, bandAmounts} = require('../src/pools/concentrated/band')
    const {getSqrtRatioAtTick} = require('../src/pools/concentrated/tick-math')

    it('the entries the RPC answers give the band amounts of their nets', async () => {
        invokeRpcMethod.mockReset()
        const tick = -16200
        const spacing = 10
        const sqrtPriceX96 = getSqrtRatioAtTick(tick) + 12345n
        const instance = buildSushiPoolInstance({tick, tickSpacing: spacing, liquidity: 94196680n, sqrtPriceX96})
        const state = readConcentratedState(instance)
        const keys = getBandKeys(FIXTURE_POOL, 'sushi', tick, spacing, DEFAULT_BAND_SETTINGS)
        const lower = Math.floor(tick / spacing) * spacing
        const nets = new Map([[lower + 2 * spacing, 400000n], [lower - spacing, -250000n]])
        const tickKey = t => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
            contract: new Address(FIXTURE_POOL).toScAddress(),
            key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Tick'), xdr.ScVal.scvI32(t)]),
            durability: xdr.ContractDataDurability.persistent
        })).toXdr('base64')
        const answers = new Map([...nets].map(([t, n]) => [tickKey(t), buildSushiTickEntry(t, n)]))
        const instanceKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
            contract: new Address(FIXTURE_POOL).toScAddress(),
            key: xdr.ScVal.scvLedgerKeyContractInstance(),
            durability: xdr.ContractDataDurability.persistent
        })).toXdr('base64')
        answers.set(instanceKey, instance)
        invokeRpcMethod.mockImplementation((urls, method, params) => Promise.resolve({
            latestLedger: 900,
            entries: params.keys.filter(key => answers.has(key)).map(key => ({key, xdr: answers.get(key), lastModifiedLedgerSeq: 5}))
        }))
        const connector = new RpcConnector(['http://rpc-url'], 'testnet')
        const result = await connector.loadPoolSnapshot([FIXTURE_POOL], new Map([[FIXTURE_POOL, {keys, bandTick: tick, spacings: 5}]]))
        expect(result.servedLedger).toBe(900)
        const read = result.instances.get(FIXTURE_POOL)
        const reserves = bandReserves(FIXTURE_POOL, read.xdr, read.band, [7, 7])
        const expected = bandAmounts({...state, nets, spacings: 5})
        expect(reserves.amounts).toEqual([expected.counted0, expected.counted1])
        expect(reserves.offered).toEqual([expected.amount0, expected.amount1])
        //the nets were used: without them the amounts differ
        expect(expected.amount0).not.toBe(bandAmounts({...state, nets: new Map(), spacings: 5}).amount0)
    })
})

describe('RpcConnector', () => {

    describe('RpcConnector.generateLedgerRanges', () => {
        let connector

        beforeEach(() => {
            connector = new RpcConnector(['http://rpc-url'])
            jest.clearAllMocks()
        })

        it('should split into rangeLimit ranges', async () => {
            connector.getLedgerInfo = jest.fn().mockResolvedValue({
                secondsPerLedger: 5,
                latestLedger: 1000
            })
            //firstLedgerToLoad = 1000 - ceil(50/5)*2 = 980, rangeSize=ceil(20/2)=10
            //range0=[980,989], range1=[990,999]
            const ranges = await connector.generateLedgerRanges(900, 50, 2, 2)
            expect(ranges).toHaveLength(2)
            expect(ranges[0]).toEqual({from: 980, to: 989})
            expect(ranges[1]).toEqual({from: 990, to: 999})
        })

        it('should split into rangeLimit ranges for larger data sets', async () => {
            connector.getLedgerInfo = jest.fn().mockResolvedValue({
                secondsPerLedger: 5,
                latestLedger: 1000
            })
            //firstLedgerToLoad = 1000 - ceil(600/5)*2 = 760, rangeSize=ceil(240/3)=80
            //range0=[760,839], range1=[840,919], range2=[920,999]
            const ranges = await connector.generateLedgerRanges(0, 600, 2, 3)
            expect(ranges).toHaveLength(3)
            expect(ranges[0]).toEqual({from: 760, to: 839})
            expect(ranges[1]).toEqual({from: 840, to: 919})
            expect(ranges[2]).toEqual({from: 920, to: 999})
        })

        it('should filter out invalid ranges when data is sparse', async () => {
            connector.getLedgerInfo = jest.fn().mockResolvedValue({
                secondsPerLedger: 10,
                latestLedger: 100
            })
            //firstLedgerToLoad = 100 - ceil(20/10)*2 = 96, rangeSize=ceil(4/3)=2
            //range0=[96,97], range1=[98,99], range2=[100,99] → invalid, filtered out
            const ranges = await connector.generateLedgerRanges(10, 20, 2, 3)
            expect(ranges).toHaveLength(2)
            expect(ranges[0]).toEqual({from: 96, to: 97})
            expect(ranges[1]).toEqual({from: 98, to: 99})
        })
    })

    describe('RpcConnector.getTransaction', () => {
        let connector

        beforeEach(() => {
            connector = new RpcConnector(['http://rpc-url'])
            jest.clearAllMocks()
        })

        it('should throw error if hash is not provided', async () => {
            await expect(connector.getTransaction()).rejects.toThrow('Transaction hash is required')
        })

        it('should call invokeRpcMethod with correct params', async () => {
            invokeRpcMethod.mockResolvedValueOnce({foo: 'bar'})
            const hash = 'abc123'
            const result = await connector.getTransaction(hash)
            expect(invokeRpcMethod).toHaveBeenCalledWith(['http://rpc-url'], 'getTransaction', {hash}, undefined)
            expect(result).toEqual({foo: 'bar'})
        })
    })

    describe('RpcConnector.fetchTransactions', () => {
        let connector

        beforeEach(() => {
            connector = new RpcConnector(['http://rpc-url'])
            jest.clearAllMocks()
        })

        it('should process only successful transactions within range', async () => {
            const mockTxs = [
                {ledger: 5, status: 'SUCCESS', id: 1},
                {ledger: 6, status: 'FAILED', id: 2},
                {ledger: 7, status: 'SUCCESS', id: 3},
                {ledger: 8, status: 'SUCCESS', id: 4}
            ]
            invokeRpcMethod.mockResolvedValueOnce({transactions: mockTxs, cursor: null})
            const cb = jest.fn()
            await connector.fetchTransactions(5, 8, cb)
            expect(cb).toHaveBeenCalledTimes(3)
            expect(cb).toHaveBeenCalledWith(mockTxs[0])
            expect(cb).toHaveBeenCalledWith(mockTxs[2])
            expect(cb).toHaveBeenCalledWith(mockTxs[3])
        })

        it('should stop processing when ledger exceeds upper bound', async () => {
            const mockTxs = [
                {ledger: 5, status: 'SUCCESS', id: 1},
                {ledger: 9, status: 'SUCCESS', id: 2}
            ]
            invokeRpcMethod.mockResolvedValueOnce({transactions: mockTxs, cursor: null})
            const cb = jest.fn()
            await connector.fetchTransactions(5, 8, cb)
            expect(cb).toHaveBeenCalledTimes(1)
            expect(cb).toHaveBeenCalledWith(mockTxs[0])
        })

        it('should handle paginated transactions', async () => {
            const txsPage1 = [
                {ledger: 5, status: 'SUCCESS', id: 1}
            ]
            const txsPage2 = [
                {ledger: 6, status: 'SUCCESS', id: 2}
            ]
            invokeRpcMethod
                .mockResolvedValueOnce({transactions: txsPage1, cursor: 'next'})
                .mockResolvedValueOnce({transactions: txsPage2, cursor: null})
            const cb = jest.fn()
            await connector.fetchTransactions(5, 6, cb)
            expect(cb).toHaveBeenCalledTimes(2)
            expect(cb).toHaveBeenCalledWith(txsPage1[0])
            expect(cb).toHaveBeenCalledWith(txsPage2[0])
        })

        it('should not call callback if no transactions', async () => {
            invokeRpcMethod.mockResolvedValueOnce({transactions: [], cursor: null})
            const cb = jest.fn()
            await connector.fetchTransactions(1, 2, cb)
            expect(cb).not.toHaveBeenCalled()
        })
    })
})