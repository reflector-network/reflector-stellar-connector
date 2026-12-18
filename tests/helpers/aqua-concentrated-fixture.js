const {xdr, Address, nativeToScVal} = require('@stellar/stellar-sdk')
const {FIXTURE_TOKEN0, FIXTURE_TOKEN1} = require('./sushi-fixture')

const AQUA_FIXTURE_POOL = 'CCJHUCHZ2DC6MP7LMGQJYSENNTGIFWU4J4TCGFYYDLAC5LTD4YMF6HSQ'

//Aqua keys are one-element vectors
function vecKey(name) {
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)])
}

function storageEntry(name, val) {
    return new xdr.ScMapEntry({key: vecKey(name), val})
}

/**
 * Build a base64 LedgerEntryData for an Aqua concentrated pool contract instance
 * @param {object} [overrides] - tick, sqrtPriceX96, liquidity, tickSpacing, reserve0, reserve1
 * @return {string}
 */
function buildAquaConcentratedInstance(overrides = {}) {
    const {
        tick = 4,
        sqrtPriceX96 = 79246271960821347022979480869n,
        liquidity = 73454788806576n,
        tickSpacing = 20,
        reserve0 = 339858211057n,
        reserve1 = 371002106059n
    } = overrides
    const slot0 = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({key: xdr.ScVal.scvSymbol('sqrt_price_x96'), val: nativeToScVal(sqrtPriceX96, {type: 'u256'})}),
        new xdr.ScMapEntry({key: xdr.ScVal.scvSymbol('tick'), val: xdr.ScVal.scvI32(tick)})
    ])
    const storage = [
        storageEntry('Liquidity', nativeToScVal(liquidity, {type: 'u128'})),
        storageEntry('Reserve0', nativeToScVal(reserve0, {type: 'u128'})),
        storageEntry('Reserve1', nativeToScVal(reserve1, {type: 'u128'})),
        storageEntry('Slot0', slot0),
        storageEntry('TickSpacing', xdr.ScVal.scvI32(tickSpacing)),
        storageEntry('Token0', new Address(FIXTURE_TOKEN0).toScVal()),
        storageEntry('Token1', new Address(FIXTURE_TOKEN1).toScVal())
    ]
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(AQUA_FIXTURE_POOL).toScAddress(),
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
 * Build a base64 LedgerEntryData for an Aqua tick chunk (persistent, key ["TickChunk", i32]): 16 elements of
 * [fee_growth_outside_0, fee_growth_outside_1, liquidity_gross, liquidity_net]
 * @param {number} chunk - chunk index
 * @param {Object<number, bigint>|Map<number, bigint>} netsByIndex - liquidity_net by element index 0..15; the others are 0
 * @param {string} [pool] - pool contract id
 * @return {string}
 */
function buildAquaChunkEntry(chunk, netsByIndex = {}, pool = AQUA_FIXTURE_POOL) {
    const nets = netsByIndex instanceof Map ? netsByIndex : new Map(Object.entries(netsByIndex).map(([k, v]) => [Number(k), v]))
    const elements = []
    for (let i = 0; i < 16; i++) {
        const net = nets.get(i) || 0n
        elements.push(xdr.ScVal.scvVec([
            nativeToScVal(0n, {type: 'u256'}),
            nativeToScVal(0n, {type: 'u256'}),
            nativeToScVal(net < 0n ? -net : net, {type: 'u128'}),
            nativeToScVal(net, {type: 'i128'})
        ]))
    }
    const entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(pool).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('TickChunk'), xdr.ScVal.scvI32(chunk)]),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvVec(elements)
    }))
    return entry.toXdr('base64')
}

module.exports = {
    buildAquaConcentratedInstance,
    buildAquaChunkEntry,
    AQUA_FIXTURE_POOL
}
