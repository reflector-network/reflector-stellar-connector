//Exact BigInt port of the Uniswap V3 tick math (TickMath and SqrtPriceMath). No floating point:
//every node of a cluster has to get the same result.

const MIN_TICK = -887272
const MAX_TICK = 887272
const Q96 = 2n ** 96n

//multipliers of Uniswap TickMath.getSqrtRatioAtTick, one per bit of |tick|, from bit 0 up
const RATIO_MULTIPLIERS = [
    0xfffcb933bd6fad37aa2d162d1a594001n,
    0xfff97272373d413259a46990580e213an,
    0xfff2e50f5f656932ef12357cf3c7fdccn,
    0xffe5caca7e10e4e61c3624eaa0941cd0n,
    0xffcb9843d60f6159c9db58835c926644n,
    0xff973b41fa98c081472e6896dfb254c0n,
    0xff2ea16466c96a3843ec78b326b52861n,
    0xfe5dee046a99a2a811c461f1969c3053n,
    0xfcbe86c7900a88aedcffc83b479aa3a4n,
    0xf987a7253ac413176f2b074cf7815e54n,
    0xf3392b0822b70005940c7a398e4b70f3n,
    0xe7159475a2c29b7443b29c7fa6e889d9n,
    0xd097f3bdfd2022b8845ad8f792aa5825n,
    0xa9f746462d870fdf8a65dc1f90e061e5n,
    0x70d869a156d2a1b890bb3df62baf32f7n,
    0x31be135f97d08fd981231505542fcfa6n,
    0x9aa508b5b7a84e1c677de54f3e99bc9n,
    0x5d6af8dedb81196699c329225ee604n,
    0x2216e584f5fa1ea926041bedfe98n,
    0x48a170391f7dc42444e8fa2n
]

const MAX_UINT256 = 2n ** 256n - 1n

/**
 * Square-root price at a tick, as Uniswap TickMath.getSqrtRatioAtTick
 * @param {number} tick - integer tick in [MIN_TICK, MAX_TICK]
 * @returns {bigint} - sqrt(1.0001 ^ tick) as a Q64.96 number
 */
function getSqrtRatioAtTick(tick) {
    if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK)
        throw new Error(`Tick out of range: ${tick}`)
    const absTick = Math.abs(tick)
    let ratio = (absTick & 1) !== 0 ? RATIO_MULTIPLIERS[0] : 0x100000000000000000000000000000000n
    for (let i = 1; i < RATIO_MULTIPLIERS.length; i++) {
        if ((absTick & (1 << i)) !== 0) {
            ratio = (ratio * RATIO_MULTIPLIERS[i]) >> 128n
        }
    }
    if (tick > 0) {
        ratio = MAX_UINT256 / ratio
    }
    //Q128.128 to Q128.96, rounding up
    return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n)
}

/**
 * Amount of token0 between two square-root prices, rounded down (SqrtPriceMath.getAmount0Delta)
 * @param {bigint} sqrtA - square-root price, Q64.96
 * @param {bigint} sqrtB - square-root price, Q64.96
 * @param {bigint} liquidity - liquidity
 * @returns {bigint}
 */
function getAmount0Delta(sqrtA, sqrtB, liquidity) {
    if (sqrtA > sqrtB) {
        [sqrtA, sqrtB] = [sqrtB, sqrtA]
    }
    if (sqrtA <= 0n)
        throw new Error('Square-root price must be positive')
    return ((liquidity << 96n) * (sqrtB - sqrtA) / sqrtB) / sqrtA
}

/**
 * Amount of token1 between two square-root prices, rounded down (SqrtPriceMath.getAmount1Delta)
 * @param {bigint} sqrtA - square-root price, Q64.96
 * @param {bigint} sqrtB - square-root price, Q64.96
 * @param {bigint} liquidity - liquidity
 * @returns {bigint}
 */
function getAmount1Delta(sqrtA, sqrtB, liquidity) {
    if (sqrtA > sqrtB) {
        [sqrtA, sqrtB] = [sqrtB, sqrtA]
    }
    return liquidity * (sqrtB - sqrtA) / Q96
}

module.exports = {MIN_TICK, MAX_TICK, Q96, getSqrtRatioAtTick, getAmount0Delta, getAmount1Delta}
