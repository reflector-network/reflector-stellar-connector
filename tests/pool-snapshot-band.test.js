/*eslint-disable no-undef */
const {xdr, Address, StrKey} = require('@stellar/stellar-sdk')
const RpcConnector = require('../src/rpc-connector')
const {takePoolSnapshot} = require('../src/pool-snapshot')
const {bandReserves} = require('../src/pools/concentrated/pool-storage')
const {getSqrtRatioAtTick} = require('../src/pools/concentrated/tick-math')
const {invokeRpcMethod} = require('../src/utils')
const {buildSushiPoolInstance} = require('./helpers/sushi-fixture')

jest.mock('../src/utils', () => ({
    ...jest.requireActual('../src/utils'),
    invokeRpcMethod: jest.fn()
}))

console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

const T = 1790511060 //period boundary, unix seconds
const spacing = 10
const concentrated = StrKey.encodeContract(Buffer.alloc(32, 1))
const concentrated2 = StrKey.encodeContract(Buffer.alloc(32, 2))
const plain = StrKey.encodeContract(Buffer.alloc(32, 3))

function instanceKey(contract) {
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent
    })).toXdr('base64')
}

function instanceAt(tick) {
    return buildSushiPoolInstance({tick, tickSpacing: spacing, sqrtPriceX96: getSqrtRatioAtTick(tick) + 12345n, liquidity: 73454788806576n})
}

/**
 * A chain behind an RPC that serves only its current state. Time moves when the tick waits and by `latency` with every
 * request, so a ledger can close between two requests
 * @param {{seq: number, at: number, ticks: Object<string, number>}[]} ledgers - ledgers with their close time, seconds
 * from T, and the tick of each concentrated pool
 * @param {{latency: number, fail: function(string[], number): boolean}} [options] - ms per request; which entry requests fail
 * @returns {object}
 */
function chain(ledgers, {latency = 100, fail = () => false} = {}) {
    const keyOwner = new Map([concentrated, concentrated2, plain].map(c => [instanceKey(c), c]))
    const sim = {clock: 0, entryRequests: []}
    const current = () => ledgers.filter(l => (T + l.at) * 1000 <= sim.clock).pop()
    invokeRpcMethod.mockReset()
    invokeRpcMethod.mockImplementation((urls, method, params) => {
        sim.clock += latency
        const ledger = current()
        if (method === 'getTransaction')
            return Promise.resolve({
                latestLedger: ledger.seq,
                latestLedgerCloseTime: T + ledger.at,
                oldestLedger: 1,
                oldestLedgerCloseTime: 1
            })
        //the contracts whose instance is asked for; every other key is a tick key
        const asked = params.keys.filter(k => keyOwner.has(k)).map(k => keyOwner.get(k))
        sim.entryRequests.push({ledger: ledger.seq, asked, tickKeys: params.keys.length - asked.length})
        if (fail(params.keys, sim.entryRequests.length))
            return Promise.reject(new Error('rpc down'))
        const entries = params.keys.filter(k => keyOwner.has(k)).map(key => {
            const tick = ledger.ticks[keyOwner.get(key)]
            return {key, xdr: tick === undefined ? 'not concentrated' : instanceAt(tick), lastModifiedLedgerSeq: ledger.seq}
        })
        return Promise.resolve({latestLedger: ledger.seq, entries})
    })
    const rpcConnector = new RpcConnector(['http://rpc-url'], 'testnet')
    sim.snapshot = ({contracts = [concentrated], period = 0, plainPools = new Set()} = {}) => {
        const boundary = T + period * 60
        sim.clock = boundary * 1000 - 5000
        return takePoolSnapshot({
            rpcConnector,
            contracts,
            boundary,
            deadline: boundary * 1000 + 10000,
            plainPools,
            now: () => sim.clock,
            wait: ms => {
                sim.clock += ms
                return Promise.resolve()
            }
        })
    }
    return sim
}

//what the provider prices the pool with; null when the pool is left out
function priced(result, contract = concentrated) {
    const {xdr: instance, band} = result.instances.get(contract)
    return bandReserves(contract, instance, band, [7, 7])
}

describe('takePoolSnapshot with concentrated pools', () => {
    beforeEach(() => jest.clearAllMocks())

    test('the band follows the current tick of every ledger, whatever tick an earlier read had', async () => {
        const ledgers = []
        for (let i = 0; i < 40; i++)
            ledgers.push({seq: 100 + i, at: -8 + i * 5, ticks: {[concentrated]: i % 2 ? 1000 : 0}})
        const sim = chain(ledgers)
        const plainPools = new Set()
        for (let period = 0; period < 3; period++) {
            const result = await sim.snapshot({period, plainPools})
            const last = ledgers.filter(l => l.at < period * 60).pop()
            expect(result.servedLedger).toBe(last.seq)
            expect(priced(result)).toMatchObject({tick: last.ticks[concentrated]})
        }
    })

    test('the first read after a start covers the pool', async () => {
        //one ledger in the whole window, so the first read is the one that counts
        const sim = chain([{seq: 100, at: -6, ticks: {[concentrated]: 125}}, {seq: 101, at: 0, ticks: {[concentrated]: 125}}])
        const result = await sim.snapshot()
        expect(result.servedLedger).toBe(100)
        expect(priced(result)).toMatchObject({tick: 125})
    })

    test('a ledger that closes between the tick request and the pool read is read again when the band is not covered', async () => {
        //start at -5 s: info at -4.9, ticks at -4.8, ledger 101 closes at -4.75, pools at -4.7
        const sim = chain([
            {seq: 100, at: -9, ticks: {[concentrated]: 0}},
            {seq: 101, at: -4.75, ticks: {[concentrated]: 1000}},
            {seq: 102, at: 1, ticks: {[concentrated]: 1000}}
        ])
        const result = await sim.snapshot()
        expect(result.servedLedger).toBe(101)
        expect(priced(result)).toMatchObject({tick: 1000})
        //ticks at 100, pools at 101, then both again at 101; nothing after the band is covered
        expect(sim.entryRequests.map(r => r.ledger)).toEqual([100, 101, 101, 101])
    })

    test('ticks are asked only for the pools not known to be plain', async () => {
        const sim = chain([
            {seq: 100, at: -8, ticks: {[concentrated]: 0}},
            {seq: 101, at: -3, ticks: {[concentrated]: 0}},
            {seq: 102, at: 2, ticks: {[concentrated]: 0}}
        ])
        const classic = 'ab'.repeat(32)
        await sim.snapshot({contracts: [concentrated, plain, classic]})
        const tickRequests = sim.entryRequests.filter((r, i) => i % 2 === 0)
        expect(tickRequests.map(r => r.asked)).toEqual([[concentrated, plain], [concentrated]])
        const poolReads = sim.entryRequests.filter((r, i) => i % 2 === 1)
        expect(poolReads.map(r => r.asked)).toEqual([[concentrated, plain], [concentrated, plain]])
    })

    test('a set with no pool that can be concentrated sends no tick request', async () => {
        const sim = chain([{seq: 100, at: -8, ticks: {}}, {seq: 101, at: 0, ticks: {}}])
        await sim.snapshot({contracts: [plain], plainPools: new Set([plain])})
        expect(sim.entryRequests).toHaveLength(1)
    })

    test('a pool taken for plain that turns out concentrated is read again with its ticks', async () => {
        const sim = chain([{seq: 100, at: -8, ticks: {[concentrated]: 125}}, {seq: 101, at: 0, ticks: {[concentrated]: 125}}])
        const plainPools = new Set([concentrated])
        const result = await sim.snapshot({plainPools})
        expect(priced(result)).toMatchObject({tick: 125})
        expect(plainPools.has(concentrated)).toBe(false)
    })

    test('a failed tick request keeps the other pools of the read, and the next poll covers the concentrated one', async () => {
        const sim = chain([
            {seq: 100, at: -8, ticks: {[concentrated]: 125}},
            {seq: 101, at: 0, ticks: {[concentrated]: 125}}
        ], {fail: (keys, n) => n === 1})
        const result = await sim.snapshot({contracts: [concentrated, plain]})
        expect(result.servedLedger).toBe(100)
        expect(result.instances.has(plain)).toBe(true)
        expect(priced(result)).toMatchObject({tick: 125})
    })

    test('a covered pool is not replaced by an uncovered read of the same ledger', async () => {
        //the first read covers one pool and not the one taken for plain; every later tick request fails
        const sim = chain([
            {seq: 100, at: -8, ticks: {[concentrated]: 125, [concentrated2]: 125}},
            {seq: 101, at: 0, ticks: {[concentrated]: 125, [concentrated2]: 125}}
        ], {fail: (keys, n) => n > 2 && n % 2 === 1})
        const result = await sim.snapshot({contracts: [concentrated, concentrated2], plainPools: new Set([concentrated2])})
        expect(result.servedLedger).toBe(100)
        expect(priced(result)).toMatchObject({tick: 125})
        expect(priced(result, concentrated2)).toBeNull()
    })
})
