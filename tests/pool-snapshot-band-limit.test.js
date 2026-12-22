/*eslint-disable no-undef */
const {xdr, Address, StrKey} = require('@stellar/stellar-sdk')
const RpcConnector = require('../src/rpc-connector')
const {takePoolSnapshot} = require('../src/pool-snapshot')
const {bandReserves} = require('../src/pools/concentrated/pool-storage')
const {resolveBandSettings} = require('../src/pools/concentrated/band')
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
const spacing = 60
const tick = -646
const pool = StrKey.encodeContract(Buffer.alloc(32, 1))
const instanceKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(pool).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent
})).toXdr('base64')
const instance = buildSushiPoolInstance({
    tick, tickSpacing: spacing, sqrtPriceX96: getSqrtRatioAtTick(tick) + 12345n, liquidity: 73454788806576n
})

/**
 * Take the snapshot of one period from a chain of two ledgers, the second closing at the boundary, through the real
 * RPC connector, and count the pool from what the snapshot holds. Only the RPC answers are made up
 * @param {object} [bandSettings] - band settings of the call; none takes the defaults of the snapshot
 * @returns {Promise<object|null>} what bandReserves gives for the pool
 */
async function countFromSnapshot(bandSettings) {
    let clock = T * 1000 - 5000
    const ledgers = [{seq: 100, at: -6}, {seq: 101, at: 0}]
    invokeRpcMethod.mockReset()
    invokeRpcMethod.mockImplementation((urls, method, params) => {
        clock += 100
        const ledger = ledgers.filter(l => (T + l.at) * 1000 <= clock).pop()
        if (method === 'getTransaction') {
            const closeTime = T + ledger.at
            return Promise.resolve({latestLedger: ledger.seq, latestLedgerCloseTime: closeTime, oldestLedger: 1, oldestLedgerCloseTime: 1})
        }
        const entries = params.keys.filter(key => key === instanceKey).map(key => ({key, xdr: instance, lastModifiedLedgerSeq: 1}))
        return Promise.resolve({latestLedger: ledger.seq, entries})
    })
    const result = await takePoolSnapshot({
        rpcConnector: new RpcConnector(['http://rpc-url'], 'testnet'),
        contracts: [pool],
        boundary: T,
        deadline: T * 1000 + 10000,
        now: () => clock,
        wait: ms => {
            clock += ms
            return Promise.resolve()
        },
        ...(bandSettings ? {bandSettings} : {})
    })
    const {xdr: read, band} = result.instances.get(pool)
    return bandReserves(pool, read, band, [7, 7])
}

describe('the limit of the band on the whole read, from the settings to the count', () => {
    beforeEach(() => jest.clearAllMocks())

    test('with the default settings a pool of tick spacing 60 is counted 295 ticks up and 304 down', async () => {
        const counted = await countFromSnapshot()
        expect([counted.lowerTick, counted.upperTick]).toEqual([tick - 304, tick + 295])
    })

    test('the settings of a call set the limit', async () => {
        const counted = await countFromSnapshot(resolveBandSettings({maxPercent: 1}))
        expect([counted.lowerTick, counted.upperTick]).toEqual([tick - 100, tick + 99])
    })
})
