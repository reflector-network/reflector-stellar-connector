# @reflector/stellar-connector

> Stellar asset price feed connector for Reflector backend

Given a base asset, a list of tracked assets and a run of one-minute periods, this package returns a `{volume, quoteVolume}` pair per (period, asset) denominated in the base asset. One observation feeds those pairs: AMM pool reserves (Aqua constant-product, stableswap and concentrated; SushiSwap V3; classic Stellar liquidity pools) counted as volume at the pool's implied price.

Every node in the cluster runs this connector independently and the node keeps only the values a **majority of nodes report byte-identically**, so everything here is written to be deterministic across nodes.

## Installation

Node.js >= 22.12. Peer dependency: `@stellar/stellar-sdk >= 17`.

```json
{
  "dependencies": {
    "@reflector/stellar-connector": "github:reflector-network/reflector-stellar-connector#v4.3.0"
  }
}
```

## RPC requirements

The Stellar RPC endpoints passed to `init` must expose `getTransaction`, `getLedgerEntries` and `simulateTransaction`. Ledger info is derived from a `getTransaction` on the all-zero hash; `getLatestLedger` is not used. Without `getLedgerEntries` there is no pool data at all.

Every request has a 15 s deadline and is tried on each URL in turn, up to three rounds. The requests of a pool snapshot also share one end time (see "Pool snapshot"). It starts at the URL that answered last; that preference expires ten minutes after it was set, so the configured order, primary first, is tried again. A first URL that hangs therefore costs one deadline, not one per request.

## Usage

```js
const StellarProvider = require('@reflector/stellar-connector')

const provider = new StellarProvider()
await provider.init({
    rpcUrls: ['https://rpc.example.org'],
    network: 'Public Global Stellar Network ; September 2015',
    cacheDir: '/var/reflector/cache'
})

const data = await provider.getPriceData({
    baseAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    assets: ['AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA', 'XLM'],
    from: 1780009200, //seconds, start of the first period
    period: 60,       //seconds; must equal the cache period, which is 60
    count: 5,         //number of periods
    simSource: 'GDLMOS3LF2CRRFCWDJ6TX3YIEYBBTZGAF3BSSEXOXFZWYHSCOHT6DRFX',
    crossAssets: ['XLM']
})
//data[periodIndex][assetIndex] === [{volume: 123n, quoteVolume: 456n, ts: 1780009200}]
//price = volume * 10n ** 14n / quoteVolume

await provider.dispose() //stops the pool worker and waits for an in-flight tick
```

`volume` is always the base-asset side and `quoteVolume` the tracked-asset side, both `BigInt` at 14 decimals. `dispose()` returns a promise; `init()` disposes a cache built by an earlier `init()`.

## Pool providers

`getPriceData({options: {sources}})` chooses the pool providers and their settings. reflector-node passes a data source's `providers` block here, so for a Stellar source it is set in `app.config.json`:

```json
"providers": {
  "AQUA": {"aquaListUrl": "https://amm-api.aqua.network/pools/?size=500"},
  "STELLAR_LIQUIDITY": {},
  "SUSHISWAP": {"factoryContract": "CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF"}
}
```

- Without `sources`, all three providers run with their defaults. An object runs only the providers it names; `{}` runs none, so no asset has a volume. An array of names runs those providers with default settings. An unknown name is warned about and ignored.
- `aquaListUrl` is the full URL of the first page of the Aqua pool list and is requested exactly as given (default `https://amm-api.aqua.network/pools/?size=500`, `https` only). The default list indexes pubnet only, so on any other network Aqua runs only when `aquaListUrl` is set for it — for testnet, `https://amm-api-testnet.aqua.network/pools/?size=500`; without it the provider finds no pools there. Every URL keeps its own list, hourly refresh and failure cooldown, so a node pricing pubnet and testnet at once never mixes the two. The lists are kept in `<cacheDir>/aqua-pools.json`, each with the URL it came from: when a refresh fails the last list from the same URL is used, a list from another URL never is, and a URL not loaded before is loaded at once.
- `factoryContract` is the SushiSwap V3 factory contract id (default `CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF`).
- An unset setting takes its default. An invalid one fails that provider instead of falling back to the default.
- **Every node of a cluster must use the same `providers` block.** A node that differs reports different volumes and loses its vote for those minutes. To stop using a provider that broke — for example SushiSwap after its factory is removed — change the block on every node.

## How a period is priced

- **Pool snapshot.** A period's pool reserves are the state at the last ledger that closed before the period's end; a ledger closing exactly at a boundary belongs to the next period. A worker starts 5 s before each minute boundary T and every 500 ms reads the latest ledger and its close time; on each new ledger it asks for the current ticks of the concentrated pools (see "Concentrated pools" below), then reads every tracked pool with `getLedgerEntries` and keeps the ledger the answer was served at. Pools are read in requests of at most 200 entries, sent in parallel; a request holds whole pools only, so a pool's entries always come from one answer. The ledger request 1 was served at is the ledger of the read, and a request served at another ledger is dropped with its pools (logged as `Pool read: requests served at another ledger were dropped`); a read that dropped pools, or that does not cover the band of a concentrated pool, does not count its ledger as read, so the next poll reads it again and the reads of one ledger are merged (a pool read twice takes the later read, unless that read does not cover its band); a request that fails fails the read. A read at ledger N is inside the period once a ledger at or after N is seen closing before T, and it is the period's last ledger when the first ledger seen closing at or after T is N + 1. Anything else leaves the period without a snapshot: no proven read, a ledger of the period that was never read, or no ledger closing at or after T within 10 s. An entry's `lastModifiedLedgerSeq` plays no part: a pool untouched for days is read with its current reserves, which are its state at the served ledger. The snapshot is stored with the period T closes and logged (`Pool reserves snapshot`) with the served ledger, each pool's reserves and `readyAfterMs`, the time by the node's clock from T to the moment the snapshot was ready. Until the first `getPriceData` call the tracked pools are unknown and no snapshot is taken, and `getPriceData` waits for a running tick before it reads. Nothing new is read later than 10 s after T, and a request still running 14 s after T is cancelled, so a tick is over before `reflector-node` asks at T+15 s, also when the RPC does not answer; that period then has no pool snapshot. Polling the RPC every 500 ms from 5 s before each boundary until a ledger past it appears costs about 20 extra light requests per minute per network, and each read of the pools is two or three `getLedgerEntries` requests, which matters on rate-limited RPC providers.
- **Liquidity floor.** A pool must hold at least `minBaseVolume` whole units (default `1000`) of the base asset of the call to contribute anything. On the direct path that is the pool's base-side reserve. On the path through a cross asset the pools hold the cross asset, so the floor is the same amount of the base asset at the cross rate of the period: a pool counts when its cross-asset side is worth at least `minBaseVolume` units of the base asset. The cross rate comes from the pools of the cross asset against the base asset in the same snapshot, and those pools are measured on their base-asset side; a period with none of them above the floor has no volume on that path. It is not dollars and not TVL, and the other side of a pool is never measured. The line `Pool volumes applied` carries the floor of each asset: `floor`, in units of the measured reserve with 14 decimals, and `floorSide`, the reserve that was measured (`base` or `quote`). A pool below the floor is dropped whole, so the reserves it still holds leave the period with it. It stops a dust pool pricing an asset. A candidate whose implied price or quote reserve is not positive is rejected separately as malformed — that is a check on unusable input, not a guard.

  Every pool above the floor is summed into a single volume-weighted pair (`volume = Σ base`, `quoteVolume = Σ quote`), so the published price `Σ base / Σ quote` is the base-weighted harmonic mean of the pools' implied prices. Nothing is outvoted and nothing is rescaled — but **passing the floor is not the same as counting.** `AssetVolumesAccumulator` drops a pool with *either* side below `MIN_VOLUME` (`1e9` raw, `1e-5` whole units), so a pool the floor admits can contribute exactly nothing: measured, a 2000-unit pool with `999999999` raw on the quote side is accepted by the floor and adds nothing, while at `1000000000` raw it adds both sides.

  `minBaseVolume` can be overridden per call through `getPriceData({options: {poolGuards: {minBaseVolume: n}}})`, but it is part of the consensus contract: a node running a different floor reports different numbers and is dropped from the cluster majority. Change it everywhere or nowhere. Unknown keys are named in a single warning and ignored.
- **Concentrated pools** (SushiSwap V3 and Aqua concentrated) count the tokens they offer inside a band around their price, not their whole balances. The band is the pool's active tick range, `[a, a + s)` with `a` the current tick rounded down to a multiple of the tick spacing `s`, plus `spacings` spacings below and above it, and it ends sooner where a tick's price is more than `maxPercent` percent from the price of the pool's current tick. That limit is a distance in ticks from the current tick, found in integer arithmetic: the largest `d` with `1.0001^d <= 1 + maxPercent/100` upward and the largest `d` with `1.0001^-d >= 1 - maxPercent/100` downward, which is 295 ticks up and 304 down for 3 %. The nearer edge ends the band on each side, and a tick range the limit lies in is counted up to the limit. A pool whose `spacings` tick ranges end inside the limit is counted as without it. The amounts are the tokens the pool gives while its price moves to the edges of the band (token0 going up, token1 going down), worked out from the active liquidity and the `liquidity_net` of each initialized tick crossed, in integer arithmetic rounded down. Each tick range is counted with the smallest liquidity met on the way from the price to that range, the range of the price included, so the weight of a pool follows the liquidity at its price and is never more than the tokens the pool offers. A pool with no liquidity at its price counts nothing and is left out. The log line of a pool carries both amounts: `bandOffered`, the tokens the pool gives while its price moves to the edges of the band, and `bandAmounts`, the tokens it is counted with. A tick entry the RPC returns as archived is used with the values it holds. The pool's price stays its current price. The liquidity floor and the weight of the pool in the sum use the band amounts. A pool that is counted with nothing on one side of its band is left out, also when it offers tokens there.

  Each read takes two steps. The first asks for the instances of the pools that can be concentrated, to learn their current ticks; pools already seen not to be concentrated are not asked. The second reads every pool, each concentrated pool's instance and its tick entries in the same request, around the tick of the first step with `margin` extra spacings on each side. Only the second step is priced, so a ledger closing between the two steps does not mix two states. A tick key missing from the answer is an uninitialized tick. When the band of a pool is not covered by the entries read — a ledger closed between the steps and the price moved further than the margin, or the first step failed — the ledger is read again on the next poll. A pool still not covered when the period's last ledger is over is left out of the period (logged as `Concentrated pool left out of the read: band not covered`). A pool whose tick data is not consistent is left out with a warning (`Concentrated pool left out: tick data not consistent`); so is a pool whose stored price does not lie inside its stored tick, from the price of that tick to the price of the next one, both included. The log line of each concentrated pool (`Pool data processed`, or the line that says why it was left out) carries `bandTick`, the tick of the first step, and `tickEntries`, the number of tick entries `requested` and `found`. An Aqua entry holds 16 ticks and a SushiSwap entry one, and not every tick has an entry, so `found` is often lower than `requested`. `Pool data processed` and the line of a pool with nothing on one side of its band also carry `ranges`: for each tick range of the band, from the lowest up, `[lower tick, liquidity, token0, token1]`. The tokens are in the smallest unit of each token, like `bandAmounts`, and add up to `bandOffered`. `bandTicks` are the two edges of the band, and where the limit ends the band the lowest and the highest entry of `ranges` are a part of their tick range.

  `spacings` and `maxPercent` are part of the consensus contract like `minBaseVolume`: every node of a cluster must run the same values and the same connector version. `margin` only decides which entries are read; the entries read are those of `spacings` tick ranges, also where the limit needs fewer.

  It is set per call through `getPriceData({options: {concentratedBand: {spacings: n, margin: m, maxPercent: p}}})`, beside `poolGuards`. Defaults are `spacings: 8`, `margin: 1` and `maxPercent: 3`. `spacings` and `margin` are integers, `spacings` is at least 1, `margin` at least 0, and `spacings + margin` at most 99; `maxPercent` is a number above 0 and at most 50 with at most two decimals; any other value rejects the call. Unknown keys are named in a single warning and ignored.
- **DEX trades** are not counted, and transactions are not loaded. A period that has no pool snapshot has no volume, and `getPriceData` logs `No pool snapshot for period` for it. When none of the periods a call asks for has a pool snapshot, `getPriceData` rejects with `No pool snapshot for the requested periods: <reason>`, so the caller sees a failed fetch and not an empty one; the reason is why the newest of those periods has none (`no ledger past the boundary`, `ledger gap`, `no proven read`, `pool set not known yet` before the first call, or `none was taken`). A snapshot that holds no pools is a snapshot. An asset with no pool above the floor has no volume.
- **Stableswap amplification** is interpolated from the period timestamp, never from the node's clock.
- **Aqua pool list** is refreshed hourly from `aquaListUrl` (see "Pool providers") with a 10 s deadline, a 5 MiB body cap, no redirects and host-pinned pagination, and persisted to `<cacheDir>/aqua-pools.json`. A list that stops before its end — a next page on another host, more than 20 pages or 5000 pools — is a failed refresh, not a shorter list. The API's declared token pair must match the pair in the pool's own contract storage, and token decimals come from the token contracts (`decimals()`) whenever they are known; a token with no metadata at all falls back to the value the pool declares, or to `7` when the pool declares none either. (Calling `getPriceData` without `simSource` does *not* reach it — `updateTokenMeta`'s `accountId` is a default parameter, so an omitted argument still uses the default account. Only an explicit falsy value returns early.) A `decimals()` call that *fails* does not reach the fallback either: it records a marker, `resolveDigits` returns `null`, and the pool is dropped. The token's Aqua and SushiSwap pools stay dropped only until the next ask: at the first fetch in a later minute for the first five failures in a row, then 60 minutes after the fifth (`updateTokenMeta` calls take turns, so at most two `decimals()` calls run at once and a token is asked once a minute however many calls overlap; a token listed twice is asked once). A warning in each fetch names the token and how many pools were left out. Pubnet by default; another network needs its own `aquaListUrl`.

## Tests

```
npm test          # offline suite; no network, no local RPC
npm run test:live # live harnesses: needs a Stellar RPC on http://localhost:8003, the Aqua API and api.stellar.expert
```

The `get-price` live suite writes diagnostics to the OS temp directory (override with `STELLAR_CONNECTOR_LOG_FILE`).

