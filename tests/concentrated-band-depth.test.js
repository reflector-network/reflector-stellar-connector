/*eslint-disable no-undef */
const {getSqrtRatioAtTick: sq, getAmount0Delta: d0, getAmount1Delta: d1} = require('../src/pools/concentrated/tick-math')
const {bandAmounts} = require('../src/pools/concentrated/band')

const L = 1000000000000000n
//price at tick 5 of the range 0..10, two spacings each way: the band is -20..30
const pool = nets => ({sqrtPriceX96: sq(5), tick: 5, spacing: 10, liquidity: L, nets: new Map(nets), spacings: 2})
const sum = (delta, ticks, liquidity) => ticks.slice(1).reduce((s, t, i) => s + delta(sq(ticks[i]), sq(t), liquidity), 0n)

describe('bandAmounts: the counted tokens follow the liquidity at the price', () => {
    test('liquidity that falls away from the price is counted as offered', () => {
        const res = bandAmounts(pool([[10, -4n * L / 10n], [0, 3n * L / 10n]]))
        expect(res.counted0).toBe(res.amount0)
        expect(res.counted1).toBe(res.amount1)
    })

    test('liquidity that rises above the price is counted with the liquidity at the price', () => {
        const res = bandAmounts(pool([[10, 9n * L]]))
        expect(res.amount0).toBe(d0(sq(5), sq(10), L) + sum(d0, [10, 20, 30], 10n * L))
        expect(res.counted0).toBe(sum(d0, [5, 10, 20, 30], L))
        expect(res.counted1).toBe(res.amount1)
    })

    test('liquidity that rises below the price is counted with the liquidity at the price', () => {
        const res = bandAmounts(pool([[0, -9n * L]]))
        expect(res.amount1).toBe(d1(sq(0), sq(5), L) + sum(d1, [-20, -10, 0], 10n * L))
        expect(res.counted1).toBe(sum(d1, [-20, -10, 0, 5], L))
        expect(res.counted0).toBe(res.amount0)
    })

    test('a thin range limits every range beyond it', () => {
        //going up: L, then L / 10, then 10 L
        const res = bandAmounts(pool([[10, -9n * L / 10n], [20, 99n * L / 10n]]))
        expect(res.counted0).toBe(d0(sq(5), sq(10), L) + sum(d0, [10, 20, 30], L / 10n))
    })

    test('a price on the lower border of its range starts the way down with the liquidity at the price', () => {
        const res = bandAmounts({...pool([[0, -9n * L]]), sqrtPriceX96: sq(0), tick: 0})
        expect(res.amount1).toBe(sum(d1, [-20, -10, 0], 10n * L))
        expect(res.counted1).toBe(sum(d1, [-20, -10, 0], L))
    })

    test('a price on the upper border of its range starts the way up with the liquidity at the price', () => {
        const res = bandAmounts({...pool([[10, 9n * L]]), sqrtPriceX96: sq(10), tick: 9})
        expect(res.amount0).toBe(sum(d0, [10, 20, 30], 10n * L))
        expect(res.counted0).toBe(sum(d0, [10, 20, 30], L))
    })

    test('a pool with no liquidity at its price counts nothing, whatever it offers beside it', () => {
        const res = bandAmounts({
            sqrtPriceX96: sq(330), tick: 330, spacing: 60, liquidity: 0n, spacings: 8, maxPercent: 3,
            nets: new Map([[240, L], [300, -L], [360, L], [420, -L]])
        })
        expect(res.amount0).toBe(sum(d0, [360, 420], L))
        expect(res.amount1).toBe(sum(d1, [240, 300], L))
        expect(res.counted0).toBe(0n)
        expect(res.counted1).toBe(0n)
    })

    test('a little liquidity at the price counts as that little', () => {
        const c = 1000000n
        const res = bandAmounts({
            sqrtPriceX96: sq(330), tick: 330, spacing: 60, liquidity: c, spacings: 8, maxPercent: 3,
            nets: new Map([[240, L], [300, c - L], [360, L], [420, -L]])
        })
        //the band is 26..625: up, every range counts with c; down, the range below the lower one has no liquidity
        expect(res.counted0).toBe(sum(d0, [330, 360, 420, 480, 540, 600, 625], c))
        expect(res.counted1).toBe(sum(d1, [240, 300, 330], c))
        expect(res.amount0).toBeGreaterThan(res.counted0)
    })

    test('the ranges still list what each tick range offers', () => {
        const res = bandAmounts(pool([[10, 9n * L]]))
        expect(res.ranges.reduce((s, r) => s + r[2], 0n)).toBe(res.amount0)
        expect(res.ranges.reduce((s, r) => s + r[3], 0n)).toBe(res.amount1)
    })
})
