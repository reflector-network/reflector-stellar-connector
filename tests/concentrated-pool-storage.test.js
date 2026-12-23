/*eslint-disable no-undef */
const {xdr, Address, scValToNative} = require('@stellar/stellar-sdk')
const {adjustPrecision} = require('../src/utils')
const {DEFAULT_BAND_SETTINGS, bandAmounts} = require('../src/pools/concentrated/band')
const {getSqrtRatioAtTick} = require('../src/pools/concentrated/tick-math')
const {
    AQUA_CHUNK_SIZE,
    readConcentratedState,
    getBandKeys,
    computeBand,
    bandReserves
} = require('../src/pools/concentrated/pool-storage')
const {buildSushiPoolInstance, buildSushiTickEntry, FIXTURE_POOL} = require('./helpers/sushi-fixture')
const {buildAquaConcentratedInstance, buildAquaChunkEntry, AQUA_FIXTURE_POOL} = require('./helpers/aqua-concentrated-fixture')
const aquaFixture = require('./fixtures/concentrated-pool-instance.json')

function decodeKey(key) {
    const data = xdr.LedgerKey.fromXdr(key, 'base64').value
    expect(data.durability.name).toBe('persistent')
    return scValToNative(data.key)
}

function ledgerKey(contract, name, index) {
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), xdr.ScVal.scvI32(index)]),
        durability: xdr.ContractDataDurability.persistent
    })).toXdr('base64')
}

const sushiKey = tick => ledgerKey(FIXTURE_POOL, 'Tick', tick)
const aquaKey = chunk => ledgerKey(AQUA_FIXTURE_POOL, 'TickChunk', chunk)

describe('readConcentratedState', () => {
    test('SushiSwap instance', () => {
        const state = readConcentratedState(buildSushiPoolInstance({tick: -16200, tickSpacing: 10, liquidity: 94196680n}))
        expect(state).toMatchObject({layout: 'sushi', tick: -16200, spacing: 10, liquidity: 94196680n, sqrtPriceX96: 2n ** 97n})
    })

    test('Aqua concentrated instance', () => {
        expect(readConcentratedState(aquaFixture.xdr)).toEqual({
            layout: 'aqua',
            tick: 4,
            spacing: 20,
            liquidity: 73454788806576n,
            sqrtPriceX96: 79246271960821347022979480869n
        })
    })

    test('Aqua fixture helper matches the real layout', () => {
        expect(readConcentratedState(buildAquaConcentratedInstance({tick: -7, tickSpacing: 20, liquidity: 5n, sqrtPriceX96: 1n << 96n})))
            .toEqual({layout: 'aqua', tick: -7, spacing: 20, liquidity: 5n, sqrtPriceX96: 1n << 96n})
    })

    test('a tick or spacing out of range gives null', () => {
        const {MIN_TICK, MAX_TICK} = require('../src/pools/concentrated/tick-math')
        expect(readConcentratedState(buildSushiPoolInstance({tick: MAX_TICK, tickSpacing: 16384}))).not.toBeNull()
        expect(readConcentratedState(buildSushiPoolInstance({tick: MIN_TICK, tickSpacing: 1}))).not.toBeNull()
        for (const tick of [MAX_TICK + 1, MIN_TICK - 1, 2147483647, -2147483648])
            expect(readConcentratedState(buildSushiPoolInstance({tick}))).toBeNull()
        for (const tickSpacing of [16385, 2 ** 30, 0, -10])
            expect(readConcentratedState(buildSushiPoolInstance({tickSpacing}))).toBeNull()
    })

    test('an Aqua constant-product instance gives null', () => {
        const {xdr: x, Address: A} = {xdr, Address}
        const vec = name => x.ScVal.scvVec([x.ScVal.scvSymbol(name)])
        const entry = x.LedgerEntryData.contractData(new x.ContractDataEntry({
            ext: x.ExtensionPoint.v0(),
            contract: new A(AQUA_FIXTURE_POOL).toScAddress(),
            key: x.ScVal.scvLedgerKeyContractInstance(),
            durability: x.ContractDataDurability.persistent,
            val: x.ScVal.scvContractInstance(new x.ScContractInstance({
                executable: x.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
                storage: [new x.ScMapEntry({key: vec('ReserveA'), val: x.ScVal.scvU32(1)})]
            }))
        }))
        expect(readConcentratedState(entry.toXdr('base64'))).toBeNull()
    })
})

describe('getBandKeys', () => {
    test('SushiSwap with the default settings', () => {
        const keys = getBandKeys(FIXTURE_POOL, 'sushi', -21491, 60, DEFAULT_BAND_SETTINGS)
        expect(keys).toHaveLength(18)
        expect(decodeKey(keys[0])).toEqual(['Tick', -22020])
        expect(decodeKey(keys[17])).toEqual(['Tick', -21000])
    })

    test('SushiSwap with spacings 2 and margin 0', () => {
        const keys = getBandKeys(FIXTURE_POOL, 'sushi', -21491, 60, {spacings: 2, margin: 0})
        expect(keys.map(k => decodeKey(k)[1])).toEqual([-21600, -21540, -21480, -21420])
    })

    test('Aqua chunks', () => {
        const chunks = (tick) => getBandKeys(AQUA_FIXTURE_POOL, 'aqua', tick, 20, DEFAULT_BAND_SETTINGS).map(k => decodeKey(k))
        expect(chunks(-7)).toEqual([['TickChunk', -1], ['TickChunk', 0]])
        expect(chunks(300)).toEqual([['TickChunk', 0], ['TickChunk', 1]])
    })
})

describe('computeBand', () => {
    const spacing = 60
    const bandTick = -21491
    const keptA = -21540
    const sushiState = tick => ({layout: 'sushi', tick, spacing, liquidity: 1000000n, sqrtPriceX96: getSqrtRatioAtTick(tick)})
    const sushiBand = (settings = DEFAULT_BAND_SETTINGS, entries = new Map()) => ({
        keys: getBandKeys(FIXTURE_POOL, 'sushi', bandTick, spacing, settings),
        entries,
        spacings: settings.spacings
    })

    test('a read moved by the margin of 1 spacing is ok, 2 is uncovered', () => {
        for (const moves of [-1, 0, 1])
            expect(computeBand(FIXTURE_POOL, sushiState(keptA + moves * spacing), sushiBand()).status).toBe('ok')
        for (const moves of [-2, 2])
            expect(computeBand(FIXTURE_POOL, sushiState(keptA + moves * spacing), sushiBand()).status).toBe('uncovered')
    })

    test('the keys of the widest band can be built at the ends of the tick range', () => {
        for (const tick of [-887272, 887272]) {
            for (const layout of ['sushi', 'aqua'])
                expect(getBandKeys(FIXTURE_POOL, layout, tick, 16384, {spacings: 96, margin: 3}).length).toBeGreaterThan(0)
        }
    })

    test('the limit of the band data ends the count', () => {
        const limited = computeBand(FIXTURE_POOL, sushiState(bandTick), {...sushiBand(), maxPercent: 3})
        expect([limited.lowerTick, limited.upperTick]).toEqual([bandTick - 304, bandTick + 295])
        const unlimited = computeBand(FIXTURE_POOL, sushiState(bandTick), sushiBand())
        expect([unlimited.lowerTick, unlimited.upperTick]).toEqual([keptA - 8 * 60, keptA + 9 * 60])
    })

    test('a price outside its tick is inconsistent, a band that is not covered stays uncovered', () => {
        const at = sqrtPriceX96 => computeBand(FIXTURE_POOL, {...sushiState(bandTick), sqrtPriceX96}, sushiBand()).status
        expect(at(getSqrtRatioAtTick(bandTick + 1))).toBe('ok')
        expect(at(getSqrtRatioAtTick(bandTick) - 1n)).toBe('inconsistent')
        expect(at(getSqrtRatioAtTick(bandTick + 1) + 1n)).toBe('inconsistent')
        expect(computeBand(FIXTURE_POOL, {...sushiState(bandTick + 6000), sqrtPriceX96: 1n}, sushiBand()).status).toBe('uncovered')
    })

    test('another spacing is uncovered', () => {
        const state = {...sushiState(keptA), spacing: 30}
        expect(computeBand(FIXTURE_POOL, state, sushiBand()).status).toBe('uncovered')
    })

    test('with margin 0 a move of one spacing is uncovered', () => {
        const band = sushiBand({spacings: 5, margin: 0})
        expect(computeBand(FIXTURE_POOL, sushiState(keptA), band).status).toBe('ok')
        expect(computeBand(FIXTURE_POOL, sushiState(keptA + spacing), band).status).toBe('uncovered')
        expect(computeBand(FIXTURE_POOL, sushiState(keptA - spacing), band).status).toBe('uncovered')
    })

    test('entries give the band amounts, missing requested keys are 0, an entry counts whatever its TTL', () => {
        const state = sushiState(keptA)
        const nets = new Map([[keptA + 2 * spacing, 400000n], [keptA - 1 * spacing, -250000n]])
        const entries = new Map([...nets].map(([t, n]) => [sushiKey(t), buildSushiTickEntry(t, n)]))
        const result = computeBand(FIXTURE_POOL, state, sushiBand(DEFAULT_BAND_SETTINGS, entries))
        const expected = bandAmounts({...state, nets, spacings: DEFAULT_BAND_SETTINGS.spacings})
        expect(result).toEqual({status: 'ok', ...expected})
        //the same without those entries differs: the entries were used (the archived one is just XDR, no TTL is seen)
        const empty = computeBand(FIXTURE_POOL, state, sushiBand())
        expect(empty.amount0).not.toBe(result.amount0)
        expect(empty.amount1).not.toBe(result.amount1)
    })

    test('Aqua: a requested chunk that is not returned counts its 16 ticks as 0', () => {
        const state = {layout: 'aqua', tick: 4, spacing: 20, liquidity: 5000000n, sqrtPriceX96: getSqrtRatioAtTick(4)}
        const keys = getBandKeys(AQUA_FIXTURE_POOL, 'aqua', 4, 20, DEFAULT_BAND_SETTINGS)
        const none = computeBand(AQUA_FIXTURE_POOL, state, {keys, entries: new Map(), spacings: 5})
        expect(none).toEqual({status: 'ok', ...bandAmounts({...state, nets: new Map(), spacings: 5})})
        //chunk 0 holds compressed ticks 0 … 15: element 2 is tick 40, element 15 is tick 300
        const entries = new Map([[aquaKey(0), buildAquaChunkEntry(0, {2: 300000n, 3: -100000n})]])
        const result = computeBand(AQUA_FIXTURE_POOL, state, {keys, entries, spacings: 5})
        const nets = new Map([[40, 300000n], [60, -100000n]])
        expect(result).toEqual({status: 'ok', ...bandAmounts({...state, nets, spacings: 5})})
    })

    test('Aqua: chunk -1 elements map to negative ticks', () => {
        const state = {layout: 'aqua', tick: -7, spacing: 20, liquidity: 5000000n, sqrtPriceX96: getSqrtRatioAtTick(-7)}
        const keys = getBandKeys(AQUA_FIXTURE_POOL, 'aqua', -7, 20, DEFAULT_BAND_SETTINGS)
        //element 15 of chunk -1 is compressed tick -1, tick -20
        const entries = new Map([[aquaKey(-1), buildAquaChunkEntry(-1, {15: 200000n})]])
        const result = computeBand(AQUA_FIXTURE_POOL, state, {keys, entries, spacings: 5})
        expect(result).toEqual({status: 'ok', ...bandAmounts({...state, nets: new Map([[-20, 200000n]]), spacings: 5})})
    })

    test('a SushiSwap tick map without liquidity_net is inconsistent', () => {
        const entries = new Map([[sushiKey(keptA + spacing), buildSushiTickEntry(keptA + spacing, null)]])
        expect(computeBand(FIXTURE_POOL, sushiState(keptA), sushiBand(DEFAULT_BAND_SETTINGS, entries)).status).toBe('inconsistent')
    })

    test('an Aqua element of 3 values is inconsistent', () => {
        const state = {layout: 'aqua', tick: 4, spacing: 20, liquidity: 5000000n, sqrtPriceX96: getSqrtRatioAtTick(4)}
        const keys = getBandKeys(AQUA_FIXTURE_POOL, 'aqua', 4, 20, DEFAULT_BAND_SETTINGS)
        const data = xdr.LedgerEntryData.fromXdr(buildAquaChunkEntry(0, {2: 1n}), 'base64')
        const elements = data.value.val.vec
        elements[5] = xdr.ScVal.scvVec(elements[5].vec.slice(0, 3))
        const entries = new Map([[aquaKey(0), data.toXdr('base64')]])
        expect(computeBand(AQUA_FIXTURE_POOL, state, {keys, entries, spacings: 5}).status).toBe('inconsistent')
        expect(AQUA_CHUNK_SIZE).toBe(16)
    })

    test('negative liquidity on the way is inconsistent', () => {
        const state = sushiState(keptA)
        const t = keptA + spacing
        const entries = new Map([[sushiKey(t), buildSushiTickEntry(t, -2000000n)]])
        expect(computeBand(FIXTURE_POOL, state, sushiBand(DEFAULT_BAND_SETTINGS, entries)).status).toBe('inconsistent')
    })
})

describe('bandReserves', () => {
    let info
    let debug
    let warn
    beforeEach(() => {
        info = jest.spyOn(console, 'info').mockImplementation(() => {})
        debug = jest.spyOn(console, 'debug').mockImplementation(() => {})
        warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => jest.restoreAllMocks())

    const tick = -16200
    const spacing = 10
    const instance = buildSushiPoolInstance({tick, tickSpacing: spacing, liquidity: 94196680n,
        sqrtPriceX96: getSqrtRatioAtTick(tick) + 12345n
    })
    const state = readConcentratedState(instance)
    const keys = getBandKeys(FIXTURE_POOL, 'sushi', tick, spacing, DEFAULT_BAND_SETTINGS)
    const noLiquidity = buildSushiPoolInstance({tick, tickSpacing: spacing, liquidity: 0n, sqrtPriceX96: getSqrtRatioAtTick(tick)})

    test('no band gives null and the info line with bandTick null', () => {
        expect(bandReserves(FIXTURE_POOL, instance, undefined, [7, 7])).toBeNull()
        expect(info).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Concentrated pool left out of the read: band not covered', poolId: FIXTURE_POOL, tick, bandTick: null
        }))
    })

    test('a band read without keys carries the ledger in the info line', () => {
        const band = {keys: [], bandTick: null, entries: new Map(), servedLedger: 55, spacings: 5}
        expect(bandReserves(FIXTURE_POOL, instance, band, [7, 7])).toBeNull()
        expect(info).toHaveBeenCalledWith(expect.objectContaining({bandTick: null, servedLedger: 55}))
    })

    test('an uncovered band logs the info line with the tick it was read around', () => {
        const farKeys = getBandKeys(FIXTURE_POOL, 'sushi', tick + 1000, spacing, DEFAULT_BAND_SETTINGS)
        const band = {keys: farKeys, bandTick: tick + 1000, entries: new Map(), servedLedger: 77, spacings: 5}
        expect(bandReserves(FIXTURE_POOL, instance, band, [7, 7])).toBeNull()
        expect(info).toHaveBeenCalledWith(expect.objectContaining({bandTick: tick + 1000, servedLedger: 77}))
    })

    test('an inconsistent band logs a warning', () => {
        const t = Math.floor(tick / spacing) * spacing + spacing
        const entries = new Map([[sushiKey(t), buildSushiTickEntry(t, null)]])
        expect(bandReserves(FIXTURE_POOL, instance, {keys, bandTick: tick, entries, servedLedger: 1, spacings: 5}, [7, 7])).toBeNull()
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool left out: tick data not consistent', poolId: FIXTURE_POOL, tick}))
    })

    test('a price outside its tick gives null and the warning of tick data that is not consistent', () => {
        const outside = buildSushiPoolInstance({tick, tickSpacing: spacing, liquidity: 94196680n,
            sqrtPriceX96: getSqrtRatioAtTick(tick + 1) + 1n
        })
        const band = {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}
        expect(bandReserves(FIXTURE_POOL, outside, band, [7, 7])).toBeNull()
        const line = {msg: 'Concentrated pool left out: tick data not consistent', poolId: FIXTURE_POOL, tick}
        expect(warn).toHaveBeenCalledWith(expect.objectContaining(line))
        //the same pool with its price on the upper bound of its tick is counted
        const onBound = buildSushiPoolInstance({tick, tickSpacing: spacing, liquidity: 94196680n,
            sqrtPriceX96: getSqrtRatioAtTick(tick + 1)
        })
        expect(bandReserves(FIXTURE_POOL, onBound, band, [7, 7])).not.toBeNull()
    })

    test('an instance that is not readable gives null and a warning', () => {
        const bad = buildSushiPoolInstance({tick: 2147483647})
        expect(bandReserves(FIXTURE_POOL, bad, {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}, [7, 7])).toBeNull()
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool left out: tick data not consistent', poolId: FIXTURE_POOL}))
    })

    test('a band side of 0 gives null and the debug line', () => {
        const zero = noLiquidity
        const band = {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}
        expect(bandReserves(FIXTURE_POOL, zero, band, [7, 7])).toBeNull()
        expect(debug).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool has no liquidity in its band', poolId: FIXTURE_POOL, tick}))
    })

    test('reserves are the band amounts restated with adjustPrecision', () => {
        const band = {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}
        const result = bandReserves(FIXTURE_POOL, instance, band, [7, 6])
        const expected = bandAmounts({...state, nets: new Map(), spacings: 5})
        expect(result.amounts).toEqual([expected.amount0, expected.amount1])
        expect(result.reserves).toEqual([adjustPrecision(expected.amount0, 7), adjustPrecision(expected.amount1, 6)])
        expect(result).toMatchObject({
            tick, spacing, activeLiquidity: 94196680n, lowerTick: expected.lowerTick, upperTick: expected.upperTick
        })
    })

    test('the reserves of a pool are its counted tokens, and the result keeps what the pool offers', () => {
        //a tick entry above the price raises the liquidity there
        const nets = new Map([[tick + spacing, 900000000n]])
        const entries = new Map([...nets].map(([t, n]) => [sushiKey(t), buildSushiTickEntry(t, n)]))
        const band = {keys, bandTick: tick, entries, servedLedger: 1, spacings: 5}
        const result = bandReserves(FIXTURE_POOL, instance, band, [7, 6])
        const expected = bandAmounts({...state, nets, spacings: 5})
        expect(result.amounts).toEqual([expected.counted0, expected.counted1])
        expect(result.offered).toEqual([expected.amount0, expected.amount1])
        expect(result.reserves).toEqual([adjustPrecision(expected.counted0, 7), adjustPrecision(expected.counted1, 6)])
        expect(result.amounts[0]).toBeLessThan(result.offered[0])
    })

    test('a pool with no liquidity at its price is left out, and its line carries what it offers', () => {
        const wall = 1000000000n
        //liquidity only in the range below the one of the price and in the range above it
        const nets = new Map([[tick - spacing, wall], [tick, -wall], [tick + spacing, wall], [tick + 2 * spacing, -wall]])
        const entries = new Map([...nets].map(([t, n]) => [sushiKey(t), buildSushiTickEntry(t, n)]))
        const band = {keys, bandTick: tick, entries, servedLedger: 1, spacings: 5}
        expect(bandReserves(FIXTURE_POOL, noLiquidity, band, [7, 7])).toBeNull()
        const offered = bandAmounts({...readConcentratedState(noLiquidity), nets, spacings: 5})
        expect(offered.amount0 > 0n && offered.amount1 > 0n).toBe(true)
        expect(debug).toHaveBeenCalledWith(expect.objectContaining({
            msg: 'Concentrated pool has no liquidity in its band', offered: [offered.amount0.toString(), offered.amount1.toString()]
        }))
    })

    test('the result names the tick the band was read around and counts its tick entries', () => {
        const entries = new Map([sushiKey(tick + spacing), sushiKey(tick - spacing)].map(key => [key, buildSushiTickEntry(tick, 0n)]))
        const aroundNext = getBandKeys(FIXTURE_POOL, 'sushi', tick + spacing, spacing, DEFAULT_BAND_SETTINGS)
        const band = {keys: aroundNext, bandTick: tick + spacing, entries, servedLedger: 1, spacings: 8}
        expect(bandReserves(FIXTURE_POOL, instance, band, [7, 7]))
            .toMatchObject({tick, bandTick: tick + spacing, tickEntries: {requested: 18, found: 2}})
    })

    test('the ranges are given as the log shows them: the lower tick and three decimal strings', () => {
        const band = {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}
        const {ranges} = bandReserves(FIXTURE_POOL, instance, band, [7, 7])
        const expected = bandAmounts({...state, nets: new Map(), spacings: 5}).ranges
        expect(ranges).toHaveLength(11)
        expect(ranges).toEqual(expected.map(([lowerTick, ...amounts]) => [lowerTick, ...amounts.map(String)]))
    })

    test('the line of a pool with nothing on one side of its band carries the ranges', () => {
        const band = {keys, bandTick: tick, entries: new Map(), servedLedger: 1, spacings: 5}
        bandReserves(FIXTURE_POOL, noLiquidity, band, [7, 7])
        const [line] = debug.mock.calls.map(([entry]) => entry).filter(entry => entry.msg === 'Concentrated pool has no liquidity in its band')
        expect(line.ranges).toHaveLength(11)
        expect(line.ranges.every(([, ...amounts]) => amounts.every(amount => amount === '0'))).toBe(true)
    })

    test('the lines of a pool left out carry the same two values', () => {
        const entry = new Map([[keys[0], buildSushiTickEntry(tick, 0n)]])
        const band = {keys, bandTick: tick, entries: entry, servedLedger: 1, spacings: 5}
        const read = {bandTick: tick, tickEntries: {requested: 18, found: 1}}
        bandReserves(FIXTURE_POOL, noLiquidity, band, [7, 7])
        expect(debug).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool has no liquidity in its band', ...read}))
        const malformed = new Map([[sushiKey(tick + spacing), buildSushiTickEntry(tick + spacing, null)]])
        bandReserves(FIXTURE_POOL, instance, {...band, entries: malformed}, [7, 7])
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool left out: tick data not consistent', ...read}))
        bandReserves(FIXTURE_POOL, buildSushiPoolInstance({tick: tick + 1000, tickSpacing: spacing}), band, [7, 7])
        expect(info).toHaveBeenCalledWith(expect.objectContaining({msg: 'Concentrated pool left out of the read: band not covered', ...read}))
        bandReserves(FIXTURE_POOL, instance, undefined, [7, 7])
        expect(info).toHaveBeenLastCalledWith(expect.objectContaining({bandTick: null, tickEntries: {requested: 0, found: 0}}))
    })
})
