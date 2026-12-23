/*eslint-disable no-undef */
const {encodeAssetContractId} = require('../src/utils')

//the pools are given by the cache of each test: discovery has nothing to find
jest.mock('../src/pools', () => ({
    ...jest.requireActual('../src/pools'),
    getPoolContracts: jest.fn((baseAsset, assets) => Promise.resolve({contracts: new Map(), validAssets: new Set(assets)}))
}))
const StellarProvider = require('../src/index')

console.debug = jest.fn()
console.info = jest.fn()
console.warn = jest.fn()
console.error = jest.fn()
console.log = jest.fn()

const NETWORK = 'Public Global Stellar Network ; September 2015'
const USDC = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const AQUA = 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA'
const [XLM_TOKEN, USDC_TOKEN, AQUA_TOKEN] = ['XLM', USDC, AQUA].map(asset => encodeAssetContractId(asset, NETWORK))
const unit = 10n ** 14n
const FROM = 1780009200

/**
 * A provider whose one period holds the given pools
 * @param {object[]} pools - pools of the period
 * @returns {StellarProvider}
 */
function providerWith(pools) {
    const provider = new StellarProvider()
    provider.connector = {network: NETWORK}
    provider.cache = {
        period: 60,
        updateTokenMeta: async () => {},
        whenIdle: async () => {},
        updateCache: async () => {},
        hasPoolDataForPeriod: () => true,
        getSnapshotFailure: () => null,
        getPoolVolumesForPeriod: () => pools
    }
    return provider
}

//8 XLM for 1 USDC: 1,000 USDC are 8,000 XLM
const rate = {poolId: 'rate', tokens: [XLM_TOKEN, USDC_TOKEN], reserves: [80000n * unit, 10000n * unit]}
const priceOf = pools => providerWith(pools)
    .getPriceData({baseAsset: USDC, assets: [AQUA], from: FROM, period: 60, count: 1, crossAssets: ['XLM']})

describe('getPriceData: the floor on the path through a cross asset', () => {
    test('a pool worth less than 1,000 units of the base asset gives the asset no volume', async () => {
        const data = await priceOf([rate, {poolId: 'p', tokens: [XLM_TOKEN, AQUA_TOKEN], reserves: [5000n * unit, 300000n * unit]}])
        expect(data[0][0][0]).toMatchObject({volume: 0n, quoteVolume: 0n})
    })

    test('a pool worth 1,000 units of the base asset counts, restated in the base asset', async () => {
        const data = await priceOf([rate, {poolId: 'p', tokens: [XLM_TOKEN, AQUA_TOKEN], reserves: [8000n * unit, 480000n * unit]}])
        expect(data[0][0][0]).toMatchObject({volume: 1000n * unit, quoteVolume: 480000n * unit})
    })
})
