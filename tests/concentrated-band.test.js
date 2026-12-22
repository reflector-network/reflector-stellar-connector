/*eslint-disable no-undef */
const {MIN_TICK, MAX_TICK, getSqrtRatioAtTick, getAmount0Delta, getAmount1Delta} = require('../src/pools/concentrated/tick-math')
const {
    DEFAULT_BAND_SETTINGS,
    resolveBandSettings,
    activeRangeLower,
    bandCrossingTicks,
    bandAmounts,
    limitTicks,
    isPriceInsideTick
} = require('../src/pools/concentrated/band')

const sq = getSqrtRatioAtTick

describe('concentrated band', () => {
    test('activeRangeLower rounds toward minus infinity', () => {
        expect(activeRangeLower(-7, 20)).toBe(-20)
        expect(activeRangeLower(-20, 20)).toBe(-20)
        expect(activeRangeLower(19, 20)).toBe(0)
        expect(activeRangeLower(-21491, 60)).toBe(-21540)
    })

    test('bandCrossingTicks lists a - (N - 1)s … a + Ns', () => {
        expect(bandCrossingTicks(5, 10, 5)).toEqual([-40, -30, -20, -10, 0, 10, 20, 30, 40, 50])
        expect(bandCrossingTicks(5, 10, 1)).toEqual([0, 10])
    })

    describe('resolveBandSettings', () => {
        test('defaults and overrides', () => {
            expect(DEFAULT_BAND_SETTINGS).toEqual({spacings: 8, margin: 1, maxPercent: 3})
            expect(resolveBandSettings(undefined)).toEqual({spacings: 8, margin: 1, maxPercent: 3})
            expect(resolveBandSettings({})).toEqual({spacings: 8, margin: 1, maxPercent: 3})
            expect(resolveBandSettings({spacings: 20})).toEqual({spacings: 20, margin: 1, maxPercent: 3})
            expect(resolveBandSettings({spacings: 96, margin: 3})).toEqual({spacings: 96, margin: 3, maxPercent: 3})
        })

        test('maxPercent: default, override, bad values', () => {
            expect(resolveBandSettings({maxPercent: 2.5})).toEqual({spacings: 8, margin: 1, maxPercent: 2.5})
            expect(resolveBandSettings({maxPercent: 50})).toEqual({spacings: 8, margin: 1, maxPercent: 50})
            expect(resolveBandSettings({maxPercent: undefined})).toEqual({spacings: 8, margin: 1, maxPercent: 3})
            for (const bad of [0, -1, 50.01, 1.234, '3', NaN, Infinity, null])
                expect(() => resolveBandSettings({maxPercent: bad})).toThrow('Invalid concentrated band value for maxPercent')
        })

        test('out of range values throw', () => {
            expect(() => resolveBandSettings({spacings: 0})).toThrow()
            expect(() => resolveBandSettings({margin: -1})).toThrow()
            expect(() => resolveBandSettings({spacings: 2.5})).toThrow()
            expect(() => resolveBandSettings({spacings: 97, margin: 3})).toThrow()
        })

        test('an unknown key is warned about once and ignored', () => {
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
            try {
                expect(resolveBandSettings({foo: 1})).toEqual({spacings: 8, margin: 1, maxPercent: 3})
                expect(warn).toHaveBeenCalledTimes(1)
            } finally {
                warn.mockRestore()
            }
        })
    })

    test('isPriceInsideTick: both bounds count as inside', () => {
        expect(isPriceInsideTick(-646, sq(-646))).toBe(true)
        expect(isPriceInsideTick(-646, sq(-645))).toBe(true)
        expect(isPriceInsideTick(-646, sq(-646) - 1n)).toBe(false)
        expect(isPriceInsideTick(-646, sq(-645) + 1n)).toBe(false)
        //the highest tick has no tick above it: only the lower bound applies
        expect(isPriceInsideTick(MAX_TICK, sq(MAX_TICK))).toBe(true)
        expect(isPriceInsideTick(MAX_TICK, sq(MAX_TICK) - 1n)).toBe(false)
    })

    test('limitTicks gives the last tick inside the percent, up and down', () => {
        expect(limitTicks(3)).toEqual({up: 295, down: 304})
        expect(limitTicks(1)).toEqual({up: 99, down: 100})
        expect(limitTicks(2)).toEqual({up: 198, down: 202})
        expect(limitTicks(2.5)).toEqual({up: 246, down: 253})
        expect(limitTicks(5)).toEqual({up: 487, down: 512})
        expect(limitTicks(10)).toEqual({up: 953, down: 1053})
        expect(limitTicks(0.5)).toEqual({up: 49, down: 50})
        expect(limitTicks(0.01)).toEqual({up: 0, down: 1})
        expect(limitTicks(50)).toEqual({up: 4054, down: 6931})
    })

    describe('bandAmounts', () => {
        const s = 10
        const a = 0

        test('with spacings 1 the walk stops at a + 2s and a - s', () => {
            const res = bandAmounts({sqrtPriceX96: sq(5), tick: 5, spacing: s, liquidity: 1000000n, nets: new Map(), spacings: 1})
            expect(res.upperTick).toBe(a + 2 * s)
            expect(res.lowerTick).toBe(a - s)
        })

        test('constant liquidity', () => {
            const L = 10n ** 18n
            const P = sq(5)
            const res = bandAmounts({sqrtPriceX96: P, tick: 5, spacing: s, liquidity: L, nets: new Map(), spacings: 5})
            let a0 = 0n
            let cur = P
            for (let k = 1; k <= 6; k++) {
                const next = sq(a + k * s)
                a0 += getAmount0Delta(cur, next, L)
                cur = next
            }
            let a1 = getAmount1Delta(sq(a), P, L)
            for (let k = 0; k < 5; k++) {
                a1 += getAmount1Delta(sq(a - (k + 1) * s), sq(a - k * s), L)
            }
            expect(res.amount0).toBe(a0)
            expect(res.amount1).toBe(a1)
            expect(res.upperTick).toBe(60)
            expect(res.lowerTick).toBe(-50)
        })

        test('crossing changes the liquidity', () => {
            const P = sq(5)
            const nets = new Map([[20, -400n], [0, 600n]])
            const res = bandAmounts({sqrtPriceX96: P, tick: 5, spacing: s, liquidity: 1000n, nets, spacings: 5})
            //up: 1000 until 20, 600 above
            const up = (from, to, L) => getAmount0Delta(sq(from), sq(to), L)
            const a0 = getAmount0Delta(P, sq(10), 1000n) + up(10, 20, 1000n) + up(20, 30, 600n) + up(30, 40, 600n) +
                up(40, 50, 600n) + up(50, 60, 600n)
            //down: 1000 down to 0, 400 below
            const dn = (from, to, L) => getAmount1Delta(sq(from), sq(to), L)
            const a1 = getAmount1Delta(sq(0), P, 1000n) + dn(-10, 0, 400n) + dn(-20, -10, 400n) + dn(-30, -20, 400n) +
                dn(-40, -30, 400n) + dn(-50, -40, 400n)
            expect(res.amount0).toBe(a0)
            expect(res.amount1).toBe(a1)
        })

        test('active liquidity 0 with liquidity further in the band', () => {
            const nets = new Map([[30, 10n ** 18n]])
            const res = bandAmounts({sqrtPriceX96: sq(5), tick: 5, spacing: s, liquidity: 0n, nets, spacings: 5})
            expect(res.amount0).toBeGreaterThan(0n)
            expect(res.amount1).toBe(0n)
        })

        test('the ranges list the liquidity and the tokens of each tick range, from the lowest up', () => {
            const P = sq(5)
            const nets = new Map([[20, -400n * 10n ** 9n], [0, 600n * 10n ** 9n]])
            const L = 1000n * 10n ** 9n
            const {amount0, amount1, ranges} = bandAmounts({sqrtPriceX96: P, tick: 5, spacing: s, liquidity: L, nets, spacings: 2})
            const low = 400n * 10n ** 9n
            const high = 600n * 10n ** 9n
            expect(ranges).toEqual([
                [-20, low, 0n, getAmount1Delta(sq(-20), sq(-10), low)],
                [-10, low, 0n, getAmount1Delta(sq(-10), sq(0), low)],
                [0, L, getAmount0Delta(P, sq(10), L), getAmount1Delta(sq(0), P, L)],
                [10, L, getAmount0Delta(sq(10), sq(20), L), 0n],
                [20, high, getAmount0Delta(sq(20), sq(30), high), 0n]
            ])
            expect(ranges.reduce((sum, range) => sum + range[2], 0n)).toBe(amount0)
            expect(ranges.reduce((sum, range) => sum + range[3], 0n)).toBe(amount1)
        })

        test('a net that makes the liquidity negative gives null', () => {
            const nets = new Map([[20, -200n]])
            expect(bandAmounts({sqrtPriceX96: sq(5), tick: 5, spacing: s, liquidity: 100n, nets, spacings: 5})).toBeNull()
        })

        test('a price exactly on a tick', () => {
            const nets = new Map([[10, 300n]])
            const P = sq(10)
            //moved up onto tick 10: the down walk crosses it, L is 700 below
            const onUp = bandAmounts({sqrtPriceX96: P, tick: 10, spacing: s, liquidity: 1000n, nets, spacings: 1})
            expect(onUp.amount1).toBe(getAmount1Delta(sq(0), sq(10), 700n))
            expect(onUp.amount0).toBe(getAmount0Delta(sq(10), sq(20), 1000n) + getAmount0Delta(sq(20), sq(30), 1000n))
            //moved down onto tick 10: the up walk crosses it, L is 1300 above
            const onDown = bandAmounts({sqrtPriceX96: P, tick: 9, spacing: s, liquidity: 1000n, nets, spacings: 1})
            expect(onDown.amount0).toBe(getAmount0Delta(sq(10), sq(20), 1300n))
            expect(onDown.amount1).toBe(getAmount1Delta(sq(0), sq(10), 1000n) + getAmount1Delta(sq(-10), sq(0), 1000n))
        })

        test('edges are clamped to the tick range', () => {
            let res
            expect(() => {
                res = bandAmounts({sqrtPriceX96: sq(887200), tick: 887200, spacing: 60, liquidity: 1000n, nets: new Map(), spacings: 5})
            }).not.toThrow()
            expect(res.upperTick).toBe(MAX_TICK)
            expect(res.lowerTick).toBeGreaterThanOrEqual(MIN_TICK)
        })

        test('liquidity near u128 stays exact', () => {
            const L = 2n ** 127n
            const P = sq(5)
            const res = bandAmounts({sqrtPriceX96: P, tick: 5, spacing: s, liquidity: L, nets: new Map(), spacings: 5})
            expect(typeof res.amount1).toBe('bigint')
            const whole = getAmount1Delta(sq(-50), P, L)
            const diff = whole - res.amount1
            expect(diff <= 6n && diff >= -6n).toBe(true)
        })
    })
})
