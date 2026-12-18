/*eslint-disable no-undef */
const {MIN_TICK, MAX_TICK, Q96, getSqrtRatioAtTick, getAmount0Delta, getAmount1Delta} = require('../src/pools/concentrated/tick-math')

describe('tick math', () => {
    test('getSqrtRatioAtTick matches Uniswap TickMath', () => {
        expect(getSqrtRatioAtTick(0)).toBe(79228162514264337593543950336n)
        expect(getSqrtRatioAtTick(1)).toBe(79232123823359799118286999568n)
        expect(getSqrtRatioAtTick(-1)).toBe(79224201403219477170569942574n)
        expect(getSqrtRatioAtTick(MIN_TICK)).toBe(4295128739n)
        expect(getSqrtRatioAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n)
        expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow()
        expect(() => getSqrtRatioAtTick(MIN_TICK - 1)).toThrow()
        expect(() => getSqrtRatioAtTick(1.5)).toThrow()
    })

    test('amount deltas round down and ignore the order of the prices', () => {
        expect(getAmount1Delta(Q96, 2n * Q96, 1000n)).toBe(1000n)
        expect(getAmount0Delta(Q96, 2n * Q96, 1000n)).toBe(500n)
        expect(getAmount0Delta(2n * Q96, Q96, 1001n)).toBe(500n)
        expect(getAmount1Delta(Q96, Q96, 1000n)).toBe(0n)
    })
})
