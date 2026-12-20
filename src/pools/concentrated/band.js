const {MIN_TICK, MAX_TICK, getSqrtRatioAtTick, getAmount0Delta, getAmount1Delta} = require('./tick-math')

/**
 * Width of the band of a concentrated pool. Every node must run the same `spacings` or their aggregates diverge; `margin` only decides how much is read, so nodes may differ in it.
 * - spacings: tick spacings counted below and above the active range
 * - margin: extra tick spacings read beyond the band so the band stays covered when the price moves between the tick request and the pool read
 */
const DEFAULT_BAND_SETTINGS = {
    spacings: 8,
    margin: 1
}

/**
 * Merge caller-supplied overrides over the default band settings
 * @param {any} [raw] - overrides from the caller's options object
 * @returns {{spacings: number, margin: number}}
 */
function resolveBandSettings(raw) {
    const settings = {...DEFAULT_BAND_SETTINGS}
    if (!raw || typeof raw !== 'object')
        return settings
    const ignored = []
    for (const key of Object.keys(raw)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULT_BAND_SETTINGS, key)) {
            ignored.push(key)
            continue
        }
        const value = raw[key]
        if (value === undefined)
            continue
        const min = key === 'spacings' ? 1 : 0
        if (!Number.isInteger(value) || value < min)
            throw new Error(`Invalid concentrated band value for ${key}: ${value}`)
        settings[key] = value
    }
    if (settings.spacings + settings.margin > 99)
        throw new Error(`Invalid concentrated band: spacings + margin must not exceed 99, got ${settings.spacings + settings.margin}`)
    //an unknown setting changes nothing nodes could disagree about, so it is warned about once instead of rejected
    if (ignored.length > 0)
        console.warn({msg: 'Unknown concentrated band settings ignored', settings: ignored.join(', ')})
    return settings
}

/**
 * Lower tick of the active range: the tick rounded toward minus infinity to a multiple of the spacing
 * @param {number} tick - current pool tick
 * @param {number} spacing - tick spacing
 * @returns {number}
 */
function activeRangeLower(tick, spacing) {
    return Math.floor(tick / spacing) * spacing
}

/**
 * Initialized ticks that the band walk may cross: a - (N - 1)s … a + Ns
 * @param {number} tick - current pool tick
 * @param {number} spacing - tick spacing
 * @param {number} spacings - band width N in tick spacings
 * @returns {number[]} 2N ticks, ascending
 */
function bandCrossingTicks(tick, spacing, spacings) {
    const a = activeRangeLower(tick, spacing)
    const ticks = []
    for (let k = -(spacings - 1); k <= spacings; k++) {
        ticks.push(a + k * spacing)
    }
    return ticks
}

function clampTick(tick) {
    return Math.min(MAX_TICK, Math.max(MIN_TICK, tick))
}

/**
 * Amounts of both tokens a concentrated pool offers within N tick spacings of its price
 * @param {{sqrtPriceX96: bigint, tick: number, spacing: number, liquidity: bigint, nets: Map<number, bigint>, spacings: number}} params -
 * pool state; `nets` maps an initialized tick to its liquidityNet, a missing tick has net 0
 * @returns {{amount0: bigint, amount1: bigint, lowerTick: number, upperTick: number, ranges: Array<[number, bigint, bigint, bigint]>}|null} `ranges`:
 * [lower tick, liquidity, token0, token1] of each tick range of the band, from the lowest up; null when the active liquidity would become negative
 */
function bandAmounts({sqrtPriceX96, tick, spacing, liquidity, nets, spacings}) {
    const a = activeRangeLower(tick, spacing)
    const netAt = t => nets.get(t) || 0n
    //token0 on the way up: from the price through a + s … a + Ns to a + (N + 1)s
    let amount0 = 0n
    const up = []
    let L = liquidity
    let cur = sqrtPriceX96
    for (let k = 1; k <= spacings + 1; k++) {
        const next = getSqrtRatioAtTick(clampTick(a + k * spacing))
        const offered = getAmount0Delta(cur, next, L)
        amount0 += offered
        up.push([clampTick(a + (k - 1) * spacing), L, offered, 0n])
        cur = next
        if (k <= spacings) {
            L += netAt(a + k * spacing)
            if (L < 0n)
                return null
        }
    }
    //token1 on the way down: from the price through a … a - (N - 1)s to a - Ns
    let amount1 = 0n
    const down = []
    L = liquidity
    cur = sqrtPriceX96
    for (let k = 0; k <= spacings; k++) {
        const next = getSqrtRatioAtTick(clampTick(a - k * spacing))
        const offered = getAmount1Delta(next, cur, L)
        amount1 += offered
        down.push([clampTick(a - k * spacing), L, 0n, offered])
        cur = next
        if (k < spacings) {
            L -= netAt(a - k * spacing)
            if (L < 0n)
                return null
        }
    }
    //the range of the price is the first of both ways, with token0 above the price and token1 below it
    const [active, ...above] = up
    const [{3: below}, ...lower] = down
    active[3] = below
    return {
        amount0,
        amount1,
        lowerTick: clampTick(a - spacings * spacing),
        upperTick: clampTick(a + (spacings + 1) * spacing),
        ranges: [...lower.reverse(), active, ...above]
    }
}

module.exports = {
    DEFAULT_BAND_SETTINGS,
    resolveBandSettings,
    activeRangeLower,
    bandCrossingTicks,
    bandAmounts
}
