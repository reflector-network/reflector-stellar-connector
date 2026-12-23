const {MIN_TICK, MAX_TICK, getSqrtRatioAtTick, getAmount0Delta, getAmount1Delta} = require('./tick-math')

/**
 * Width of the band of a concentrated pool. Every node must run the same `spacings` and `maxPercent` or their aggregates diverge; `margin` only decides how much is read, so nodes may differ in it.
 * - spacings: tick spacings counted below and above the active range
 * - margin: extra tick spacings read beyond the band so the band stays covered when the price moves between the tick request and the pool read
 * - maxPercent: the band ends where the price of a tick is this many percent from the price of the pool's current tick, when that is nearer than `spacings`
 */
const DEFAULT_BAND_SETTINGS = {
    spacings: 8,
    margin: 1,
    maxPercent: 3
}

//largest maxPercent a band takes
const MAX_PERCENT = 50

const Q192 = 2n ** 192n

/**
 * Whether a value is a percent the band takes: a number above 0, at most MAX_PERCENT, with at most two decimals
 * @param {any} value - value to check
 * @returns {boolean}
 */
function isValidPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_PERCENT)
        return false
    return Math.abs(value * 100 - Math.round(value * 100)) < 1e-9
}

/**
 * Merge caller-supplied overrides over the default band settings
 * @param {any} [raw] - overrides from the caller's options object
 * @returns {{spacings: number, margin: number, maxPercent: number}}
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
        if (key === 'maxPercent') {
            if (!isValidPercent(value))
                throw new Error(`Invalid concentrated band value for ${key}: ${value}`)
            settings[key] = value
            continue
        }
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

//tick distances of a percent, by the percent in hundredths
const limitTicksByHundredths = new Map()

/**
 * The largest distance in ticks that passes a test; the test passes at 0 and fails from some distance on
 * @param {function(number): boolean} passes - test of a distance
 * @returns {number}
 */
function largestDistance(passes) {
    let low = 0
    let high = MAX_TICK
    while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (passes(middle)) {
            low = middle
        } else {
            high = middle - 1
        }
    }
    return low
}

/**
 * How far, in ticks, a tick can be from the current tick with its price still within a percent of the current tick's
 * price. Integer math only: 1.0001^d is the square of the square-root price at tick d
 * @param {number} maxPercent - percent, with at most two decimals
 * @returns {{up: number, down: number}} the largest d with 1.0001^d <= 1 + p, and the largest d with 1.0001^-d >= 1 - p
 */
function limitTicks(maxPercent) {
    const hundredths = Math.round(maxPercent * 100)
    let limit = limitTicksByHundredths.get(hundredths)
    if (!limit) {
        const upper = (10000n + BigInt(hundredths)) * Q192
        const lower = (10000n - BigInt(hundredths)) * Q192
        limit = {
            up: largestDistance(d => getSqrtRatioAtTick(d) ** 2n * 10000n <= upper),
            down: largestDistance(d => getSqrtRatioAtTick(-d) ** 2n * 10000n >= lower)
        }
        limitTicksByHundredths.set(hundredths, limit)
    }
    return {...limit}
}

/**
 * Whether a square-root price lies inside a tick: from the price of the tick to the price of the next tick, both
 * included. A pool whose price moved down onto a tick stores the tick below it with the price of that tick, which is
 * the upper bound here. The highest tick has no tick above it, so only its lower bound applies
 * @param {number} tick - tick
 * @param {bigint} sqrtPriceX96 - square-root price, Q64.96
 * @returns {boolean}
 */
function isPriceInsideTick(tick, sqrtPriceX96) {
    if (sqrtPriceX96 < getSqrtRatioAtTick(tick))
        return false
    return tick >= MAX_TICK || sqrtPriceX96 <= getSqrtRatioAtTick(tick + 1)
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
 * Amounts of both tokens a concentrated pool offers inside its band. The band reaches N tick spacings beyond the range of
 * the price, and not further than `maxPercent` percent from the price of the current tick; a tick range the limit lies
 * in is counted up to the limit
 * @param {{sqrtPriceX96: bigint, tick: number, spacing: number, liquidity: bigint, nets: Map<number, bigint>, spacings: number, maxPercent: number}} params -
 * pool state; `nets` maps an initialized tick to its liquidityNet, a missing tick has net 0; without `maxPercent` the band has no limit in percent
 * @returns {{amount0: bigint, amount1: bigint, counted0: bigint, counted1: bigint, lowerTick: number, upperTick: number, ranges: Array<[number, bigint, bigint, bigint]>}|null}
 * `amount0` and `amount1`: the tokens the pool offers inside the band; `counted0` and `counted1`: the tokens the pool is counted with, each step
 * taken with the smallest liquidity met on the way from the price to it, the range of the price included; `lowerTick`
 * and `upperTick`: the edges of the band; `ranges`: [lower tick, liquidity, token0, token1] of each step of the band, from the lowest up, the step at an
 * edge being a part of its tick range when the limit ends the band; null when the active liquidity would become negative
 */
function bandAmounts({sqrtPriceX96, tick, spacing, liquidity, nets, spacings, maxPercent}) {
    const a = activeRangeLower(tick, spacing)
    const netAt = t => nets.get(t) || 0n
    let upper = a + (spacings + 1) * spacing
    let lower = a - spacings * spacing
    if (maxPercent !== undefined) {
        const limit = limitTicks(maxPercent)
        upper = Math.min(upper, tick + limit.up)
        lower = Math.max(lower, tick - limit.down)
    }
    upper = clampTick(upper)
    lower = clampTick(lower)
    //token0 on the way up: from the price through the borders a + s, a + 2s … to the upper edge
    let amount0 = 0n
    let counted0 = 0n
    const up = []
    let L = liquidity
    //the smallest liquidity met so far on this way: a step is counted with it
    let thinnest = liquidity
    let cur = sqrtPriceX96
    for (let k = 1; ; k++) {
        const border = a + k * spacing
        const end = Math.min(border, upper)
        const next = getSqrtRatioAtTick(end)
        //the amount functions take a distance without its sign: a step that does not go up offers nothing
        const offered = next > cur ? getAmount0Delta(cur, next, L) : 0n
        amount0 += offered
        if (next > cur)
            counted0 += thinnest === L ? offered : getAmount0Delta(cur, next, thinnest)
        up.push([clampTick(a + (k - 1) * spacing), L, offered, 0n])
        if (next > cur)
            cur = next
        //no liquidity change at an edge
        if (end >= upper)
            break
        L += netAt(border)
        if (L < 0n)
            return null
        if (L < thinnest)
            thinnest = L
    }
    //token1 on the way down: from the price through the borders a, a - s … to the lower edge
    let amount1 = 0n
    let counted1 = 0n
    const down = []
    L = liquidity
    thinnest = liquidity
    cur = sqrtPriceX96
    for (let k = 0; ; k++) {
        const border = a - k * spacing
        const end = Math.max(border, lower)
        const next = getSqrtRatioAtTick(end)
        const offered = next < cur ? getAmount1Delta(next, cur, L) : 0n
        amount1 += offered
        if (next < cur)
            counted1 += thinnest === L ? offered : getAmount1Delta(next, cur, thinnest)
        down.push([end, L, 0n, offered])
        if (next < cur)
            cur = next
        if (end <= lower)
            break
        L -= netAt(border)
        if (L < 0n)
            return null
        if (L < thinnest)
            thinnest = L
    }
    //the range of the price is the first of both ways, with token0 above the price and token1 below it
    const [active, ...above] = up
    const [{0: activeLower, 3: below}, ...below1] = down
    active[0] = activeLower
    active[3] = below
    return {
        amount0,
        amount1,
        counted0,
        counted1,
        lowerTick: lower,
        upperTick: upper,
        ranges: [...below1.reverse(), active, ...above]
    }
}

module.exports = {
    DEFAULT_BAND_SETTINGS,
    resolveBandSettings,
    activeRangeLower,
    bandCrossingTicks,
    bandAmounts,
    limitTicks,
    isPriceInsideTick
}
