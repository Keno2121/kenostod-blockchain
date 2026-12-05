'use strict';

/**
 * Kaprekar Salvage — PAPER SCANNER (Uniswap v3 / PancakeSwap v3 LP NFTs)
 * =========================================================================
 * MONITOR ONLY. NO BUYER. NO TRANSACTIONS. NO CAPITAL. NO WALLET KEY.
 *
 * Scans marketplace listings for v3 LP position NFTs (BSC PancakeSwap v3,
 * Base + Arbitrum Uniswap v3), computes each position's TRUE value on-chain
 * (underlying principal from liquidity + unclaimed fees from fee growth),
 * and counts listings priced at least 15% below true value (KENO-leg
 * positions — they feed the destination directly) or 20% below (all others).
 *
 * The 7 Laws as operating rules (brainstorm 3):
 *   - Inversion: two discount thresholds — 15% for KENO-leg, 20% for the rest.
 *   - Benford: rolling first-digit distribution of listing prices; listings
 *     whose price digit is anomalous are flagged and counted (flag rate).
 *   - Kaprekar: every value is tracked in USD and KENO terms; dust is noted.
 *   - Golden Ratio / Nash / Euler / Ramanujan: settlement rules for the
 *     BUILD phase, not the paper test — recorded in the paper object only.
 *
 * Data sources (read-only): Reservoir asks API (optional RESERVOIR_API_KEY)
 * + OpenSea API v2 (needs OPENSEA_API_KEY — free key from developer.opensea.io)
 * + Rarible sell orders (optional RARIBLE_API_KEY — free key from
 * api.rarible.org/dashboard). Dec 5, 2026 diagnosis: Reservoir returns empty
 * replies from cloud egress (IP-level block, key won't fix it from Render);
 * OpenSea's getContract returns slugs for the BSC/Base position NFTs that its
 * own listings endpoint and website both 404 ("not found or inactive") — the
 * collections are inactive on OpenSea under those slugs, while Arbitrum works;
 * Rarible is reachable from cloud egress and indexes these contracts, so it
 * is the path to a live BSC/Base source once a free key is set. Without a
 * Rarible key the BSC/Base zeros remain a pipeline gap, NOT a market signal.
 * On-chain reads via PUBLIC RPC eth_call only — NO QuickNode (BSC_RPC_PRIMARY
 * is deliberately not used). Prices via CoinGecko free API; KENO at the $1.00
 * TARGET (not a peg), labelled.
 *
 * Paper run: Nov 29 -> Dec 13, 2026 (2 weeks).
 * DECISION RULE: fewer than 2 deals/month at $25+ profit = do NOT build
 * the buyer.
 *
 * Follows the FALLiquidatorPaperMonitor skeleton (constructor/init/start/
 * stop/log/getStatus) and registers in bot-server.js as
 * 'kaprekar-salvage-paper'.
 */

const { ethers } = require('ethers');
const C = require('./PaperTestCommon');

const PAPER_RUN_ENDS = '2026-12-13'; // 2-week paper run ends Dec 13, 2026
const DECISION_RULE = 'Fewer than 2 deals/month at $25+ profit = do NOT build the buyer.';
const SCAN_INTERVAL_MS = Number(process.env.SALVAGE_PAPER_SCAN_MS || 300_000); // 5 min
const MAX_VALUATIONS_PER_CYCLE = Number(process.env.SALVAGE_PAPER_MAX_VAL || 20);
const KENO_DISCOUNT = 0.15; // KENO-leg positions feed the destination — 15%
const OTHER_DISCOUNT = 0.20; // all other positions — 20%
const MIN_PROFIT_USD = 25;
const MARKETPLACE_FEE = 0.025; // OpenSea 2.5% assumption
const GAS_EST_USD = 0.50;

// ── Chains (public RPCs only — NO QuickNode) ────────────────────────────────
const CHAINS = [
  {
    key: 'bsc', name: 'BSC', chainId: 56,
    npm: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364', // PancakeSwap v3 NPM (verified)
    factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    protocol: 'PancakeSwap v3',
    rpcs: [
      'https://bsc-dataseed1.binance.org',
      'https://bsc-dataseed2.binance.org',
      'https://bsc-rpc.publicnode.com',
      'https://rpc-bsc.48.club',
    ],
    coingecko: 'binance-smart-chain',
    reservoirHost: 'https://api-bsc.reservoir.tools',
    raribleChain: 'BSC',
  },
  {
    key: 'base', name: 'Base', chainId: 8453,
    npm: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1', // Uniswap v3 NPM (official docs)
    factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    protocol: 'Uniswap v3',
    rpcs: [
      'https://base-rpc.publicnode.com',
      'https://mainnet.base.org',
      'https://base.llamarpc.com',
    ],
    coingecko: 'base',
    reservoirHost: 'https://api-base.reservoir.tools',
    raribleChain: 'BASE',
  },
  {
    key: 'arbitrum', name: 'Arbitrum', chainId: 42161,
    npm: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88', // Uniswap v3 NPM
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    protocol: 'Uniswap v3',
    rpcs: [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum-one-rpc.publicnode.com',
      'https://arbitrum.llamarpc.com',
    ],
    coingecko: 'arbitrum-one',
    reservoirHost: 'https://api-arbitrum.reservoir.tools',
    raribleChain: 'ARBITRUM',
  },
];

const NPM_ABI = [
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function factory() view returns (address)',
];
const FACTORY_ABI = ['function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)'];
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function feeGrowthGlobal0X128() view returns (uint256)',
  'function feeGrowthGlobal1X128() view returns (uint256)',
  'function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
];
const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

// ── Uniswap v3 TickMath (BigInt) ────────────────────────────────────────────
// getSqrtRatioAtTick — the standard algorithm from v3-core TickMath.
// Unit-verified locally: tick 0 -> 2^96 exactly; cross-checked live
// against pool slot0 (sqrtPriceX96 == getSqrtRatioAtTick(current tick)).
const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const Q256 = 1n << 256n;
// TickMath constants, copied verbatim from Uniswap v3-core
// contracts/libraries/TickMath.sol (verified Nov 29, 2026 against the
// canonical source — do NOT re-type from memory; hand-typed values
// dropped trailing hex digits and broke large ticks).
const TICK_RATIOS = [
  [0x1n, 0xfffcb933bd6fad37aa2d162d1a594001n],
  [0x2n, 0xfff97272373d413259a46990580e213an],
  [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20n, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200n, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000n, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000n, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000n, 0x48a170391f7dc42444e8fa2n],
];

function getSqrtRatioAtTick(tick) {
  const absTick = BigInt(Math.abs(tick));
  let ratio = (absTick & 0x1n) !== 0n ? TICK_RATIOS[0][1] : (1n << 128n);
  for (let i = 1; i < TICK_RATIOS.length; i++) {
    if ((absTick & TICK_RATIOS[i][0]) !== 0n) ratio = (ratio * TICK_RATIOS[i][1]) >> 128n;
  }
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  // back to Q96: (ratio >> 32) + 1 if there is a remainder (rounds up)
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

function getAmount0ForLiquidity(sqrtA, sqrtB, liquidity) {
  // liquidity * (sqrtB - sqrtA) * 2^96 / (sqrtB * sqrtA)
  return (liquidity * (sqrtB - sqrtA) * Q96) / (sqrtB * sqrtA);
}
function getAmount1ForLiquidity(sqrtA, sqrtB, liquidity) {
  // liquidity * (sqrtB - sqrtA) / 2^96
  return (liquidity * (sqrtB - sqrtA)) / Q96;
}
function getAmountsForLiquidity(sqrtPriceX96, sqrtA, sqrtB, liquidity) {
  if (sqrtPriceX96 <= sqrtA) {
    return [getAmount0ForLiquidity(sqrtA, sqrtB, liquidity), 0n];
  }
  if (sqrtPriceX96 < sqrtB) {
    return [
      getAmount0ForLiquidity(sqrtPriceX96, sqrtB, liquidity),
      getAmount1ForLiquidity(sqrtA, sqrtPriceX96, liquidity),
    ];
  }
  return [0n, getAmount1ForLiquidity(sqrtA, sqrtB, liquidity)];
}

function sub256(a, b) { return (a - b + Q256) % Q256; }
function feeGrowthInside(global_, outsideLower, outsideUpper, tick, tickLower, tickUpper) {
  const below = tick >= tickLower ? sub256(global_, outsideLower) : outsideLower;
  const above = tick < tickUpper ? sub256(global_, outsideUpper) : outsideUpper;
  return sub256(below, above);
}

class KaprekarSalvagePaperScanner {
  constructor() {
    this.running = false;
    this.providers = new Map(); // chainKey -> { provider, rpcIndex }
    this.decimalsCache = new Map(); // `${chain}:${token}` -> decimals
    this.symbolCache = new Map();
    this.priceDigitCounts = new Array(10).fill(0); // first-digit counts, idx 1..9
    this.seenListings = new Map(); // `${chain}:${contract}:${tokenId}` -> { priceUSD, trueUSD, candidate, at }
    this.runStartedAt = Date.now();
    this.openseaKey = process.env.OPENSEA_API_KEY || null;
    this.reservoirKey = process.env.RESERVOIR_API_KEY || null; // optional; Reservoir also unreachable from cloud egress (see PaperTestCommon)
    this.raribleKey = process.env.RARIBLE_API_KEY || null; // optional free key — Rarible is the reachable third source (see PaperTestCommon)
    this.stats = {
      scanCount: 0,
      listingsSeen: 0,
      listingsNew: 0,
      valuationsAttempted: 0,
      valuationsFailed: 0,
      unpricedSkipped: 0,
      feesAlreadyClaimed: 0,
      candidatesSeen: 0,
      candidatesKenoLeg: 0,
      totalSpreadUSD: 0,
      totalProfitUSD: 0,
      benfordFlagged: 0,
      benfordScreened: 0,
      marketplaceErrors: 0,
      rpcErrors: 0,
      lastCycleAt: null,
      lastCandidateAt: null,
      sources: {}, // chain -> { reservoir, opensea } last status
      uptime: Date.now(),
    };
    this.logs = [];
    this._timer = null;
    this._valuationCursor = 0;
  }

  log(msg, level = 'info') {
    const entry = { time: new Date().toISOString(), msg, level };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.pop();
    const prefix = level === 'error' ? '🔴' : level === 'warn' ? '🟡' : '🟢';
    console.log(`[KaprekarSalvagePaper] ${prefix} ${msg}`);
  }

  _race(promise, ms) { return C.race(promise, ms); }

  _makeProvider(rpc) {
    const req = new ethers.FetchRequest(rpc);
    req.timeout = 15_000;
    return new ethers.JsonRpcProvider(req);
  }

  async _connectChain(chain) {
    for (let i = 0; i < chain.rpcs.length; i++) {
      try {
        const provider = this._makeProvider(chain.rpcs[i]);
        await this._race(provider.getBlockNumber(), 12_000);
        this.providers.set(chain.key, { provider, rpcIndex: i });
        this.log(`✅ Connected to ${chain.name} (public RPC #${i})`);
        return true;
      } catch (e) {
        this.log(`⚠️ ${chain.name} RPC #${i} failed: ${(e.message || '').slice(0, 80)}`, 'warn');
      }
    }
    this.log(`❌ All ${chain.name} RPC endpoints failed`, 'error');
    return false;
  }

  _provider(chainKey) {
    const p = this.providers.get(chainKey);
    return p ? p.provider : null;
  }

  async init() {
    let ok = false;
    for (const chain of CHAINS) {
      if (await this._connectChain(chain)) ok = true;
    }
    if (!ok) return false;
    // TickMath sanity check: tick 0 must be exactly 2^96.
    if (getSqrtRatioAtTick(0) !== Q96) {
      this.log('❌ TickMath self-check FAILED (tick 0 != 2^96) — refusing to value positions', 'error');
      return false;
    }
    this.log(`✅ TickMath self-check passed (tick 0 = 2^96). OpenSea key: ${this.openseaKey ? 'configured' : 'NOT configured — listings need a free key'}`);
    return true;
  }

  async _decimals(chain, tokenAddr) {
    const key = `${chain.key}:${tokenAddr.toLowerCase()}`;
    if (this.decimalsCache.has(key)) return this.decimalsCache.get(key);
    try {
      const provider = this._provider(chain.key);
      const erc = new ethers.Contract(tokenAddr, ERC20_ABI, provider);
      const d = Number(await this._race(erc.decimals(), 10_000));
      this.decimalsCache.set(key, d);
      return d;
    } catch (_) {
      this.decimalsCache.set(key, 18);
      return 18;
    }
  }

  // ── True value of one v3 position (principal + unclaimed fees), USD ───────
  async _valuePosition(chain, tokenId) {
    const provider = this._provider(chain.key);
    if (!provider) return null;
    try {
      const npm = new ethers.Contract(chain.npm, NPM_ABI, provider);
      const pos = await this._race(npm.positions(tokenId), 15_000);
      const liquidity = BigInt(pos.liquidity ?? pos[7]);
      const tokensOwed0 = BigInt(pos.tokensOwed0 ?? pos[10]);
      const tokensOwed1 = BigInt(pos.tokensOwed1 ?? pos[11]);
      if (liquidity === 0n && tokensOwed0 === 0n && tokensOwed1 === 0n) {
        return { trueUSD: 0, token0: null, token1: null, isKenoLeg: false, feesUSD: 0, empty: true };
      }
      const token0 = (pos.token0 ?? pos[2]).toLowerCase();
      const token1 = (pos.token1 ?? pos[3]).toLowerCase();
      const fee = Number(pos.fee ?? pos[4]);
      const tickLower = Number(pos.tickLower ?? pos[5]);
      const tickUpper = Number(pos.tickUpper ?? pos[6]);
      const fgIn0Last = BigInt(pos.feeGrowthInside0LastX128 ?? pos[8]);
      const fgIn1Last = BigInt(pos.feeGrowthInside1LastX128 ?? pos[9]);

      const factory = new ethers.Contract(chain.factory, FACTORY_ABI, provider);
      const poolAddr = await this._race(factory.getPool(token0, token1, fee), 12_000);
      if (!poolAddr || poolAddr === ethers.ZeroAddress) return null;
      const pool = new ethers.Contract(poolAddr, POOL_ABI, provider);
      const slot0 = await this._race(pool.slot0(), 12_000);
      const sqrtPriceX96 = BigInt(slot0.sqrtPriceX96 ?? slot0[0]);
      const tick = Number(slot0.tick ?? slot0[1]);
      const [fgG0, fgG1] = await Promise.all([
        this._race(pool.feeGrowthGlobal0X128(), 12_000),
        this._race(pool.feeGrowthGlobal1X128(), 12_000),
      ]);
      const [tickLo, tickHi] = await Promise.all([
        this._race(pool.ticks(tickLower), 12_000),
        this._race(pool.ticks(tickUpper), 12_000),
      ]);
      const fgIn0 = feeGrowthInside(BigInt(fgG0), BigInt(tickLo.feeGrowthOutside0X128 ?? tickLo[2]), BigInt(tickHi.feeGrowthOutside0X128 ?? tickHi[2]), tick, tickLower, tickUpper);
      const fgIn1 = feeGrowthInside(BigInt(fgG1), BigInt(tickLo.feeGrowthOutside1X128 ?? tickLo[3]), BigInt(tickHi.feeGrowthOutside1X128 ?? tickHi[3]), tick, tickLower, tickUpper);
      const unclaimed0 = tokensOwed0 + (liquidity * sub256(fgIn0, fgIn0Last)) / Q128;
      const unclaimed1 = tokensOwed1 + (liquidity * sub256(fgIn1, fgIn1Last)) / Q128;

      const sqrtA = getSqrtRatioAtTick(tickLower);
      const sqrtB = getSqrtRatioAtTick(tickUpper);
      const [amt0, amt1] = getAmountsForLiquidity(sqrtPriceX96, sqrtA, sqrtB, liquidity);
      const total0 = amt0 + unclaimed0;
      const total1 = amt1 + unclaimed1;

      const [dec0, dec1] = await Promise.all([this._decimals(chain, token0), this._decimals(chain, token1)]);
      const prices = await C.coingeckoPrices(chain.coingecko, [token0, token1]);
      const p0 = prices.get(token0);
      const p1 = prices.get(token1);
      if (p0 == null || p1 == null) return { unpriced: true, token0, token1 };
      const usd0 = (Number(total0) / 10 ** dec0) * p0;
      const usd1 = (Number(total1) / 10 ** dec1) * p1;
      const feesUSD = (Number(unclaimed0) / 10 ** dec0) * p0 + (Number(unclaimed1) / 10 ** dec1) * p1;
      const isKenoLeg = token0 === C.KENO_V3.toLowerCase() || token1 === C.KENO_V3.toLowerCase();
      return { trueUSD: usd0 + usd1, token0, token1, isKenoLeg, feesUSD, empty: false };
    } catch (e) {
      this.stats.rpcErrors++;
      return null;
    }
  }

  // ── One scan cycle ─────────────────────────────────────────────────────────
  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return;
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    try {
      // 1) Pull listings per chain (Reservoir no-key first, OpenSea if keyed).
      const allListings = [];
      for (const chain of CHAINS) {
        const { listings, sources } = await C.fetchListingsForContract({
          chainKey: chain.key,
          contract: chain.npm,
          reservoirHost: chain.reservoirHost,
          reservoirKey: this.reservoirKey,
          openseaKey: this.openseaKey,
          raribleChain: chain.raribleChain,
          raribleKey: this.raribleKey,
          limit: 50,
        });
        this.stats.sources[chain.key] = sources;
        if (this.reservoirKey && !sources.reservoir.ok) this.stats.marketplaceErrors++;
        if (this.openseaKey && !sources.opensea.ok) this.stats.marketplaceErrors++;
        if (this.raribleKey && !sources.rarible.ok) this.stats.marketplaceErrors++;
        for (const l of listings) {
          l.chain = chain.key;
          allListings.push(l);
        }
      }

      // 2) Convert OpenSea raw prices (payment token -> USD) where needed.
      const priced = [];
      for (const l of allListings) {
        if (l.priceUSD != null) { priced.push(l); continue; }
        if (l.needsPriceConversion && l.paymentToken) {
          const chain = CHAINS.find((c) => c.key === l.chain);
          const payIsNative = l.paymentToken === '0x0000000000000000000000000000000000000000';
          const payAddr = payIsNative
            ? (l.chain === 'bsc' ? '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c'
              : l.chain === 'base' ? '0x4200000000000000000000000000000000000006'
              : '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1')
            : l.paymentToken;
          const prices = await C.coingeckoPrices(chain.coingecko, [payAddr]);
          const p = prices.get(payAddr.toLowerCase());
          if (p == null) { this.stats.unpricedSkipped++; continue; }
          const dec = payIsNative ? 18 : await this._decimals(chain, payAddr);
          l.priceUSD = (Number(BigInt(l.priceRaw)) / 10 ** dec) * p;
          priced.push(l);
        }
      }

      // 3) Value a bounded slice of listings (round-robin across cycles).
      this.stats.listingsSeen += priced.length;
      const fresh = priced.filter((l) => {
        const key = `${l.chain}:${l.contract}:${l.tokenId}`;
        const prev = this.seenListings.get(key);
        if (!prev) return true;
        // Re-value if the listing price moved >10% since last seen.
        return Math.abs(l.priceUSD - prev.priceUSD) / Math.max(prev.priceUSD, 0.01) > 0.1;
      });
      const slice = [];
      for (let i = 0; i < Math.min(MAX_VALUATIONS_PER_CYCLE, fresh.length); i++) {
        slice.push(fresh[(this._valuationCursor + i) % fresh.length]);
      }
      this._valuationCursor = (this._valuationCursor + MAX_VALUATIONS_PER_CYCLE) % Math.max(fresh.length, 1);

      for (const l of slice) {
        const key = `${l.chain}:${l.contract}:${l.tokenId}`;
        const chain = CHAINS.find((c) => c.key === l.chain);
        this.stats.valuationsAttempted++;
        // Benford: record the first digit of every listing price screened.
        const d = C.benfordFirstDigit(l.priceUSD);
        if (d > 0) this.priceDigitCounts[d]++;
        const val = await this._valuePosition(chain, l.tokenId);
        if (!val) { this.stats.valuationsFailed++; continue; }
        if (val.unpriced) { this.stats.unpricedSkipped++; continue; }
        if (val.empty) continue;
        const prev = this.seenListings.get(key);
        const isNew = !prev;
        if (isNew) this.stats.listingsNew++;
        this.seenListings.set(key, { priceUSD: l.priceUSD, trueUSD: val.trueUSD, at: Date.now() });

        if (val.feesUSD === 0 && val.trueUSD > 50) this.stats.feesAlreadyClaimed++;

        // Benford screen on the candidate: flag if its price first-digit is
        // in the anomalous set (only meaningful once n >= 20).
        const ben = C.benfordChiSq(this.priceDigitCounts);
        this.stats.benfordScreened++;
        const flagged = ben.flaggedDigits.includes(d);
        if (flagged) this.stats.benfordFlagged++;

        const threshold = val.isKenoLeg ? KENO_DISCOUNT : OTHER_DISCOUNT;
        const discount = val.trueUSD > 0 ? (val.trueUSD - l.priceUSD) / val.trueUSD : 0;
        if (discount < threshold) continue;
        const spread = val.trueUSD - l.priceUSD;
        const profit = spread - l.priceUSD * MARKETPLACE_FEE - GAS_EST_USD;
        if (profit < MIN_PROFIT_USD) continue;
        if (prev && prev.candidate) continue; // same episode — already counted
        this.seenListings.get(key).candidate = true;
        this.stats.candidatesSeen++;
        this.stats.totalSpreadUSD += spread;
        this.stats.totalProfitUSD += profit;
        this.stats.lastCandidateAt = new Date().toISOString();
        if (val.isKenoLeg) this.stats.candidatesKenoLeg++;
        this.log(
          `💎 SALVAGE CANDIDATE | ${chain.name} ${chain.protocol} #${l.tokenId} | ` +
          `list $${l.priceUSD.toFixed(2)} | true $${val.trueUSD.toFixed(2)} | ` +
          `discount ${(discount * 100).toFixed(1)}% (threshold ${(threshold * 100).toFixed(0)}%${val.isKenoLeg ? ', KENO-leg' : ''}) | ` +
          `spread $${spread.toFixed(2)} | est. profit $${profit.toFixed(2)} | ` +
          `fees in position $${val.feesUSD.toFixed(2)}${flagged ? ' | ⚠️ Benford-flagged price' : ''} | ${l.source}`
        );
      }
    } catch (e) {
      this.log(`⚠️ Cycle error (scanner keeps running): ${(e.message || '').slice(0, 120)}`, 'warn');
    } finally {
      this._cycling = false;
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this._logSummary(cycleStart);
  }

  _logSummary(cycleStart) {
    const s = this.stats;
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02 ? (s.candidatesSeen / elapsedDays) * 30 : null;
    const ben = C.benfordChiSq(this.priceDigitCounts);
    this.log(
      `📊 PAPER scan #${s.scanCount} | listings seen: ${s.listingsSeen} (new ${s.listingsNew}) | ` +
      `valued: ${s.valuationsAttempted} (failed ${s.valuationsFailed}, unpriced ${s.unpricedSkipped}) | ` +
      `candidates: ${s.candidatesSeen} (KENO-leg ${s.candidatesKenoLeg}) | ` +
      `spread $${s.totalSpreadUSD.toFixed(2)} | est. profit $${s.totalProfitUSD.toFixed(2)}` +
      (projected != null ? ` | projected: ${projected.toFixed(1)} deals/mo` : '') +
      ` | Benford flags: ${s.benfordFlagged}/${s.benfordScreened}${ben.chiSq != null ? ` (χ² ${ben.chiSq})` : ''}` +
      ` | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms`
    );
  }

  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'RPC/TickMath init failed' };
    this.running = true;
    this.log('🤖 Kaprekar Salvage PAPER SCANNER started — v3 LP NFTs, BSC/Base/Arbitrum (READ-ONLY, no buyer, no txs)');
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (2 weeks). ${DECISION_RULE}`);
    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: 'Kaprekar Salvage paper scanner started' };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ Kaprekar Salvage paper scanner stopped (no txs were ever sent — scanner only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02 ? (this.stats.candidatesSeen / elapsedDays) * 30 : null;
    const ben = C.benfordChiSq(this.priceDigitCounts);
    const cg = C.coingeckoHealth();
    return {
      running: this.running,
      uptimeSeconds: Math.floor((Date.now() - this.stats.uptime) / 1000),
      scanCount: this.stats.scanCount,
      totalProfit: 0,
      tradeCount: 0,
      stats: this.stats,
      recentLogs: this.logs.slice(0, 30),
      paper: {
        mode: 'PAPER SCANNER ONLY — no buyer, no transactions, no capital',
        runStartedAt: new Date(this.runStartedAt).toISOString(),
        paperRunEnds: PAPER_RUN_ENDS,
        decisionRule: DECISION_RULE,
        scanCount: this.stats.scanCount,
        listingsSeen: this.stats.listingsSeen,
        listingsNew: this.stats.listingsNew,
        valuationsAttempted: this.stats.valuationsAttempted,
        valuationsFailed: this.stats.valuationsFailed,
        unpricedSkipped: this.stats.unpricedSkipped,
        feesAlreadyClaimed: this.stats.feesAlreadyClaimed,
        candidatesSeen: this.stats.candidatesSeen,
        candidatesKenoLeg: this.stats.candidatesKenoLeg,
        totalSpreadUSD: Number(this.stats.totalSpreadUSD.toFixed(2)),
        totalProfitUSD: Number(this.stats.totalProfitUSD.toFixed(2)),
        projectedMonthlyDeals: projected != null ? Number(projected.toFixed(2)) : null,
        elapsedDays: Number(elapsedDays.toFixed(3)),
        thresholds: { kenoLegDiscount: KENO_DISCOUNT, otherDiscount: OTHER_DISCOUNT, minProfitUSD: MIN_PROFIT_USD },
        benford: {
          flagged: this.stats.benfordFlagged,
          screened: this.stats.benfordScreened,
          flagRate: this.stats.benfordScreened > 0 ? Number((this.stats.benfordFlagged / this.stats.benfordScreened).toFixed(3)) : null,
          chiSq: ben.chiSq,
          flaggedDigits: ben.flaggedDigits,
          sampleSize: ben.n,
        },
        sources: this.stats.sources,
        openseaApiKeyNeeded: !this.openseaKey,
        coingecko: cg,
        kenoPriceNote: 'KENO valued at the $1.00 TARGET (not a peg) — no pool yet, seeds Dec 3',
      },
    };
  }
}

module.exports = KaprekarSalvagePaperScanner;
// Test hooks (no runtime effect): expose the pure v3 math for unit checks.
KaprekarSalvagePaperScanner._test = { getSqrtRatioAtTick, getAmountsForLiquidity, getAmount0ForLiquidity, getAmount1ForLiquidity, TICK_RATIOS };

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[KaprekarSalvagePaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new KaprekarSalvagePaperScanner();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[KaprekarSalvagePaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[KaprekarSalvagePaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
