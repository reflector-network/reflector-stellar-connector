const {xdr, Address, nativeToScVal} = require('@stellar/stellar-sdk')

const FIXTURE_POOL = 'CAKWXQDEVVUF2ABUEM3M2G7QJGJNDZNNVXJZYG4Z4QP6K54QTWV4DW2S'
const FIXTURE_TOKEN0 = 'CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF'
const FIXTURE_TOKEN1 = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'

function mapEntry(key, val) {
    return new xdr.ScMapEntry({key: xdr.ScVal.scvSymbol(key), val})
}

/**
 * Build a base64 LedgerEntryData for a SushiSwap pool contract instance
 * @param {object} [overrides] - sqrtPriceX96, balance0, balance1, token0, token1, liquidity, tick, tickSpacing overrides
 * @return {string}
 */
function buildSushiPoolInstance(overrides = {}) {
    const {
        sqrtPriceX96 = 2n ** 97n, //sqrt(price) = 2, price = 4.0 token1 per token0
        balance0 = 500000000n, //50.0 at 7 decimals
        balance1 = 1000000000n, //100.0 at 7 decimals
        token0 = FIXTURE_TOKEN0,
        token1 = FIXTURE_TOKEN1,
        liquidity = 73454788806576n,
        tick = 13862,
        tickSpacing = 10
    } = overrides
    const params = xdr.ScVal.scvMap([
        mapEntry('factory', new Address('CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF').toScVal()),
        mapEntry('fee', xdr.ScVal.scvU32(500)),
        mapEntry('tick_spacing', xdr.ScVal.scvI32(tickSpacing)),
        mapEntry('token0', new Address(token0).toScVal()),
        mapEntry('token1', new Address(token1).toScVal())
    ])
    const pstate = xdr.ScVal.scvMap([
        mapEntry('liquidity', nativeToScVal(liquidity, {type: 'u128'})),
        mapEntry('slot0', xdr.ScVal.scvMap([
            mapEntry('sqrt_price_x96', nativeToScVal(sqrtPriceX96, {type: 'u256'})),
            mapEntry('tick', xdr.ScVal.scvI32(tick))
        ]))
    ])
    const bline = xdr.ScVal.scvMap([
        mapEntry('balance0', nativeToScVal(balance0, {type: 'i128'})),
        mapEntry('balance1', nativeToScVal(balance1, {type: 'i128'}))
    ])
    const storage = [
        mapEntry('params', params),
        mapEntry('pstate', pstate),
        mapEntry('bline', bline),
        mapEntry('schema_v', xdr.ScVal.scvU32(1)) //extra key the extractor must tolerate
    ]
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(FIXTURE_POOL).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)),
            storage
        }))
    }))
    return entry.toXdr('base64')
}

/**
 * Build a base64 LedgerEntryData for a factory GetPool entry pointing at a pool address
 * @param {string} factory - factory contract id
 * @param {string} token0 - first token contract id
 * @param {string} token1 - second token contract id
 * @param {number} fee - fee tier
 * @param {string} pool - pool contract id the entry resolves to
 * @return {string}
 */
function buildGetPoolEntry(factory, token0, token1, fee, pool) {
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(factory).toScAddress(),
        key: xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol('GetPool'),
            new Address(token0).toScVal(),
            new Address(token1).toScVal(),
            xdr.ScVal.scvU32(fee)
        ]),
        durability: xdr.ContractDataDurability.persistent,
        val: new Address(pool).toScVal()
    }))
    return entry.toXdr('base64')
}

/**
 * Build a base64 LedgerEntryData for a SushiSwap tick entry (persistent, key ["Tick", i32])
 * @param {number} tick - tick index
 * @param {bigint|null} net - liquidity_net; null leaves the field out (a malformed entry)
 * @param {string} [pool] - pool contract id
 * @return {string}
 */
function buildSushiTickEntry(tick, net, pool = FIXTURE_POOL) {
    const gross = net === null ? 0n : (net < 0n ? -net : net)
    const fields = [
        mapEntry('fee_growth_outside_0_x128', nativeToScVal(0n, {type: 'u256'})),
        mapEntry('fee_growth_outside_1_x128', nativeToScVal(0n, {type: 'u256'})),
        mapEntry('initialized', xdr.ScVal.scvBool(gross !== 0n)),
        mapEntry('liquidity_gross', nativeToScVal(gross, {type: 'u128'}))
    ]
    if (net !== null)
        fields.push(mapEntry('liquidity_net', nativeToScVal(net, {type: 'i128'})))
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(pool).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Tick'), xdr.ScVal.scvI32(tick)]),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvMap(fields)
    }))
    return entry.toXdr('base64')
}

module.exports = {
    buildSushiPoolInstance,
    buildSushiTickEntry,
    buildGetPoolEntry,
    FIXTURE_POOL,
    FIXTURE_TOKEN0,
    FIXTURE_TOKEN1
}
