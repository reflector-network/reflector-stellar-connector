/*eslint-disable no-undef */
const {getSqrtRatioAtTick: sq, getAmount0Delta, getAmount1Delta} = require('../src/pools/concentrated/tick-math')
const {bandAmounts} = require('../src/pools/concentrated/band')
const moves = require('./fixtures/concentrated-pool-moves.json')

const stateOf = p => ({
    sqrtPriceX96: BigInt(p.sqrtPriceX96), tick: p.tick, spacing: p.spacing, liquidity: BigInt(p.liquidity),
    nets: new Map(p.liquidityNet.map(([t, v]) => [t, BigInt(v)]))
})

describe('bandAmounts against what real pools pay for a move of their price', () => {
    for (const p of moves.pools) {
        for (const c of p.cases) {
            test(`${p.kind} ${p.pool.slice(0, 8)}, spacing ${p.spacing}: ${c.label}`, () => {
                //a move to the limit needs the spacings wide enough for the limit to be the nearer edge
                const toLimit = c.label.includes('limit')
                const res = bandAmounts({...stateOf(p), spacings: toLimit ? Math.ceil(320 / p.spacing) : 8, maxPercent: toLimit ? 3 : 50})
                const up = c.tokenOut === 'token0'
                expect(up ? res.upperTick : res.lowerTick).toBe(c.targetTick)
                const amount = up ? res.amount0 : res.amount1
                expect(amount).toBe(BigInt(c.counted))
                const gap = amount - BigInt(c.poolAnswer)
                expect(gap < 0n ? -gap : gap).toBeLessThanOrEqual(amount / 100000000n + 20n)
            })
        }
    }
})

describe('bandAmounts with a limit in percent', () => {
    const L = 1000000000000000n

    test('8 spacings that end inside the limit give the result of no limit', () => {
        const state = {sqrtPriceX96: sq(5) + 12345n, tick: 5, spacing: 10, liquidity: L, nets: new Map([[10, 7n], [-20, -3n]])}
        expect(bandAmounts({...state, spacings: 8, maxPercent: 3})).toEqual(bandAmounts({...state, spacings: 8}))
    })

    test('a limit inside the tick range of the price counts a part of that range on both sides', () => {
        const state = {sqrtPriceX96: sq(500), tick: 500, spacing: 1000, liquidity: L, nets: new Map()}
        const res = bandAmounts({...state, spacings: 8, maxPercent: 3})
        expect([res.lowerTick, res.upperTick]).toEqual([196, 795])
        expect(res.amount0).toBe(getAmount0Delta(sq(500), sq(795), L))
        expect(res.amount1).toBe(getAmount1Delta(sq(196), sq(500), L))
        expect(res.ranges).toEqual([[196, L, res.amount0, res.amount1]])
    })

    test('a limit exactly on a border does not apply the liquidity change of that border', () => {
        const state = {sqrtPriceX96: sq(0), tick: 0, spacing: 5, liquidity: L, spacings: 80, maxPercent: 3}
        const plain = bandAmounts({...state, nets: new Map()})
        expect(plain.upperTick).toBe(295)
        expect(bandAmounts({...state, nets: new Map([[295, 777n]])})).toEqual(plain)
    })

    test('the last range of each side is counted up to the limit', () => {
        const state = {sqrtPriceX96: sq(-646), tick: -646, spacing: 60, liquidity: L, nets: new Map()}
        const res = bandAmounts({...state, spacings: 8, maxPercent: 3})
        expect([res.lowerTick, res.upperTick]).toEqual([-950, -351])
        expect(res.ranges[0]).toEqual([-950, L, 0n, getAmount1Delta(sq(-950), sq(-900), L)])
        expect(res.ranges[res.ranges.length - 1]).toEqual([-360, L, getAmount0Delta(sq(-360), sq(-351), L), 0n])
    })

    test('a percent that leaves no tick above the price gives nothing on the upper side', () => {
        const res = bandAmounts({sqrtPriceX96: sq(5), tick: 5, spacing: 10, liquidity: L, nets: new Map(), spacings: 8, maxPercent: 0.01})
        expect(res.upperTick).toBe(5)
        expect(res.amount0).toBe(0n)
    })
})
