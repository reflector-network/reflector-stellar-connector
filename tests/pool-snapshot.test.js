/*eslint-disable no-undef */
const {StrKey} = require('@stellar/stellar-sdk')
const {takePoolSnapshot, SnapshotFailure} = require('../src/pool-snapshot')
const {readConcentratedState} = require('../src/pools/concentrated/pool-storage')

jest.mock('../src/pools/concentrated/pool-storage', () => ({
    ...jest.requireActual('../src/pools/concentrated/pool-storage'),
    readConcentratedState: jest.fn(() => null)
}))

console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

const T = 1790511060 //period boundary, unix seconds
const CONTRACTS = ['pool-a', 'pool-b']

/**
 * @param {number} latestLedger - ledger sequence
 * @param {number} secondsFromBoundary - its close time relative to T
 * @returns {{latestLedger: number, latestLedgerCloseTime: number}}
 */
function info(latestLedger, secondsFromBoundary) {
    return {latestLedger, latestLedgerCloseTime: T + secondsFromBoundary}
}

/**
 * A scripted RPC. Each getLedgerInfo call takes the next item of `infos` (the last one repeats); an Error item rejects.
 * Each loadPoolSnapshot call takes the next item of `reads`: `{servedLedger}`, `null` (a discarded read) or an Error.
 * Once `reads` is used up, a read is served at the ledger the latest info reported.
 * @param {Array<object|Error>} infos - ledger info answers
 * @param {Array<object|null|Error>} [reads] - pool read answers
 * @returns {object}
 */
function scriptedRpc(infos, reads = []) {
    let infoIndex = 0
    let readIndex = 0
    let lastLedger = 0
    return {
        network: 'test',
        getLedgerInfo: jest.fn(() => {
            const next = infos[Math.min(infoIndex++, infos.length - 1)]
            if (next instanceof Error)
                return Promise.reject(next)
            lastLedger = next.latestLedger
            return Promise.resolve(next)
        }),
        loadPoolSnapshot: jest.fn(() => {
            const next = readIndex < reads.length ? reads[readIndex++] : {servedLedger: lastLedger}
            if (next instanceof Error)
                return Promise.reject(next)
            if (next === null)
                return Promise.resolve(null)
            return Promise.resolve({servedLedger: next.servedLedger, instances: new Map([['pool-a', {xdr: `a@${next.servedLedger}`}]])})
        })
    }
}

/**
 * Run one tick on a clock that moves only when the tick waits, so it runs instantly and its deadline is exact
 * @param {object} rpc - scripted RPC
 * @param {object} [options] - test configuration
 * @returns {Promise<object>}
 */
function run(rpc, {
    contracts = CONTRACTS, startAt = T * 1000 - 5000, deadline = T * 1000 + 10000, isCancelled, keptTicks, bandSettings
} = {}) {
    let clock = startAt
    return takePoolSnapshot({
        rpcConnector: rpc,
        contracts,
        boundary: T,
        deadline,
        isCancelled,
        keptTicks,
        bandSettings,
        now: () => clock,
        wait: ms => {
            clock += ms
            return Promise.resolve()
        }
    })
}

describe('takePoolSnapshot', () => {
    beforeEach(() => jest.clearAllMocks())

    test('keeps the read at the last ledger of the period once the next ledger closes after the boundary', async () => {
        const rpc = scriptedRpc([info(100, -8), info(101, -3), info(102, 2)])
        const result = await run(rpc)
        expect(result.servedLedger).toBe(101)
        expect(result.instances.get('pool-a')).toEqual({xdr: 'a@101'})
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(2)
    })

    test('a ledger closing exactly at the boundary belongs to the next period, as its trades do', async () => {
        const rpc = scriptedRpc([info(100, -3), info(101, 0)])
        const result = await run(rpc)
        expect(result.servedLedger).toBe(100)
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(1)
    })

    test('a ledger of the period that was never read leaves no snapshot', async () => {
        const rpc = scriptedRpc([info(100, -3), info(102, 2)])
        expect(await run(rpc)).toMatchObject({failure: SnapshotFailure.ledgerGap})
    })

    test('a tick that starts after the boundary has no proven read', async () => {
        const rpc = scriptedRpc([info(102, 2)])
        expect(await run(rpc)).toMatchObject({failure: SnapshotFailure.noProvenRead})
        expect(rpc.loadPoolSnapshot).not.toHaveBeenCalled()
    })

    test('a read served ahead of the ledger info is proven by a later answer', async () => {
        const rpc = scriptedRpc([info(100, -8), info(101, -3), info(102, 2)], [{servedLedger: 101}])
        const result = await run(rpc)
        expect(result.servedLedger).toBe(101)
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(1)
    })

    test('a read ahead of every answer inside the period is not proven', async () => {
        const rpc = scriptedRpc([info(100, -3), info(101, 2)], [{servedLedger: 101}])
        expect(await run(rpc)).toMatchObject({failure: SnapshotFailure.noProvenRead})
    })

    test('a discarded read is read again at the same ledger', async () => {
        const rpc = scriptedRpc([info(101, -3), info(101, -3), info(102, 2)], [null])
        expect((await run(rpc)).servedLedger).toBe(101)
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(2)
    })

    test('a failed read is retried on the next poll', async () => {
        const rpc = scriptedRpc([info(101, -3), info(101, -3), info(102, 2)], [new Error('rpc down')])
        expect((await run(rpc)).servedLedger).toBe(101)
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(2)
    })

    test('an empty pool set needs only a ledger past the boundary', async () => {
        const rpc = scriptedRpc([info(101, -3), info(102, 2)])
        const result = await run(rpc, {contracts: []})
        expect(result.servedLedger).toBeNull()
        expect(result.instances.size).toBe(0)
        expect(rpc.loadPoolSnapshot).not.toHaveBeenCalled()
    })

    test('no ledger past the boundary by the deadline leaves no snapshot', async () => {
        const rpc = scriptedRpc([info(101, -3)])
        expect(await run(rpc)).toMatchObject({failure: SnapshotFailure.noLedgerPastBoundary})
    })

    test('a cancelled tick stops before asking anything', async () => {
        const rpc = scriptedRpc([info(101, -3)])
        expect(await run(rpc, {isCancelled: () => true})).toMatchObject({failure: SnapshotFailure.cancelled})
        expect(rpc.getLedgerInfo).not.toHaveBeenCalled()
    })

    test('unusable or failed ledger info is skipped', async () => {
        const rpc = scriptedRpc([{latestLedger: 'x', latestLedgerCloseTime: 'y'}, new Error('down'), info(101, -3), info(102, 2)])
        expect((await run(rpc)).servedLedger).toBe(101)
    })

    //Review Focus
    test('close times sent as strings are compared as numbers', async () => {
        const asStrings = [info(101, -3), info(102, 2)].map(i => ({
            latestLedger: i.latestLedger,
            latestLedgerCloseTime: String(i.latestLedgerCloseTime)
        }))
        expect((await run(scriptedRpc(asStrings))).servedLedger).toBe(101)
    })

    test('a tick that starts after its own deadline makes no request', async () => {
        const rpc = scriptedRpc([info(101, -3), info(102, 2)])
        const deadline = T * 1000 + 10000
        expect(await run(rpc, {startAt: deadline, deadline})).toMatchObject({failure: SnapshotFailure.noLedgerPastBoundary})
        expect(rpc.getLedgerInfo).not.toHaveBeenCalled()
    })

    test('an answer from a lagging RPC does not lower the highest ledger', async () => {
        const rpc = scriptedRpc([info(101, -3), info(100, -8), info(102, 2)])
        expect((await run(rpc)).servedLedger).toBe(101)
        expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(1)
    })

    describe('kept ticks', () => {
        const poolA = StrKey.encodeContract(Buffer.alloc(32, 1))
        const poolB = StrKey.encodeContract(Buffer.alloc(32, 2))
        const state = tick => ({layout: 'sushi', tick, spacing: 10, liquidity: 1n, sqrtPriceX96: 1n})

        //an RPC that serves the pools at the ledger of the last info and returns the instance xdr 'tick:<n>'
        function bandRpc(tickOf) {
            const rpc = scriptedRpc([info(101, -8), info(102, -3), info(103, 2)])
            rpc.loadPoolSnapshot = jest.fn((contracts) => Promise.resolve({
                servedLedger: 100 + rpc.loadPoolSnapshot.mock.calls.length,
                instances: new Map(contracts.map(c => [c, {xdr: `tick:${tickOf(c)}`}]))
            }))
            return rpc
        }

        beforeEach(() => {
            readConcentratedState.mockReset()
            readConcentratedState.mockImplementation(x => x.startsWith('tick:') ? state(Number(x.slice(5))) : null)
        })

        test('the first read of a contract with nothing kept sends no band keys; the next one sends the 16 keys around the kept tick', async () => {
            const rpc = bandRpc(() => 125)
            const keptTicks = new Map()
            await run(rpc, {contracts: [poolA], keptTicks})
            expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(2)
            expect(rpc.loadPoolSnapshot.mock.calls[0][1].size).toBe(0)
            const bands = rpc.loadPoolSnapshot.mock.calls[1][1]
            expect(bands.get(poolA).keys).toHaveLength(16)
            expect(bands.get(poolA)).toMatchObject({keptTick: 125, spacings: 5})
            expect(keptTicks.get(poolA)).toEqual({layout: 'sushi', tick: 125, spacing: 10})
        })

        test('other settings read 2 (N + M) keys', async () => {
            const rpc = bandRpc(() => 125)
            await run(rpc, {contracts: [poolA], keptTicks: new Map(), bandSettings: {spacings: 2, margin: 1}})
            const bands = rpc.loadPoolSnapshot.mock.calls[1][1]
            expect(bands.get(poolA).keys).toHaveLength(6)
            expect(bands.get(poolA).spacings).toBe(2)
        })

        test('a kept entry of a contract no longer read is deleted, and a pool that is not concentrated keeps none', async () => {
            readConcentratedState.mockImplementation(x => x === 'tick:7' ? state(7) : null)
            const classic = 'cd'.repeat(32)
            const rpc = bandRpc(c => c === poolA ? 7 : 8)
            const keptTicks = new Map([[poolB, {layout: 'sushi', tick: 1, spacing: 10}], [classic, {layout: 'sushi', tick: 1, spacing: 10}]])
            await run(rpc, {contracts: [poolA, classic], keptTicks})
            expect(keptTicks.has(poolB)).toBe(false)
            expect(keptTicks.has(poolA)).toBe(true)
            //the classic pool is read, but its instance is not concentrated: its kept entry goes
            expect(keptTicks.has(classic)).toBe(false)
        })
    })

    describe('partial reads', () => {
        //an RPC whose reads follow a script: each item is {servedLedger, droppedPools, pools: {id: data}}
        function partialRpc(infos, script) {
            const rpc = scriptedRpc(infos)
            let i = 0
            rpc.loadPoolSnapshot = jest.fn(() => {
                const item = script[Math.min(i++, script.length - 1)]
                return Promise.resolve({
                    servedLedger: item.servedLedger,
                    droppedPools: item.droppedPools || 0,
                    instances: new Map(Object.entries(item.pools).map(([id, xdr]) => [id, {xdr}]))
                })
            })
            return rpc
        }

        test('a read that dropped a pool is read again at the same ledger and the reads are merged', async () => {
            const rpc = partialRpc([info(101, -8), info(101, -8), info(102, 2)], [
                {servedLedger: 101, droppedPools: 1, pools: {'pool-a': 'a1'}},
                {servedLedger: 101, pools: {'pool-b': 'b1'}}
            ])
            const result = await run(rpc)
            expect(rpc.loadPoolSnapshot).toHaveBeenCalledTimes(2)
            expect(result.servedLedger).toBe(101)
            expect([...result.instances.keys()].sort()).toEqual(['pool-a', 'pool-b'])
        })

        test('two partial reads at one ledger with different pools give the union', async () => {
            const rpc = partialRpc([info(101, -8), info(101, -8), info(101, -8), info(102, 2)], [
                {servedLedger: 101, droppedPools: 1, pools: {'pool-a': 'a1'}},
                {servedLedger: 101, droppedPools: 1, pools: {'pool-b': 'b1'}},
                {servedLedger: 101, droppedPools: 1, pools: {'pool-c': 'c1'}}
            ])
            const result = await run(rpc, {contracts: ['pool-a', 'pool-b', 'pool-c']})
            expect([...result.instances.keys()].sort()).toEqual(['pool-a', 'pool-b', 'pool-c'])
        })

        test('a pool in both reads of one ledger takes the later read', async () => {
            const rpc = partialRpc([info(101, -8), info(101, -8), info(102, 2)], [
                {servedLedger: 101, droppedPools: 1, pools: {'pool-a': 'old', 'pool-b': 'b1'}},
                {servedLedger: 101, pools: {'pool-a': 'new'}}
            ])
            const result = await run(rpc)
            expect(result.instances.get('pool-a')).toEqual({xdr: 'new'})
            expect(result.instances.get('pool-b')).toEqual({xdr: 'b1'})
        })

        test('a read that keeps dropping a pool stops at the deadline', async () => {
            const rpc = partialRpc([info(101, -8)], [{servedLedger: 101, droppedPools: 1, pools: {'pool-a': 'a1'}}])
            const result = await run(rpc)
            expect(result).toMatchObject({failure: SnapshotFailure.noLedgerPastBoundary})
            expect(rpc.loadPoolSnapshot.mock.calls.length).toBeLessThan(40)
        })
    })

    describe('pools that cannot give band keys', () => {
        const poolA = StrKey.encodeContract(Buffer.alloc(32, 1))
        const poolB = StrKey.encodeContract(Buffer.alloc(32, 2))
        const classic = 'ab'.repeat(32)

        test('a malformed kept entry does not stop the read of the other pools', async () => {
            readConcentratedState.mockReset()
            readConcentratedState.mockImplementation(() => null)
            const rpc = scriptedRpc([info(101, -8), info(102, 2)])
            let sent = null
            let keptAtCall = null
            const keptTicks = new Map([
                [poolA, {layout: 'sushi', tick: 5, spacing: 2 ** 30}],
                [poolB, {layout: 'sushi', tick: 5, spacing: 10}],
                [classic, {layout: 'sushi', tick: 2147483647, spacing: 10}]
            ])
            rpc.loadPoolSnapshot = jest.fn((contracts, bands) => {
                sent = bands
                keptAtCall = new Set(keptTicks.keys())
                return Promise.resolve({servedLedger: 101, droppedPools: 0, instances: new Map([[poolB, {xdr: 'x'}]])})
            })
            const result = await run(rpc, {contracts: [poolA, poolB, classic], keptTicks})
            expect(result.servedLedger).toBe(101)
            expect([...sent.keys()]).toEqual([poolB])
            expect(keptAtCall.has(poolA)).toBe(false)
            expect(keptAtCall.has(classic)).toBe(false)
            expect(keptAtCall.has(poolB)).toBe(true)
        })

        test('the band settings are passed to the read for the pools without band keys', async () => {
            const rpc = scriptedRpc([info(101, -8), info(102, 2)])
            await run(rpc, {contracts: [poolA], keptTicks: new Map(), bandSettings: {spacings: 2, margin: 1}})
            expect(rpc.loadPoolSnapshot.mock.calls[0][2]).toBe(2)
        })
    })

    test('a malformed instance keeps no tick and does not stop the others', async () => {
        const poolA = StrKey.encodeContract(Buffer.alloc(32, 1))
        const poolB = StrKey.encodeContract(Buffer.alloc(32, 2))
        readConcentratedState.mockReset()
        readConcentratedState.mockImplementation(x => {
            if (x === 'bad')
                throw new Error('unexpected shape')
            return {layout: 'sushi', tick: 5, spacing: 10, liquidity: 1n, sqrtPriceX96: 1n}
        })
        const rpc = scriptedRpc([info(101, -8), info(102, 2)])
        rpc.loadPoolSnapshot = jest.fn(() => Promise.resolve({servedLedger: 101, droppedPools: 0,
            instances: new Map([[poolA, {xdr: 'bad'}], [poolB, {xdr: 'good'}]])}))
        const keptTicks = new Map([[poolA, {layout: 'sushi', tick: 1, spacing: 10}]])
        const result = await run(rpc, {contracts: [poolA, poolB], keptTicks})
        expect(result.servedLedger).toBe(101)
        expect(keptTicks.has(poolA)).toBe(false)
        expect(keptTicks.get(poolB)).toEqual({layout: 'sushi', tick: 5, spacing: 10})
    })
})
