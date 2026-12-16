'use strict';

/**
 * MEV-D — PAPER WATCHER (PancakeSwap swaps on BSC, no executor)
 * ==============================================================
 * MONITOR ONLY. NO EXECUTOR. NO TRANSACTIONS. NO CAPITAL. NO WALLET
 * KEY. NO QuickNode.
 *
 * Counts per-tactic COUNTERFACTUAL profit (net of gas + slippage) for
 * large confirmed Swap events on watched PancakeSwap pools, and flags
 * an episode WINNABLE only when the dislocation it left is still at
 * least half intact at the first observation >= 2 BSC blocks (~6 s)
 * after the triggering trade. That persistence is the proxy for "a
 * non-millisecond bot could have taken it". Opportunities that vanish
 * inside two blocks are counted as seen but NOT winnable.
 *
 * DECISIONS LOCKED (design doc ~/workspace/mev-d-design-2026-12-01.md):
 *   - D = Destination: the KENO/BNB liquidity pool (POL), confirmed
 *     Nov 30, 2026. Settlement = shared cascade 40/30/20/10.
 *   - Tactics: ALL FOUR allowed (Dec 1, 2026) — frontrun, sandwich,
 *     backrun, arbitrage. Sandwiching is NOT excluded.
 *   - GUARDRAIL ON (Dec 2, 2026): on the KENO/BNB destination pool,
 *     count arbitrage and backrun counterfactuals ONLY. Sandwich and
 *     frontrun are never counted there — the executor will never take
 *     them, so counting them would inflate winnable value with value
 *     MEV-D is forbidden to capture.
 *   - WINNABILITY PROXY (Dec 2, 2026): >= 2 BSC blocks (~6 s),
 *     the stricter bar.
 *   - STILL OPEN: the $49 question (hurdle on total value captured
 *     vs treasury cash alone). Nothing here decides it.
 *
 * The 7 Laws as operating rules (design doc Section 2):
 *   - Kaprekar — MODEST. Settlement converges to KENO; dust swept
 *     at the Ramanujan milestone. Settlement only — recorded, not
 *     executed, in the paper test.
 *   - Benford — MATERIAL. First-pass judge: triggering trades are
 *     flagged by first-significant-digit anomaly against the rolling
 *     distribution; a digit is flagged when its observed share is
 *     >2x or <0.5x Benford-expected (n >= 20).
 *   - Golden Ratio — MODEST. The phi ladder ($50 base, 1x/1.5x/2x/
 *     3x/5x; frontrun/sandwich unlock at Tier 3) is recorded per
 *     episode. The paper tier STAYS at 1x ($50) — tiers climb only
 *     after 5 profitable EXECUTED trades, and nothing executes in a
 *     paper test. Frontrun/sandwich counterfactuals are still
 *     computed (per-tactic readout) but marked tierGated: they would
 *     not be taken until Tier 3.
 *   - Nash — MODEST. Cascade + 30% floor apply at settlement; the
 *     gas-cap concession (don't bid past the tier cap into a losing
 *     race) is restated, not a new edge. Said plainly.
 *   - Euler — NO MATERIAL CHANGE in the paper test. Nothing is
 *     staked because nothing is captured. Said plainly.
 *   - Ramanujan — NO MATERIAL CHANGE in the paper test. The 1,729
 *     KENO milestone fires on cumulative captured profit; in paper
 *     the counter is recorded, nothing settles. Said plainly.
 *   - Inversion — MODEST. Destination paid first (40% pool) applies
 *     at settlement; trades are ranked by destination value. It
 *     changes where the value goes, not whether the bot wins the
 *     race. The guardrail above is Inversion's concrete edge here:
 *     MEV-D does not extract from the pool it is building.
 *
 * Data sources (read-only, keyless — NO eth_getLogs on public RPCs,
 * NO QuickNode; the FAL monitor is blind for exactly that reason):
 *   - DEX Screener (api.dexscreener.com, 300 req/min): pool
 *     discovery (WBNB / ETH / BTCB token pairs, PancakeSwap only)
 *     and KENO/BNB pool detection (the pool does NOT exist yet —
 *     the KENO leg activates only when a real pair appears).
 *   - GeckoTerminal (api.geckoterminal.com, 30 req/min): recent
 *     trades per watched pool (300/page, newest first) with
 *     block_number, token amounts, volume_in_usd. One call per pool
 *     per 60 s cycle — well inside the limit.
 *   - Public BSC RPC eth_blockNumber + eth_gasPrice ONLY (no logs,
 *     no eth_call reads of contracts). Gas priced live; BNB/ETH/BTC
 *     fair prices via CoinGecko with the DeFiLlama fallback already
 *     in PaperTestCommon (CoinGecko 429s from Render).
 *
 * Counterfactual formulas (per episode, position = $50 Tier 1):
 *   impact = |pricePost - pricePrev| / pricePrev, from the executed
 *     price of the triggering trade vs the last trade price before it.
 *   sandwichNet  = 50 * impact * 0.70 - gas(2 tx) - fees(2 legs)
 *   frontrunNet  = 50 * impact * 0.50 - gas(1 tx) - fees(1 leg)
 *   backrunNet   = 50 * impact * 0.50 - gas(1 tx) - fees(2 legs)
 *   arbitrageNet = 50 * spread * 0.50 - gas(1 tx) - fees(2 legs),
 *     where spread = |poolPrice - fairPrice| / fairPrice at the
 *     episode (fair = CoinGecko WBNB for stable pairs, WBNB/ETH or
 *     WBNB/BTC for major pairs).
 *   The 0.70 / 0.50 capture factors are explicit honesty haircuts:
 *   only part of a measured dislocation is assumed capturable (own
 *   price impact, partial reversion, competition). Fees = 0.35% per
 *   leg (0.25% PancakeSwap fee + 0.10% slippage allowance).
 *   Gas units: sandwich 500k, frontrun 250k, backrun 300k,
 *   arbitrage 400k. Only positive nets count toward winnable value.
 *
 * Episodes, not backlog (the Crank lesson): a dislocation that
 * persists across cycles is ONE episode. Cycle 1 seeds the price
 * baseline per pool and opens NO episodes — trades that happened
 * before the run started are not part of the run.
 *
 * Headline winnable value = sum over winnable episodes of the best
 * TIER-1-TAKEABLE tactic (max of arbitrage/backrun) — what a Tier 1
 * executor could capture now. Per-tactic totals are independent
 * counterfactuals (the same episode can appear in several tactics'
 * totals); winnableValueAllTacticsUSD is the ceiling if Tier 3 were
 * reached. The monthly projection uses headline value from
 * post-warmup episodes only and stays null until 6 h elapsed.
 *
 * Paper run: Dec 2 -> Dec 16, 2026 (14 days).
 * DECISION RULE: build the executor only if winnable value —
 * post-gas, persistence-filtered (>= 2 blocks), cascade-applied —
 * is >= $49/mo, with a per-tactic readout. Below that, do not build.
 *
 * Follows the CrankPaperScanner skeleton and registers in
 * bot-server.js as 'mev-d-paper'.
 */

const { ethers } = require('ethers');
const C = require('./PaperTestCommon');

const PAPER_RUN_ENDS = '2026-12-16';
const DECISION_RULE = 'Build the executor only if winnable value (post-gas, persistence-filtered >= 2 blocks, cascade-applied) is >= $49/mo, with a per-tactic readout. Below that, do not build MEV-D.';
const SCAN_INTERVAL_MS = Number(process.env.MEVD_PAPER_SCAN_MS || 60_000); // 60 s
const LARGE_TRADE_USD = Number(process.env.MEVD_PAPER_LARGE_TRADE_USD || 1000);
const MAX_POOLS = Number(process.env.MEVD_PAPER_MAX_POOLS || 8);
const MIN_POOL_LIQUIDITY_USD = 50_000;
const PERSIST_BLOCKS = 2; // winnability proxy, decided Dec 2, 2026
const PERSIST_FRACTION = 0.5; // dislocation must still be >= 50% intact
const EPISODE_STALE_MS = 10 * 60_000; // unresolved after 10 min -> stale, not winnable
const PROJECTION_MIN_ELAPSED_DAYS = 0.25; // 6 h before the projection means anything
const POSITION_USD = 50; // Tier 1 (phi ladder base) — paper tier stays 1x
const FEE_PER_LEG = 0.0035; // 0.25% PCS fee + 0.10% slippage allowance
const CAPTURE = { sandwich: 0.70, frontrun: 0.50, backrun: 0.50, arbitrage: 0.50 };
const GAS_UNITS = { sandwich: 500_000, frontrun: 250_000, backrun: 300_000, arbitrage: 400_000 };
const GAS_FALLBACK_USD_PER_TX = 0.05;
// Episode-time capture check (Dec 16, 2026): read-only quoteBest() on the
// deployed FlashArbLoan2 when an episode opens on an in-scope pair, so hit
// rate is measured at dislocation time instead of cold spot-checks.
const FAL2_ADDRESS = '0x24428f4c0A1FCEd87e84241F103f4aa4FFaD51Be';
const FAL2_QUOTE_ABI = ['function quoteBest(uint256 testAmountBNB) view returns (bool profitable, address sellRouter, address buyRouter, address repayPair, uint256 grossProfitBNB, uint256 repayAmountWBNB)'];
const FAL2_SCOPE_TOKENS = new Set([
  '0x55d398326f99059ff775485246999027b3197955', // USDT
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
  '0x2170ed0880ac9a755fd29b2688956bd959f933f8', // WETH
  '0x7130d2a12b3bcbfae4f2634d864a1ee1ce3ead9c', // BTCB
]);
const QUOTE_CHECK_MIN_INTERVAL_MS = 30_000; // rate limit: max 1 quote / 30 s

const KENO_V3_LOWER = C.KENO_V3.toLowerCase();
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const WETH_BSC = '0x2170Ed0880ac9A755fd29B2688956BD959F933F8'; // ETH on BSC
const BTCB = '0x7130d2A12B3BCbFAe4f2634d864A1Ee1Ce3Ead9c'; // BTCB on BSC
const STABLES = new Set([
  '0x55d398326f99059ff775485246999027b3197955', // USDT (BSC)
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC (BSC)
  '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI (BSC)
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD (BSC)
]);
const MAJORS = new Set([WETH_BSC.toLowerCase(), BTCB.toLowerCase()]);

const BSC_RPCS = [
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org',
  'https://rpc-bsc.48.club',
];

const DEXSCREENER = 'https://api.dexscreener.com/latest/dex/tokens';
const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2/networks/bsc/pools';

// First significant digit (Benford works on the leading digit, including
// sub-dollar values — PaperTestCommon.benfordFirstDigit floors, so
// $0.55 would read as digit 0 and be dropped).
function firstSigDigit(n) {
  if (!n || !isFinite(n) || n <= 0) return 0;
  const m = Math.floor(Math.log10(n));
  return Math.floor(n / 10 ** m);
}

class MevDPaperWatcher {
  constructor() {
    this.running = false;
    this.provider = null;
    this.rpcIndex = 0;
    this.runStartedAt = Date.now();
    // pools: pairAddressLower -> { pairAddress, dexId, baseSymbol,
    // quoteSymbol, liquidityUSD, wbnbSide: 'base'|'quote', otherSymbol,
    // otherToken, isKeno, lastPrice, seeded, seenTx: Set, lastFetchOk,
    // lastError }
    this.pools = new Map();
    this.poolsDiscoveredAt = null;
    this.kenoLeg = { active: false, pairAddress: null, dexId: null, foundAt: null, reason: 'no KENO/BNB pool exists yet (checked via DEX Screener)' };
    // episodes: id -> { id, pool, pair, isKeno, txHash, block, seenAt,
    // sizeUSD, pricePrev, pricePost, impact, spread, benfordFlag,
    // benfordDigit, tier, positionUSD, tactics: { name: { gross, gasUSD,
    // feesUSD, net } }, status, resolvedAt, resolution, bestTactic,
    // bestNet, tier1BestNet, cascade }
    this.episodes = new Map();
    this.episodeSeq = 0;
    this.benfordCounts = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    this.bnbPriceUSD = null;
    this.fairPrices = {}; // symbol -> USD (WBNB, ETH, BTC)
    this.gasPriceWei = null;
    this.currentBlock = null;
    this.stats = {
      scanCount: 0,
      poolsWatched: 0,
      tradesSeen: 0,
      largeTrades: 0,
      episodesOpened: 0,
      episodesResolved: 0,
      episodesWinnable: 0,
      episodesNotWinnable: 0,
      // Sub-count of not-winnable: dislocation persisted but no tactic
      // net-positive (impact too small vs gas+fees at a $50 position).
      // The rest of not-winnable is "reverted" (price moved back).
      episodesPersistedNoValue: 0,
      episodesStale: 0,
      winnableValueUSD: 0, // headline: best Tier-1-takeable tactic per winnable episode
      winnableValueAllTacticsUSD: 0, // ceiling: best of all 4 tactics per winnable episode
      perTactic: {
        sandwich: { episodes: 0, winnableValueUSD: 0 },
        frontrun: { episodes: 0, winnableValueUSD: 0 },
        backrun: { episodes: 0, winnableValueUSD: 0 },
        arbitrage: { episodes: 0, winnableValueUSD: 0 },
      },
      cascade: { pool: 0, stakers: 0, reserve: 0, treasury: 0 },
      // Per-pair counters (Dec 16, 2026): episodes opened/winnable and
      // headline (Tier-1 best) winnable $ per pool pair.
      perPair: {},
      // Episode-time quoteBest hit rate (Dec 16, 2026).
      quoteCheck: { checks: 0, profitable: 0, sumGrossBNB: 0, sumGrossUSD: 0, errors: 0, skippedRateLimit: 0, lastCheckAt: null, lastResult: null },
      kenoLeg: { tradesSeen: 0, largeTrades: 0, episodes: 0, winnable: 0, winnableValueUSD: 0 },
      benford: { n: 0, chiSq: null, flaggedDigits: [] },
      lastCycleAt: null,
      sources: {
        dexscreener: { ok: null, status: null, lastError: null, lastOkAt: null },
        geckoterminal: { ok: null, status: null, lastError: null, lastOkAt: null, callsLastCycle: 0 },
        rpc: { ok: null, lastError: null, blockNumber: null },
      },
    };
    this.logs = [];
    this._timer = null;
    this._lastQuoteCheckAt = 0;
    this._cycling = false;
  }

  log(msg, level = 'info') {
    const entry = { time: new Date().toISOString(), msg, level };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.pop();
    const prefix = level === 'error' ? '🔴' : level === 'warn' ? '🟡' : '🟢';
    console.log(`[MevDPaper] ${prefix} ${msg}`);
  }

  _race(promise, ms) { return C.race(promise, ms); }

  _makeProvider(rpc) {
    const req = new ethers.FetchRequest(rpc);
    req.timeout = 15_000;
    return new ethers.JsonRpcProvider(req, 56, { staticNetwork: true });
  }

  async _connect() {
    for (let i = 0; i < BSC_RPCS.length; i++) {
      try {
        const provider = this._makeProvider(BSC_RPCS[i]);
        await this._race(provider.getBlockNumber(), 12_000);
        this.provider = provider;
        this.rpcIndex = i;
        this.stats.sources.rpc.ok = true;
        this.log(`✅ Connected to BSC (public RPC #${i}: ${BSC_RPCS[i]}) — blockNumber + gasPrice only, no eth_getLogs`);
        return true;
      } catch (e) {
        this.log(`⚠️ BSC RPC #${i} failed: ${(e.message || '').slice(0, 80)}`, 'warn');
      }
    }
    this.stats.sources.rpc.ok = false;
    this.stats.sources.rpc.lastError = 'all BSC RPC endpoints failed';
    this.log('❌ All BSC RPC endpoints failed', 'error');
    return false;
  }

  async init() {
    if (!(await this._connect())) return false;
    await this._discoverPools();
    await this._checkKenoPool();
    this.log(`✅ Init done. Watching ${this.pools.size} PancakeSwap pool(s) on BSC. KENO/BNB leg: ${this.kenoLeg.active ? 'ACTIVE' : 'inactive — no pool yet'}. Guardrail ON (arb/backrun only on the destination pool). Winnability: dislocation >= 50% intact at >= ${PERSIST_BLOCKS} blocks.`);
    return true;
  }

  // Pool discovery via DEX Screener token-pair lists (keyless). No
  // hardcoded pair addresses — the pools are whatever PancakeSwap
  // actually lists for WBNB / ETH / BTCB, top by liquidity.
  async _discoverPools() {
    const found = new Map(); // pairAddressLower -> pool
    for (const token of [WBNB, WETH_BSC, BTCB]) {
      try {
        const r = await C.fetchJson(`${DEXSCREENER}/${token}`, { timeoutMs: 15_000 });
        if (!r.ok || !r.data || !Array.isArray(r.data.pairs)) {
          this.stats.sources.dexscreener.ok = false;
          this.stats.sources.dexscreener.status = r.status;
          this.stats.sources.dexscreener.lastError = `tokens/${token.slice(0, 10)}… HTTP ${r.status || 'fail'}: ${(r.error || r.raw || '').slice(0, 80)}`;
          continue;
        }
        this.stats.sources.dexscreener.ok = true;
        this.stats.sources.dexscreener.status = r.status;
        this.stats.sources.dexscreener.lastOkAt = new Date().toISOString();
        for (const p of r.data.pairs) {
          try {
            const dexId = String(p.dexId || '');
            if (!dexId.startsWith('pancakeswap')) continue;
            const base = String(p.baseToken?.address || '').toLowerCase();
            const quote = String(p.quoteToken?.address || '').toLowerCase();
            const liq = Number(p?.liquidity?.usd || 0);
            if (!liq || liq < MIN_POOL_LIQUIDITY_USD) continue;
            // One side must be WBNB; the other a known stable or major.
            let wbnbSide = null;
            let otherToken = null;
            let otherSymbol = null;
            if (base === WBNB.toLowerCase() && (STABLES.has(quote) || MAJORS.has(quote))) {
              wbnbSide = 'base'; otherToken = quote; otherSymbol = p.quoteToken.symbol;
            } else if (quote === WBNB.toLowerCase() && (STABLES.has(base) || MAJORS.has(base))) {
              wbnbSide = 'quote'; otherToken = base; otherSymbol = p.baseToken.symbol;
            } else continue;
            const key = String(p.pairAddress).toLowerCase();
            if (!found.has(key)) {
              found.set(key, {
                pairAddress: p.pairAddress,
                dexId,
                baseSymbol: p.baseToken.symbol,
                quoteSymbol: p.quoteToken.symbol,
                liquidityUSD: liq,
                wbnbSide,
                otherToken,
                otherSymbol,
                isKeno: false,
                lastPrice: null,
                seeded: false,
                seenTx: new Set(),
                lastFetchOk: null,
                lastError: null,
                nextFetchAt: 0,
              });
            }
          } catch (_) {}
        }
      } catch (e) {
        this.stats.sources.dexscreener.ok = false;
        this.stats.sources.dexscreener.lastError = (e.message || '').slice(0, 100);
      }
    }
    const sorted = [...found.values()].sort((a, b) => b.liquidityUSD - a.liquidityUSD).slice(0, MAX_POOLS);
    for (const pool of sorted) this.pools.set(pool.pairAddress.toLowerCase(), pool);
    this.poolsDiscoveredAt = Date.now();
    this.stats.poolsWatched = this.pools.size;
    if (this.pools.size === 0) {
      this.log('⚠️ Pool discovery found 0 PancakeSwap pools — watcher will retry discovery next cycle (counts stay honest: 0 pools = pipeline gap, not a market signal)', 'warn');
    } else {
      this.log(`📍 Discovered ${this.pools.size} pool(s): ${sorted.map((p) => `${p.baseSymbol}/${p.quoteSymbol} ($${Math.round(p.liquidityUSD).toLocaleString()} liq)`).join(', ')}`);
    }
  }

  // KENO/BNB pool detection — the pool does NOT exist yet (seeds Dec 3).
  // Activates ONLY when DEX Screener returns a real PancakeSwap pair
  // containing KENO v3 + WBNB. Never invents an address.
  async _checkKenoPool() {
    if (this.kenoLeg.active) return;
    try {
      const r = await C.fetchJson(`${DEXSCREENER}/${C.KENO_V3}`, { timeoutMs: 15_000 });
      if (!r.ok || !r.data || !Array.isArray(r.data.pairs)) {
        if (r.data && r.data.pairs === null) {
          // pairs: null is DEX Screener's answer for "no pairs exist".
          this.kenoLeg.reason = 'no KENO pairs exist yet (DEX Screener pairs: null)';
          return;
        }
        return; // transient failure — keep the previous state, retry next cycle
      }
      for (const p of r.data.pairs) {
        try {
          const dexId = String(p.dexId || '');
          if (!dexId.startsWith('pancakeswap')) continue;
          const base = String(p.baseToken?.address || '').toLowerCase();
          const quote = String(p.quoteToken?.address || '').toLowerCase();
          const isKenoWbnb = (base === KENO_V3_LOWER && quote === WBNB.toLowerCase())
            || (quote === KENO_V3_LOWER && base === WBNB.toLowerCase());
          if (!isKenoWbnb) continue;
          const key = String(p.pairAddress).toLowerCase();
          const pool = {
            pairAddress: p.pairAddress,
            dexId,
            baseSymbol: p.baseToken.symbol,
            quoteSymbol: p.quoteToken.symbol,
            liquidityUSD: Number(p?.liquidity?.usd || 0),
            wbnbSide: base === WBNB.toLowerCase() ? 'base' : 'quote',
            otherToken: base === KENO_V3_LOWER ? quote : base,
            otherSymbol: base === KENO_V3_LOWER ? p.quoteToken.symbol : p.baseToken.symbol,
            isKeno: true,
            lastPrice: null,
            seeded: false,
            seenTx: new Set(),
            lastFetchOk: null,
            lastError: null,
            nextFetchAt: 0,
          };
          this.pools.set(key, pool);
          this.kenoLeg = { active: true, pairAddress: p.pairAddress, dexId, foundAt: new Date().toISOString(), reason: null };
          this.stats.poolsWatched = this.pools.size;
          this.log(`🎉 KENO/BNB POOL FOUND — ${p.pairAddress} (${dexId}, liq $${Math.round(pool.liquidityUSD).toLocaleString()}). Destination-pool leg ACTIVE. Guardrail: arbitrage + backrun counterfactuals ONLY on this pool — sandwich/frontrun never counted here.`);
          return;
        } catch (_) {}
      }
      this.kenoLeg.reason = 'KENO pairs exist but no PancakeSwap KENO/WBNB pair yet';
    } catch (e) {
      // Transient — keep previous state, retry next cycle.
    }
  }

  async _prices() {
    // CoinGecko's free tier now allows 1 contract address per request
    // (verified Dec 2, 2026 — a 3-address batch 400s with error 10012).
    // One call per token; the DeFiLlama fallback inside
    // coingeckoPrices still covers 429s.
    for (const [addr, sym] of [[WBNB, 'WBNB'], [WETH_BSC, 'ETH'], [BTCB, 'BTCB']]) {
      try {
        const prices = await C.coingeckoPrices('binance-smart-chain', [addr]);
        const p = prices.get(addr.toLowerCase());
        if (p != null) {
          this.fairPrices[sym] = p;
          if (sym === 'WBNB') this.bnbPriceUSD = p;
        }
      } catch (_) { /* keep last prices */ }
    }
    // ethers 6.15 removed provider.getGasPrice() — use getFeeData().
    // (The Crank has the same latent call; its gas is always the $0.05
    // fallback. Flagged in the MEV-D build log, not fixed here — the
    // Crank is out of scope for this build.)
    try {
      const feeData = await this._race(this.provider.getFeeData(), 10_000);
      if (feeData && feeData.gasPrice != null) this.gasPriceWei = feeData.gasPrice;
    } catch (e) {
      this.stats.sources.rpc.ok = false;
      this.stats.sources.rpc.lastError = `getFeeData: ${(e.message || '').slice(0, 100)}`;
    }
    try {
      this.currentBlock = Number(await this._race(this.provider.getBlockNumber(), 10_000));
      this.stats.sources.rpc.ok = true;
      this.stats.sources.rpc.blockNumber = this.currentBlock;
    } catch (e) {
      this.stats.sources.rpc.ok = false;
      this.stats.sources.rpc.lastError = `getBlockNumber: ${(e.message || '').slice(0, 100)}`;
    }
  }

  _gasUSD(units) {
    if (this.gasPriceWei != null && this.bnbPriceUSD != null) {
      return (Number(units) * Number(this.gasPriceWei) * this.bnbPriceUSD) / 1e18;
    }
    return GAS_FALLBACK_USD_PER_TX * (units / 250_000);
  }

  // Executed WBNB price in units of the pool's other token, from one
  // GeckoTerminal trade. Returns null when the trade's tokens don't
  // match the pool (should not happen — the trades endpoint is per-pool).
  _tradePrice(pool, trade) {
    try {
      const from = String(trade.from_token_address || '').toLowerCase();
      const to = String(trade.to_token_address || '').toLowerCase();
      const fromAmt = Number(trade.from_token_amount);
      const toAmt = Number(trade.to_token_amount);
      if (!fromAmt || !toAmt) return null;
      const wbnbLower = WBNB.toLowerCase();
      if (from === wbnbLower && to === pool.otherToken) return toAmt / fromAmt; // sold WBNB for other: other per WBNB
      if (to === wbnbLower && from === pool.otherToken) return fromAmt / toAmt; // bought WBNB with other: other per WBNB
      return null;
    } catch (_) { return null; }
  }

  // Fair (cross-venue) price of WBNB in units of the pool's other token.
  _fairPrice(pool) {
    const wbnbUSD = this.fairPrices.WBNB;
    if (wbnbUSD == null) return null;
    if (STABLES.has(pool.otherToken)) return wbnbUSD; // stable ≈ $1
    if (pool.otherSymbol === 'ETH' && this.fairPrices.ETH != null) return wbnbUSD / this.fairPrices.ETH;
    if (pool.otherSymbol === 'BTCB' && this.fairPrices.BTCB != null) return wbnbUSD / this.fairPrices.BTCB;
    return null;
  }

  _tacticNets(pool, impact, spread) {
    const pos = POSITION_USD;
    const nets = {};
    const mk = (capture, gasUnits, legs) => {
      const gross = pos * impact * capture;
      const gasUSD = this._gasUSD(gasUnits);
      const feesUSD = pos * FEE_PER_LEG * legs;
      return { gross: Number(gross.toFixed(4)), gasUSD: Number(gasUSD.toFixed(4)), feesUSD: Number(feesUSD.toFixed(4)), net: Number((gross - gasUSD - feesUSD).toFixed(4)) };
    };
    if (pool.isKeno) {
      // GUARDRAIL (decided Dec 2): never count sandwich/frontrun on the
      // destination pool — the executor will never take them.
      nets.sandwich = { gross: null, gasUSD: null, feesUSD: null, net: null, skipped: 'guardrail — destination pool' };
      nets.frontrun = { gross: null, gasUSD: null, feesUSD: null, net: null, skipped: 'guardrail — destination pool' };
    } else {
      nets.sandwich = mk(CAPTURE.sandwich, GAS_UNITS.sandwich, 2);
      nets.frontrun = mk(CAPTURE.frontrun, GAS_UNITS.frontrun, 1);
    }
    nets.backrun = mk(CAPTURE.backrun, GAS_UNITS.backrun, 2);
    // Arbitrage uses the cross-venue spread, not the victim impact.
    const arbGross = spread != null ? pos * spread * CAPTURE.arbitrage : 0;
    const arbGas = this._gasUSD(GAS_UNITS.arbitrage);
    const arbFees = pos * FEE_PER_LEG * 2;
    nets.arbitrage = { gross: Number(arbGross.toFixed(4)), gasUSD: Number(arbGas.toFixed(4)), feesUSD: Number(arbFees.toFixed(4)), net: Number((arbGross - arbGas - arbFees).toFixed(4)) };
    return nets;
  }

  _perPair(pool) {
    const key = `${pool.baseSymbol}/${pool.quoteSymbol}`;
    if (!this.stats.perPair[key]) {
      this.stats.perPair[key] = { pairAddress: pool.pairAddress, otherToken: pool.otherToken, inFalScope: FAL2_SCOPE_TOKENS.has(pool.otherToken), episodesOpened: 0, episodesWinnable: 0, winnableValueUSD: 0 };
    }
    return this.stats.perPair[key];
  }

  // Read-only episode-time capture check. Fire-and-forget: never blocks or
  // crashes the watcher; failures are counted, not thrown.
  async _episodeQuoteCheck(pool, ep) {
    try {
      if (!FAL2_SCOPE_TOKENS.has(pool.otherToken)) return;
      const now = Date.now();
      if (now - this._lastQuoteCheckAt < QUOTE_CHECK_MIN_INTERVAL_MS) {
        this.stats.quoteCheck.skippedRateLimit++;
        return;
      }
      this._lastQuoteCheckAt = now;
      if (!this.provider || this.bnbPriceUSD == null) return;
      const testBNB = POSITION_USD / this.bnbPriceUSD; // Tier-1 $50 equivalent
      const fal2 = new ethers.Contract(FAL2_ADDRESS, FAL2_QUOTE_ABI, this.provider);
      const res = await this._race(fal2.quoteBest(ethers.parseEther(testBNB.toFixed(8))), 12_000);
      const profitable = !!res[0];
      const grossBNB = Number(ethers.formatEther(res[4]));
      const qc = this.stats.quoteCheck;
      qc.checks++;
      if (profitable) qc.profitable++;
      qc.sumGrossBNB = Number((qc.sumGrossBNB + grossBNB).toFixed(8));
      qc.sumGrossUSD = Number((qc.sumGrossUSD + grossBNB * this.bnbPriceUSD).toFixed(4));
      qc.lastCheckAt = new Date().toISOString();
      qc.lastResult = { episode: ep.id, pool: ep.pool, profitable, grossBNB, grossUSD: Number((grossBNB * this.bnbPriceUSD).toFixed(4)), testAmountUSD: POSITION_USD };
      ep.quoteCheck = qc.lastResult;
      this.log(`🎯 Quote check @ episode ${ep.id} (${ep.pool}, $50 size): profitable=${profitable} gross=${grossBNB.toFixed(6)} BNB ($${(grossBNB * this.bnbPriceUSD).toFixed(2)}) | hit rate ${qc.profitable}/${qc.checks}`);
    } catch (e) {
      this.stats.quoteCheck.errors++;
      this.log(`⚠️ Episode quote check failed (counted, watcher unaffected): ${(e.message || '').slice(0, 100)}`, 'warn');
    }
  }

  _openEpisode(pool, trade, pricePrev, pricePost) {
    const now = Date.now();
    const sizeUSD = Number(trade.volume_in_usd);
    const impact = pricePrev > 0 ? Math.abs(pricePost - pricePrev) / pricePrev : 0;
    // Benford flag: digit flagged against the rolling distribution BEFORE
    // this trade is added (no self-inclusion bias).
    const digit = firstSigDigit(sizeUSD);
    const b = C.benfordChiSq(this.benfordCounts);
    const benfordFlag = digit >= 1 && digit <= 9 && b.flaggedDigits.includes(digit);
    this.benfordCounts[digit] = (this.benfordCounts[digit] || 0) + 1;
    const bAfter = C.benfordChiSq(this.benfordCounts);
    this.stats.benford = { n: bAfter.n, chiSq: bAfter.chiSq, flaggedDigits: bAfter.flaggedDigits };
    // Cross-venue spread at the episode (arbitrage tactic).
    const fair = this._fairPrice(pool);
    const spread = fair != null && fair > 0 ? Math.abs(pricePost - fair) / fair : null;
    const tactics = this._tacticNets(pool, impact, spread);
    const id = `ep-${++this.episodeSeq}`;
    const ep = {
      id, pool: `${pool.baseSymbol}/${pool.quoteSymbol}`, pair: pool.pairAddress,
      isKeno: !!pool.isKeno, txHash: trade.tx_hash,
      block: Number(trade.block_number), seenAt: new Date(now).toISOString(),
      sizeUSD: Number(sizeUSD.toFixed(2)),
      pricePrev: Number(pricePrev.toFixed(6)), pricePost: Number(pricePost.toFixed(6)),
      impact: Number(impact.toFixed(6)),
      spread: spread != null ? Number(spread.toFixed(6)) : null,
      benfordFlag, benfordDigit: digit,
      tier: '1x', positionUSD: POSITION_USD,
      tactics, status: 'pending', resolvedAt: null, resolution: null,
      bestTactic: null, bestNet: null, tier1BestNet: null,
      cascade: null,
    };
    this.episodes.set(id, ep);
    this.stats.episodesOpened++;
    this._perPair(pool).episodesOpened++;
    this._episodeQuoteCheck(pool, ep).catch(() => {});
    if (pool.isKeno) this.stats.kenoLeg.episodes++;
    if (this.episodes.size > 500) {
      // Totals live in counters, not in stored episodes — dropping old
      // episode records loses no counts.
      const oldest = this.episodes.keys().next().value;
      this.episodes.delete(oldest);
    }
    return ep;
  }

  _resolveEpisode(ep, latestPrice, currentBlock) {
    const now = Date.now();
    const blockDiff = currentBlock != null ? currentBlock - ep.block : null;
    if (blockDiff != null && blockDiff < PERSIST_BLOCKS) return; // too early — wait
    // First observation >= 2 blocks after the trade. The dislocation is
    // winnable only if it is still >= 50% intact now.
    const deviationNow = ep.pricePrev > 0 ? Math.abs(latestPrice - ep.pricePrev) / ep.pricePrev : 0;
    const intact = ep.impact > 0 ? deviationNow / ep.impact : 0;
    const noInterveningTrade = latestPrice === ep.pricePost;
    ep.resolvedAt = new Date(now).toISOString();
    this.stats.episodesResolved++;
    // Best tactic overall (ceiling) and best Tier-1-takeable tactic
    // (arbitrage/backrun — what a Tier 1 executor could capture now).
    // Computed in BOTH branches so the episode record keeps the
    // counterfactual even when it is not winnable.
    let best = null;
    let bestNet = -Infinity;
    let tier1Best = null;
    let tier1Net = -Infinity;
    for (const [name, t] of Object.entries(ep.tactics)) {
      if (t.net == null) continue; // guardrail-skipped
      if (t.net > bestNet) { bestNet = t.net; best = name; }
      if ((name === 'arbitrage' || name === 'backrun') && t.net > tier1Net) { tier1Net = t.net; tier1Best = name; }
    }
    ep.bestTactic = bestNet > 0 ? best : null;
    ep.bestNet = bestNet > 0 ? Number(bestNet.toFixed(4)) : 0;
    ep.tier1BestNet = tier1Net > 0 ? Number(tier1Net.toFixed(4)) : 0;
    const persisted = deviationNow >= PERSIST_FRACTION * ep.impact && ep.impact > 0;
    // Winnable means BOTH: the dislocation persisted AND at least one
    // tactic is net-positive after gas + fees. A 1 bp impact on a deep
    // pool persists trivially but captures $0.003 on a $50 position
    // against ~$0.18 of fees — that is not winnable value, and
    // counting it as winnable would inflate the episode count with
    // zero-value noise.
    if (persisted && bestNet > 0) {
      ep.status = 'winnable';
      ep.resolution = noInterveningTrade
        ? `dislocation intact (${(intact * 100).toFixed(0)}%) at block +${blockDiff} — no intervening trade since the trigger`
        : `dislocation ${(intact * 100).toFixed(0)}% intact at block +${blockDiff}`;
      // Per-tactic totals (independent counterfactuals).
      for (const [name, t] of Object.entries(ep.tactics)) {
        if (t.net != null && t.net > 0) {
          this.stats.perTactic[name].episodes++;
          this.stats.perTactic[name].winnableValueUSD = Number((this.stats.perTactic[name].winnableValueUSD + t.net).toFixed(4));
        }
      }
      this.stats.episodesWinnable++;
      const ppPool = this.pools.get(ep.pair.toLowerCase());
      if (ppPool) {
        const pp = this._perPair(ppPool);
        pp.episodesWinnable++;
        pp.winnableValueUSD = Number((pp.winnableValueUSD + ep.tier1BestNet).toFixed(4));
      }
      this.stats.winnableValueUSD = Number((this.stats.winnableValueUSD + ep.tier1BestNet).toFixed(4));
      this.stats.winnableValueAllTacticsUSD = Number((this.stats.winnableValueAllTacticsUSD + ep.bestNet).toFixed(4));
      const c = {
        pool: Number((ep.tier1BestNet * 0.40).toFixed(4)),
        stakers: Number((ep.tier1BestNet * 0.30).toFixed(4)),
        reserve: Number((ep.tier1BestNet * 0.20).toFixed(4)),
        treasury: Number((ep.tier1BestNet * 0.10).toFixed(4)),
      };
      ep.cascade = c;
      this.stats.cascade.pool = Number((this.stats.cascade.pool + c.pool).toFixed(4));
      this.stats.cascade.stakers = Number((this.stats.cascade.stakers + c.stakers).toFixed(4));
      this.stats.cascade.reserve = Number((this.stats.cascade.reserve + c.reserve).toFixed(4));
      this.stats.cascade.treasury = Number((this.stats.cascade.treasury + c.treasury).toFixed(4));
      if (ep.isKeno) {
        this.stats.kenoLeg.winnable++;
        this.stats.kenoLeg.winnableValueUSD = Number((this.stats.kenoLeg.winnableValueUSD + ep.tier1BestNet).toFixed(4));
      }
      this.log(
        `💰 MEV-D EPISODE WINNABLE | ${ep.pool} | $${ep.sizeUSD.toLocaleString()} trade @ block ${ep.block} | ` +
        `impact ${(ep.impact * 100).toFixed(2)}% | ${ep.resolution} | best: ${ep.bestTactic || 'none'} $${ep.bestNet.toFixed(2)} ` +
        `| Tier-1 best: ${tier1Best || 'none'} $${ep.tier1BestNet.toFixed(2)} | Benford ${ep.benfordFlag ? `FLAGGED (digit ${ep.benfordDigit})` : 'ok'}`
      );
    } else {
      ep.status = 'not-winnable';
      if (!persisted) {
        ep.notWinnableReason = 'reverted';
        ep.resolution = `dislocation reverted — only ${(intact * 100).toFixed(0)}% intact at block +${blockDiff} (needed >= 50%)`;
      } else {
        ep.notWinnableReason = 'no-value';
        ep.resolution = `dislocation persisted (${(intact * 100).toFixed(0)}% intact) but no tactic net-positive — impact ${(ep.impact * 100).toFixed(2)}% too small vs gas+fees at $50 position (best net $${Math.max(bestNet, 0).toFixed(2)})`;
        this.stats.episodesPersistedNoValue++;
      }
      this.stats.episodesNotWinnable++;
      this.log(
        `📉 MEV-D EPISODE NOT WINNABLE | ${ep.pool} | $${ep.sizeUSD.toLocaleString()} trade @ block ${ep.block} | ` +
        `impact ${(ep.impact * 100).toFixed(2)}% | ${ep.resolution} | Benford ${ep.benfordFlag ? `FLAGGED (digit ${ep.benfordDigit})` : 'ok'}`
      );
    }
  }

  // One pool's recent trades from GeckoTerminal (newest first). Returns
  // { trades: [...] } or { error } — a failed source is reported, never
  // silently treated as "no trades".
  async _fetchPoolTrades(pool) {
    const url = `${GECKOTERMINAL}/${pool.pairAddress}/trades?page=1`;
    const r = await C.fetchJson(url, { timeoutMs: 15_000 });
    if (!r.ok || !r.data || !Array.isArray(r.data.data)) {
      pool.lastFetchOk = false;
      pool.lastError = `GeckoTerminal HTTP ${r.status || 'fail'}: ${(r.error || r.raw || '').slice(0, 80)}`;
      // 429/5xx backoff: do not hammer a failing source every cycle.
      pool.nextFetchAt = Date.now() + 120_000;
      return { error: pool.lastError };
    }
    pool.lastFetchOk = true;
    pool.lastError = null;
    return { trades: r.data.data.map((t) => t.attributes).filter(Boolean) };
  }

  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return;
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    this.stats.sources.geckoterminal.callsLastCycle = 0;
    try {
      await this._prices();
      if (this.pools.size === 0) await this._discoverPools();
      await this._checkKenoPool();
      this.stats.poolsWatched = this.pools.size;

      // Per-pool trade fetch (oldest-first within the new batch so the
      // price series builds chronologically).
      //
      // RATE-LIMIT-AWARE (Dec 2, 2026 — GeckoTerminal 429s every pool
      // from Render's shared egress IP: 0/8 fetches OK for 4+ straight
      // cycles, while the same calls work from a dedicated IP): non-KENO
      // pools are fetched on alternating cycles (4 calls/cycle instead
      // of 8), the destination KENO pool — once it exists — is fetched
      // every cycle, a 429'd pool backs off 2 min, and calls are spaced
      // 1 s apart instead of bursting. Trade snapshots refresh
      // ~minutely and the 300-trade page covers ~10+ min, so a 2-min
      // per-pool cadence loses no trades — it only samples less often.
      const poolList = [...this.pools.values()];
      for (let idx = 0; idx < poolList.length; idx++) {
        const pool = poolList[idx];
        if (!pool.isKeno && (idx % 2) !== (this.stats.scanCount % 2)) continue;
        if (Date.now() < (pool.nextFetchAt || 0)) continue;
        // Capture the fetch state BEFORE the call — _fetchPoolTrades
        // sets lastFetchOk itself, so checking it after the call can
        // never see the transition.
        const wasOk = pool.lastFetchOk;
        const { trades, error } = await this._fetchPoolTrades(pool);
        this.stats.sources.geckoterminal.callsLastCycle++;
        // Space calls out — do not burst all pools within seconds.
        await new Promise((r) => setTimeout(r, 1000));
        if (error) {
          // Log only on transition to failure (and on recovery below) —
          // a persistently-down pool would otherwise spam every cycle.
          if (wasOk !== false) {
            this.log(`⚠️ ${pool.baseSymbol}/${pool.quoteSymbol} trades fetch failed: ${error} — pool state kept, retry next cycle`, 'warn');
          }
          this.stats.sources.geckoterminal.ok = false;
          this.stats.sources.geckoterminal.status = null;
          this.stats.sources.geckoterminal.lastError = `${pool.baseSymbol}/${pool.quoteSymbol}: ${error}`;
          continue;
        }
        if (wasOk === false) {
          this.log(`✅ ${pool.baseSymbol}/${pool.quoteSymbol} trades fetch recovered`);
        }
        this.stats.sources.geckoterminal.ok = true;
        this.stats.sources.geckoterminal.lastOkAt = new Date().toISOString();
        const fresh = [];
        for (const t of trades) {
          if (!t.tx_hash || pool.seenTx.has(t.tx_hash)) continue;
          fresh.push(t);
        }
        // Chronological order: GeckoTerminal returns newest first.
        fresh.reverse();
        if (!pool.seeded) {
          // Cycle 1 for this pool: seed the price baseline, open NO
          // episodes — trades that happened before the run started are
          // not part of the run (the Crank backlog lesson).
          for (const t of fresh) {
            pool.seenTx.add(t.tx_hash);
            const p = this._tradePrice(pool, t);
            if (p != null) pool.lastPrice = p;
          }
          pool.seeded = true;
          this.log(`📍 Baseline seeded for ${pool.baseSymbol}/${pool.quoteSymbol} (${pool.dexId}): last price ${pool.lastPrice != null ? pool.lastPrice.toFixed(4) : 'n/a'} — no episodes from pre-run trades.`);
          continue;
        }
        for (const t of fresh) {
          pool.seenTx.add(t.tx_hash);
          if (pool.seenTx.size > 3000) {
            const oldest = pool.seenTx.values().next().value;
            pool.seenTx.delete(oldest);
          }
          this.stats.tradesSeen++;
          if (pool.isKeno) this.stats.kenoLeg.tradesSeen++;
          const price = this._tradePrice(pool, t);
          if (price == null) continue;
          const volumeUSD = Number(t.volume_in_usd || 0);
          const pricePrev = pool.lastPrice;
          pool.lastPrice = price; // advance the series BEFORE opening the episode
          if (pricePrev == null || !(volumeUSD >= LARGE_TRADE_USD)) continue;
          this.stats.largeTrades++;
          if (pool.isKeno) this.stats.kenoLeg.largeTrades++;
          this._openEpisode(pool, t, pricePrev, price);
        }
      }

      // Resolve pending episodes (first observation >= 2 blocks after
      // the triggering trade). Stale episodes (> 10 min, never
      // evaluable) resolve as stale — NOT winnable (conservative).
      const now = Date.now();
      for (const ep of [...this.episodes.values()]) {
        if (ep.status !== 'pending') continue;
        if (now - Date.parse(ep.seenAt) > EPISODE_STALE_MS) {
          ep.status = 'stale';
          ep.resolvedAt = new Date(now).toISOString();
          ep.resolution = 'stale — no price observation >= 2 blocks after the trade within 10 min (pipeline gap, not winnable)';
          this.stats.episodesResolved++;
          this.stats.episodesStale++;
          continue;
        }
        const pool = this.pools.get(ep.pair.toLowerCase());
        const latestPrice = pool && pool.lastPrice != null ? pool.lastPrice : ep.pricePost;
        this._resolveEpisode(ep, latestPrice, this.currentBlock);
      }
    } catch (e) {
      this.log(`⚠️ Cycle error (watcher keeps running): ${(e.message || '').slice(0, 120)}`, 'warn');
    } finally {
      this._cycling = false;
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this._logSummary(cycleStart);
  }

  _projectedMonthly() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    if (elapsedDays < PROJECTION_MIN_ELAPSED_DAYS) return null;
    return (this.stats.winnableValueUSD / elapsedDays) * 30;
  }

  _logSummary(cycleStart) {
    const s = this.stats;
    const projected = this._projectedMonthly();
    const cg = C.coingeckoHealth();
    this.log(
      `📊 PAPER scan #${s.scanCount} | pools: ${s.poolsWatched} | trades seen: ${s.tradesSeen} (large >= $${LARGE_TRADE_USD.toLocaleString()}: ${s.largeTrades}) | ` +
      `episodes: ${s.episodesOpened} (winnable ${s.episodesWinnable} / reverted ${s.episodesNotWinnable - s.episodesPersistedNoValue} / no-value ${s.episodesPersistedNoValue} / stale ${s.episodesStale}) | ` +
      `winnable value (Tier-1 best): $${s.winnableValueUSD.toFixed(2)} | all-tactics ceiling: $${s.winnableValueAllTacticsUSD.toFixed(2)}` +
      ` | per-tactic: arb $${s.perTactic.arbitrage.winnableValueUSD.toFixed(2)} / backrun $${s.perTactic.backrun.winnableValueUSD.toFixed(2)} / sandwich $${s.perTactic.sandwich.winnableValueUSD.toFixed(2)} / frontrun $${s.perTactic.frontrun.winnableValueUSD.toFixed(2)}` +
      (projected != null ? ` | projected: $${projected.toFixed(2)}/mo` : ' | projected: n/a (< 6 h elapsed)') +
      ` | KENO leg: ${this.kenoLeg.active ? `ACTIVE ${this.kenoLeg.pairAddress.slice(0, 10)}…` : 'inactive — no pool yet'}` +
      ` | BNB $${this.bnbPriceUSD != null ? this.bnbPriceUSD.toFixed(2) : '?'} | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms` +
      (cg.lastError ? ` | CoinGecko: ${cg.lastError.slice(0, 60)}` : '')
    );
  }

  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'BSC RPC init failed' };
    this.running = true;
    this.log('🤖 MEV-D PAPER WATCHER started — PancakeSwap swaps on BSC (READ-ONLY, no executor, no txs)');
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (14 days). ${DECISION_RULE}`);
    this.log('🎯 Destination: KENO/BNB liquidity pool (POL). Guardrail ON — arb/backrun only on the destination pool. Winnability: dislocation >= 50% intact at >= 2 blocks.');
    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: 'MEV-D paper watcher started' };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ MEV-D paper watcher stopped (no txs were ever sent — watcher only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = this._projectedMonthly();
    const cg = C.coingeckoHealth();
    const winnableEps = [...this.episodes.values()]
      .filter((ep) => ep.status === 'winnable')
      .sort((a, b) => b.tier1BestNet - a.tier1BestNet)
      .slice(0, 10);
    const pendingEps = [...this.episodes.values()]
      .filter((ep) => ep.status === 'pending')
      .slice(0, 10);
    return {
      running: this.running,
      uptimeSeconds: Math.floor((Date.now() - this.runStartedAt) / 1000),
      scanCount: this.stats.scanCount,
      totalProfit: 0,
      tradeCount: 0,
      stats: this.stats,
      recentLogs: this.logs.slice(0, 30),
      paper: {
        mode: 'PAPER WATCHER ONLY — no executor, no transactions, no capital, no QuickNode',
        runStartedAt: new Date(this.runStartedAt).toISOString(),
        paperRunEnds: PAPER_RUN_ENDS,
        decisionRule: DECISION_RULE,
        destination: 'KENO/BNB liquidity pool (POL) — confirmed Nov 30, 2026',
        guardrail: 'ON (decided Dec 2, 2026) — MEV-D never sandwiches or frontruns the KENO/BNB destination pool itself; arbitrage and backrun allowed there. On the destination pool only arb/backrun counterfactuals are counted.',
        winnabilityProxy: `dislocation >= ${PERSIST_FRACTION * 100}% intact at the first observation >= ${PERSIST_BLOCKS} BSC blocks (~6 s) after the triggering trade (decided Dec 2, 2026 — stricter bar)`,
        scanCount: this.stats.scanCount,
        poolsWatched: [...this.pools.values()].map((p) => ({
          pair: `${p.baseSymbol}/${p.quoteSymbol}`,
          dex: p.dexId,
          pairAddress: p.pairAddress,
          liquidityUSD: Math.round(p.liquidityUSD),
          isKeno: p.isKeno,
          lastPrice: p.lastPrice,
          seeded: p.seeded,
          lastFetchOk: p.lastFetchOk,
          lastError: p.lastError,
        })),
        tradesSeen: this.stats.tradesSeen,
        largeTrades: this.stats.largeTrades,
        largeTradeThresholdUSD: LARGE_TRADE_USD,
        episodesOpened: this.stats.episodesOpened,
        episodesResolved: this.stats.episodesResolved,
        episodesWinnable: this.stats.episodesWinnable,
        episodesNotWinnable: this.stats.episodesNotWinnable,
        episodesPersistedNoValue: this.stats.episodesPersistedNoValue,
        episodesStale: this.stats.episodesStale,
        winnableValueUSD: Number(this.stats.winnableValueUSD.toFixed(2)),
        winnableValueAllTacticsUSD: Number(this.stats.winnableValueAllTacticsUSD.toFixed(2)),
        winnableValueBasis: 'headline = sum over winnable episodes of the best Tier-1-takeable tactic (max of arbitrage/backrun); per-tactic totals are independent counterfactuals — the same episode can appear in several tactics\' totals; all-tactics ceiling = best of all 4 tactics per episode',
        perTactic: {
          sandwich: { episodes: this.stats.perTactic.sandwich.episodes, winnableValueUSD: Number(this.stats.perTactic.sandwich.winnableValueUSD.toFixed(2)), tierGated: 'Tier 3+ — counted as counterfactual only; the paper tier stays 1x ($50)' },
          frontrun: { episodes: this.stats.perTactic.frontrun.episodes, winnableValueUSD: Number(this.stats.perTactic.frontrun.winnableValueUSD.toFixed(2)), tierGated: 'Tier 3+ — counted as counterfactual only; the paper tier stays 1x ($50)' },
          backrun: { episodes: this.stats.perTactic.backrun.episodes, winnableValueUSD: Number(this.stats.perTactic.backrun.winnableValueUSD.toFixed(2)), tierGated: null },
          arbitrage: { episodes: this.stats.perTactic.arbitrage.episodes, winnableValueUSD: Number(this.stats.perTactic.arbitrage.winnableValueUSD.toFixed(2)), tierGated: null },
        },
        perPair: this.stats.perPair,
        quoteCheck: {
          ...this.stats.quoteCheck,
          hitRate: this.stats.quoteCheck.checks > 0 ? Number((this.stats.quoteCheck.profitable / this.stats.quoteCheck.checks).toFixed(4)) : null,
          basis: 'read-only FlashArbLoan2 quoteBest() at Tier-1 $50-equivalent size, fired when an episode opens on an in-scope pair (WBNB vs USDT/BUSD/WETH/BTCB), max 1 per 30 s; paper hit rate, not earnings',
        },
        cascade: {
          pool: Number(this.stats.cascade.pool.toFixed(2)),
          stakers: Number(this.stats.cascade.stakers.toFixed(2)),
          reserve: Number(this.stats.cascade.reserve.toFixed(2)),
          treasury: Number(this.stats.cascade.treasury.toFixed(2)),
        },
        projectedMonthlyValueUSD: projected != null ? Number(projected.toFixed(2)) : null,
        projectedMonthlyBasis: 'headline winnable value / elapsed days x 30; null until 6 h elapsed; episodes are post-run-start only (cycle 1 seeds the baseline, opens no episodes)',
        elapsedDays: Number(elapsedDays.toFixed(3)),
        kenoLeg: {
          active: this.kenoLeg.active,
          pairAddress: this.kenoLeg.pairAddress,
          dexId: this.kenoLeg.dexId,
          foundAt: this.kenoLeg.foundAt,
          reason: this.kenoLeg.reason,
          tradesSeen: this.stats.kenoLeg.tradesSeen,
          largeTrades: this.stats.kenoLeg.largeTrades,
          episodes: this.stats.kenoLeg.episodes,
          winnable: this.stats.kenoLeg.winnable,
          winnableValueUSD: Number(this.stats.kenoLeg.winnableValueUSD.toFixed(2)),
        },
        benford: this.stats.benford,
        gasEstimateUSD: this.gasPriceWei != null && this.bnbPriceUSD != null
          ? Number(((Number(this.gasPriceWei) * GAS_UNITS.arbitrage * this.bnbPriceUSD) / 1e18).toFixed(4))
          : GAS_FALLBACK_USD_PER_TX,
        bnbPriceUSD: this.bnbPriceUSD != null ? Number(this.bnbPriceUSD.toFixed(2)) : null,
        currentBlock: this.currentBlock,
        sources: this.stats.sources,
        coingecko: cg,
        topWinnableEpisodes: winnableEps,
        pendingEpisodes: pendingEps,
      },
    };
  }
}

module.exports = MevDPaperWatcher;

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[MevDPaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new MevDPaperWatcher();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[MevDPaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[MevDPaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
