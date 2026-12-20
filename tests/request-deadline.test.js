/*eslint-disable no-undef */
const {invokeRpcMethod} = require('../src/utils')
const RpcConnector = require('../src/rpc-connector')
const {takePoolSnapshot, SnapshotFailure} = require('../src/pool-snapshot')
const {FIXTURE_POOL} = require('./helpers/sushi-fixture')

const second = 1000
const T = Date.parse('2026-01-05T12:00:00Z')
const hanging = 'https://hanging.test/rpc'
const working = 'https://working.test/rpc'

let requests

/**
 * The hanging url never answers: its request ends only when it is aborted
 */
function mockFetch() {
    requests = []
    global.fetch = jest.fn((url, {body, signal}) => {
        requests.push({url, method: JSON.parse(body).method, at: (Date.now() - T) / second})
        if (url === working)
            return Promise.resolve({ok: true, json: () => Promise.resolve({result: {latestLedger: 100}})})
        return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
    })
}

const originalFetch = global.fetch

beforeEach(() => {
    jest.useFakeTimers({now: T})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'debug').mockImplementation(() => {})
    mockFetch()
})

afterEach(() => {
    global.fetch = originalFetch
    jest.useRealTimers()
    jest.restoreAllMocks()
})

/**
 * @param {Promise<any>} promise - promise to follow
 * @returns {object} filled when the promise settles: the result or the error, and the seconds since T
 */
function follow(promise) {
    const outcome = {}
    promise.then(
        result => Object.assign(outcome, {result, at: (Date.now() - T) / second}),
        error => Object.assign(outcome, {error, at: (Date.now() - T) / second}))
    return outcome
}

describe('invokeRpcMethod with a deadline', () => {
    test('a request that is still running at the deadline is cancelled, and nothing is sent after it', async () => {
        const outcome = follow(invokeRpcMethod([hanging, 'https://hanging-2.test/rpc'], 'getHealth', undefined, {deadline: T + 4 * second}))
        await jest.advanceTimersByTimeAsync(120 * second)
        expect(outcome.error).toBeInstanceOf(Error)
        expect(outcome.at).toBe(4)
        expect(requests).toEqual([{url: hanging, method: 'getHealth', at: 0}])
    })

    test('before the deadline each url still has its own timeout and the next one is tried', async () => {
        const outcome = follow(invokeRpcMethod([hanging, working], 'getHealth', undefined, {deadline: T + 60 * second}))
        await jest.advanceTimersByTimeAsync(120 * second)
        expect(outcome).toEqual({result: {latestLedger: 100}, at: 15})
    })

    test('nothing is sent when the deadline has passed', async () => {
        const outcome = follow(invokeRpcMethod([working], 'getHealth', undefined, {deadline: T - 1}))
        await jest.advanceTimersByTimeAsync(second)
        expect(outcome.error).toBeInstanceOf(Error)
        expect(requests).toEqual([])
    })
})

describe('takePoolSnapshot with a request deadline', () => {
    const snapshot = urls => takePoolSnapshot({
        rpcConnector: new RpcConnector(urls, 'test'),
        contracts: [FIXTURE_POOL],
        boundary: T / second,
        deadline: T + 10 * second,
        requestDeadline: T + 14 * second
    })

    test('ends at the request deadline when the RPC does not answer', async () => {
        jest.setSystemTime(T - 5 * second)
        const outcome = follow(snapshot([hanging]))
        await jest.advanceTimersByTimeAsync(120 * second)
        expect(outcome.at).toBeLessThanOrEqual(14)
        expect(outcome.result).toMatchObject({failure: SnapshotFailure.noLedgerPastBoundary})
    })

    test('a pool read that does not answer ends at the request deadline as well', async () => {
        jest.setSystemTime(T - 2 * second)
        const answer = global.fetch.getMockImplementation()
        global.fetch.mockImplementation((url, options) => {
            if (JSON.parse(options.body).method !== 'getTransaction')
                return answer(hanging, options)
            return Promise.resolve({ok: true, json: () => Promise.resolve({result: {
                latestLedger: 100, latestLedgerCloseTime: String(T / second - 3), oldestLedger: 1, oldestLedgerCloseTime: String(T / second - 500)
            }})})
        })
        const outcome = follow(snapshot([working]))
        await jest.advanceTimersByTimeAsync(120 * second)
        expect(outcome.at).toBe(14)
        expect(outcome.result.failure).toBeDefined()
    })
})
