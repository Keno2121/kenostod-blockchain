'use strict';

/**
 * Kaprekar Factor — PAPER SCANNER (Sablier stream NFTs + Hedgey lockup NFTs)
 * =============================================================================
 * MONITOR ONLY. NO BUYER. NO TRANSACTIONS. NO CAPITAL. NO WALLET KEY.
 *
 * Scans marketplace listings for Sablier V2 stream NFTs (Lockup Linear +
 * Lockup Dynamic, v1.1 + v1.2) and Hedgey TokenLockupPlans NFTs (Ethereum /
 * Base / Arbitrum), computes each one's intrinsic value on-chain (remaining
 * vested amount), and counts listings priced below intrinsic value.
 *
 * The 7 Laws as operating rules (brainstorm 3):
 *   - Benford: a discount BEYOND 40% below intrinsic value is an anomaly,
 *     not a bargain — it is the statistical signature of a trap. Those
 *     listings are counted in the anomaly band, NEVER as candidates.
 *   - Inversion: only stable / BNB / ETH-denominated streams count — they
 *     convert cleanly to the destination. Long-tail-token streams are
 *     excluded outright (counted separately).
 *   - Euler: the paper test records the vesting horizon (months to maturity)
 *     so the continuous-compounding adder can be measured later, not assumed.
 *   - Kaprekar / Nash / Golden Ratio / Ramanujan: settlement rules for the
 *     BUILD phase, not the paper test — recorded in the paper object only.
 *
 * Data sources (read-only): Reservoir asks API (no key) + OpenSea API v2
 * (needs OPENSEA_API_KEY — free key from developer.opensea.io; without it
 * the scanner records openseaApiKeyNeeded and does NOT count zeros as a
 * market signal). On-chain reads via PUBLIC RPC eth_call only — NO
 * QuickNode. Prices via CoinGecko free API.
 *
 * Sablier ABIs verified from the published @sablier/v2-core artifacts
 * (v1.1 + v1.2 getStream structs — the two versions differ, so each has
 * its own ABI). Hedgey Plan struct verified from the public
 * TokenLockupPlans source (plans[planId].amount = remaining total).
 *
 * Paper run: Nov 29 -> Dec 13, 2026 (2 weeks).
 * DECISION RULE: fewer than 2 deals/month at $25+ profit in stable/BNB/ETH
 * streams = do NOT build the buyer.
 *
 * Follows the FALLiquidatorPaperMonitor skeleton and registers in
 * bot-server.js as 'kaprekar-factor-paper'.
 */

const { ethers } = require('ethers');
const C = require('./PaperTestCommon');

const PAPER_RUN_ENDS = '2026-12-13';
const DECISION_RULE = 'Fewer than 2 deals/month at $25+ profit in stable/BNB/ETH streams = do NOT build the buyer.';
const SCAN_INTERVAL_MS = Number(process.env.FACTOR_PAPER_SCAN_MS || 300_000); // 5 min
const MAX_VALUATIONS_PER_CYCLE = Number(process.env.FACTOR_PAPER_MAX_VAL || 20);
const MIN_DISCOUNT = 0.15; // candidate threshold
const ANOMALY_DISCOUNT = 0.40; // beyond this: anomaly, not a bargain
const MIN_PROFIT_USD = 25;
const MARKETPLACE_FEE = 0.025;
const GAS_EST_USD = 1.0;

const CHAINS = [
  {
    key: 'ethereum', name: 'Ethereum', chainId: 1,
    rpcs: ['https://eth.llamarpc.com', 'https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com'],
    coingecko: 'ethereum',
    reservoirHost: 'https://api.reservoir.tools',
  },
  {
    key: 'base', name: 'Base', chainId: 8453,
    rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base.llamarpc.com'],
    coingecko: 'base',
    reservoirHost: 'https://api-base.reservoir.tools',
  },
  {
    key: 'arbitrum', name: 'Arbitrum', chainId: 42161,
    rpcs: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com', 'https://arbitrum.llamarpc.com'],
    coingecko: 'arbitrum-one',
    reservoirHost: 'https://api-arbitrum.reservoir.tools',
  },
];

// Sablier V2 deployments (docs.sablier.com, verified Nov 29, 2026).
const SABLIER = {
  ethereum: [
    { kind: 'linear', version: '1.2', address: '0x3962f6585946823440d274aD7C719B02b49DE51E' },
    { kind: 'dynamic', version: '1.2', address: '0x9DeaBf7815b42Bf4E9a03EEc35a486fF74ee7459' },
    { kind: 'linear', version: '1.1', address: '0xAFb979d9afAd1aD27C5eFf4E27226E3AB9e5dCC9' },
    { kind: 'dynamic', version: '1.1', address: '0x7CC7e125d83A581ff438608490Cc0f7bDff79127' },
  ],
  arbitrum: [
    { kind: 'linear', version: '1.2', address: '0x05a323a4C936fed6D02134c5f0877215CD186b51' },
    { kind: 'dynamic', version: '1.2', address: '0x53F5eEB133B99C6e59108F35bCC7a116da50c5ce' },
    { kind: 'linear', version: '1.1', address: '0xFDD9d122B451F549f48c4942c6fa6646D849e8C1' },
    { kind: 'dynamic', version: '1.1', address: '0xf390cE6f54e4dc7C5A5f7f8689062b7591F7111d' },
  ],
  base: [
    { kind: 'linear', version: '1.2', address: '0x4CB16D4153123A74Bc724d161050959754f378D8' },
    { kind: 'dynamic', version: '1.2', address: '0xF9E9eD67DD2Fab3b3ca024A2d66Fcf0764d36742' },
    { kind: 'linear', version: '1.1', address: '0xB24B65E015620455bB41deAAd4e1902f1Be9805f' },
    { kind: 'dynamic', version: '1.1', address: '0x461E13056a3a3265CEF4c593F01b2e960755dE91' },
  ],
};
// Hedgey TokenLockupPlans — same CREATE2 address on ETH/Base/Arbitrum.
// Non-revocable + transferable by design (the Bound variant is a different
// contract and is NOT scanned).
const HEDGEY = '0x1961A23409CA59EEDCA6a99c97E4087DaD752486';

// Sablier getStream ABIs — v1.1 and v1.2 structs DIFFER (v1.2 adds recipient
// and moves cliffTime). Verified from @sablier/v2-core artifacts.
const SABLIER_LINEAR_V12_ABI = [
  'function getStream(uint256 streamId) view returns (tuple(address sender, address recipient, uint40 startTime, bool isCancelable, bool wasCanceled, address asset, uint40 endTime, bool isDepleted, bool isStream, bool isTransferable, tuple(uint128 deposited, uint128 withdrawn, uint128 refunded) amounts, uint40 cliffTime))',
];
const SABLIER_LINEAR_V11_ABI = [
  'function getStream(uint256 streamId) view returns (tuple(address sender, uint40 startTime, uint40 cliffTime, bool isCancelable, bool wasCanceled, address asset, uint40 endTime, bool isDepleted, bool isStream, bool isTransferable, tuple(uint128 deposited, uint128 withdrawn, uint128 refunded) amounts))',
];
const SABLIER_DYNAMIC_V12_ABI = [
  'function getStream(uint256 streamId) view returns (tuple(address sender, address recipient, uint40 startTime, uint40 endTime, bool isCancelable, bool wasCanceled, address asset, bool isDepleted, bool isStream, bool isTransferable, tuple(uint128 deposited, uint128 withdrawn, uint128 refunded) amounts, tuple(uint128 amount, uint64 exponent, uint40 timestamp)[] segments))',
];
const SABLIER_DYNAMIC_V11_ABI = [
  'function getStream(uint256 streamId) view returns (tuple(address sender, uint40 startTime, uint40 endTime, bool isCancelable, bool wasCanceled, address asset, bool isDepleted, bool isStream, bool isTransferable, tuple(uint128 deposited, uint128 withdrawn, uint128 refunded) amounts, tuple(uint128 amount, uint64 exponent, uint40 milestone)[] segments))',
];
const HEDGEY_ABI = [
  'function plans(uint256 planId) view returns (address token, uint256 amount, uint256 start, uint256 cliff, uint256 rate, uint256 period)',
];
const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];
const STABLE_SYMBOLS = new Set(['USDC', 'USDT', 'DAI', 'USDE', 'FRAX', 'TUSD', 'BUSD', 'USDC.E', 'USDBC']);
const MAJOR_SYMBOLS = new Set(['WETH', 'ETH', 'WBNB', 'BNB']);

class KaprekarFactorPaperScanner {
  constructor() {
    this.running = false;
    this.providers = new Map();
    this.decimalsCache = new Map();
    this.symbolCache = new Map();
    this.seenListings = new Map(); // `${chain}:${contract}:${tokenId}` -> { priceUSD, intrinsicUSD, candidate, band, at }
    this.runStartedAt = Date.now();
    this.openseaKey = process.env.OPENSEA_API_KEY || null;
    this.stats = {
      scanCount: 0,
      listingsSeen: 0,
      listingsNew: 0,
      valuationsAttempted: 0,
      valuationsFailed: 0,
      depletedSkipped: 0,
      cancelableSkipped: 0,
      nonTransferableSkipped: 0,
      longTailSkipped: 0,
      unpricedSkipped: 0,
      candidatesNormal: 0,
      candidatesAnomalyBand: 0,
      totalProfitUSD: 0,
      totalIntrinsicUSD: 0,
      marketplaceErrors: 0,
      rpcErrors: 0,
      lastCycleAt: null,
      lastCandidateAt: null,
      sources: {},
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
    console.log(`[KaprekarFactorPaper] ${prefix} ${msg}`);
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
    this.log(`✅ Init done. OpenSea key: ${this.openseaKey ? 'configured' : 'NOT configured — listings need a free key'}`);
    return true;
  }

  async _decimals(chain, tokenAddr) {
    const key = `${chain.key}:${tokenAddr.toLowerCase()}`;
    if (this.decimalsCache.has(key)) return this.decimalsCache.get(key);
    try {
      const erc = new ethers.Contract(tokenAddr, ERC20_ABI, this._provider(chain.key));
      const d = Number(await this._race(erc.decimals(), 10_000));
      this.decimalsCache.set(key, d);
      return d;
    } catch (_) { this.decimalsCache.set(key, 18); return 18; }
  }

  async _symbol(chain, tokenAddr) {
    const key = `${chain.key}:${tokenAddr.toLowerCase()}`;
    if (this.symbolCache.has(key)) return this.symbolCache.get(key);
    try {
      const erc = new ethers.Contract(tokenAddr, ERC20_ABI, this._provider(chain.key));
      const s = String(await this._race(erc.symbol(), 10_000));
      this.symbolCache.set(key, s);
      return s;
    } catch (_) { this.symbolCache.set(key, '?'); return '?'; }
  }

  // stable / BNB / ETH only — everything else is long-tail and excluded.
  async _denomination(chain, tokenAddr) {
    const lower = tokenAddr.toLowerCase();
    if ((C.KNOWN_STABLES[chain.key] || new Set()).has(lower)) return 'stable';
    if ((C.KNOWN_MAJORS[chain.key] || new Set()).has(lower)) return 'major';
    const sym = (await this._symbol(chain, tokenAddr)).toUpperCase();
    if (STABLE_SYMBOLS.has(sym)) return 'stable';
    if (MAJOR_SYMBOLS.has(sym)) return 'major';
    return 'long-tail';
  }

  _sablierAbi(kind, version) {
    if (kind === 'linear') return version === '1.2' ? SABLIER_LINEAR_V12_ABI : SABLIER_LINEAR_V11_ABI;
    return version === '1.2' ? SABLIER_DYNAMIC_V12_ABI : SABLIER_DYNAMIC_V11_ABI;
  }

  // Intrinsic value of one stream/lockup NFT, in USD. Returns null on failure.
  async _intrinsicValue(chain, contractInfo, tokenId) {
    const provider = this._provider(chain.key);
    if (!provider) return null;
    try {
      let asset, remaining, endTime, cancelable, transferable, wasCanceled, isDepleted;
      if (contractInfo.type === 'sablier') {
        const c = new ethers.Contract(contractInfo.address, this._sablierAbi(contractInfo.kind, contractInfo.version), provider);
        const s = await this._race(c.getStream(tokenId), 15_000);
        asset = (s.asset ?? s[5] ?? s[6]).toLowerCase?.() || String(s.asset).toLowerCase();
        // Field positions differ between versions — prefer named access.
        const amounts = s.amounts;
        const deposited = BigInt(amounts.deposited ?? amounts[0]);
        const withdrawn = BigInt(amounts.withdrawn ?? amounts[1]);
        const refunded = BigInt(amounts.refunded ?? amounts[2]);
        remaining = deposited - withdrawn - refunded;
        cancelable = s.isCancelable;
        transferable = s.isTransferable;
        wasCanceled = s.wasCanceled;
        isDepleted = s.isDepleted;
        endTime = Number(s.endTime);
        if (s.isStream === false) return { skip: 'not-a-stream' };
      } else {
        const c = new ethers.Contract(contractInfo.address, HEDGEY_ABI, provider);
        const p = await this._race(c.plans(tokenId), 15_000);
        asset = String(p.token ?? p[0]).toLowerCase();
        remaining = BigInt(p.amount ?? p[1]);
        // Hedgey lockups are non-revocable + transferable by design.
        cancelable = false;
        transferable = true;
        wasCanceled = false;
        isDepleted = remaining === 0n;
        endTime = null; // derived from rate/period below if needed
      }
      if (wasCanceled) return { skip: 'canceled' };
      if (isDepleted || remaining <= 0n) return { skip: 'depleted' };
      if (cancelable) return { skip: 'cancelable' };
      if (!transferable) return { skip: 'non-transferable' };
      const denom = await this._denomination(chain, asset);
      if (denom === 'long-tail') return { skip: 'long-tail', asset };
      const dec = await this._decimals(chain, asset);
      const prices = await C.coingeckoPrices(chain.coingecko, [asset]);
      const price = prices.get(asset);
      if (price == null) return { skip: 'unpriced', asset };
      const intrinsicUSD = (Number(remaining) / 10 ** dec) * price;
      const monthsToMaturity = endTime ? Math.max(0, (endTime * 1000 - Date.now()) / 2_629_746_000) : null;
      return { intrinsicUSD, asset, denom, monthsToMaturity, remaining: remaining.toString() };
    } catch (e) {
      this.stats.rpcErrors++;
      return null;
    }
  }

  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return;
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    try {
      // 1) Listings for every stream/lockup contract on every chain.
      const allListings = [];
      for (const chain of CHAINS) {
        const contracts = [];
        for (const s of SABLIER[chain.key]) contracts.push({ type: 'sablier', kind: s.kind, version: s.version, address: s.address });
        contracts.push({ type: 'hedgey', address: HEDGEY });
        for (const ct of contracts) {
          const { listings, sources } = await C.fetchListingsForContract({
            chainKey: chain.key,
            contract: ct.address,
            reservoirHost: chain.reservoirHost,
            openseaKey: this.openseaKey,
            limit: 50,
          });
          this.stats.sources[`${chain.key}:${ct.address.slice(0, 10)}`] = sources;
          if (!sources.reservoir.ok) this.stats.marketplaceErrors++;
          if (this.openseaKey && !sources.opensea.ok) this.stats.marketplaceErrors++;
          for (const l of listings) {
            l.chain = chain.key;
            l.contractInfo = ct;
            allListings.push(l);
          }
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
            ? (l.chain === 'ethereum' ? '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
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

      // 3) Value a bounded slice (round-robin across cycles).
      this.stats.listingsSeen += priced.length;
      const fresh = priced.filter((l) => {
        const key = `${l.chain}:${l.contractInfo.address}:${l.tokenId}`;
        const prev = this.seenListings.get(key);
        if (!prev) return true;
        return Math.abs(l.priceUSD - prev.priceUSD) / Math.max(prev.priceUSD, 0.01) > 0.1;
      });
      const slice = [];
      for (let i = 0; i < Math.min(MAX_VALUATIONS_PER_CYCLE, fresh.length); i++) {
        slice.push(fresh[(this._valuationCursor + i) % fresh.length]);
      }
      this._valuationCursor = (this._valuationCursor + MAX_VALUATIONS_PER_CYCLE) % Math.max(fresh.length, 1);

      for (const l of slice) {
        const key = `${l.chain}:${l.contractInfo.address}:${l.tokenId}`;
        const chain = CHAINS.find((c) => c.key === l.chain);
        this.stats.valuationsAttempted++;
        const val = await this._intrinsicValue(chain, l.contractInfo, l.tokenId);
        if (!val) { this.stats.valuationsFailed++; continue; }
        if (val.skip) {
          if (val.skip === 'depleted' || val.skip === 'canceled' || val.skip === 'not-a-stream') this.stats.depletedSkipped++;
          else if (val.skip === 'cancelable') this.stats.cancelableSkipped++;
          else if (val.skip === 'non-transferable') this.stats.nonTransferableSkipped++;
          else if (val.skip === 'long-tail') this.stats.longTailSkipped++;
          else if (val.skip === 'unpriced') this.stats.unpricedSkipped++;
          continue;
        }
        const prev = this.seenListings.get(key);
        const isNew = !prev;
        if (isNew) this.stats.listingsNew++;
        const discount = val.intrinsicUSD > 0 ? (val.intrinsicUSD - l.priceUSD) / val.intrinsicUSD : 0;
        const band = discount > ANOMALY_DISCOUNT ? 'anomaly' : discount >= MIN_DISCOUNT ? 'normal' : 'none';
        this.seenListings.set(key, { priceUSD: l.priceUSD, intrinsicUSD: val.intrinsicUSD, band, at: Date.now() });
        if (band === 'none') continue;
        const profit = (val.intrinsicUSD - l.priceUSD) - l.priceUSD * MARKETPLACE_FEE - GAS_EST_USD;
        if (profit < MIN_PROFIT_USD) continue;
        if (prev && prev.candidate) continue; // same episode — already counted
        this.seenListings.get(key).candidate = true;
        this.stats.totalIntrinsicUSD += val.intrinsicUSD;
        this.stats.totalProfitUSD += profit;
        this.stats.lastCandidateAt = new Date().toISOString();
        if (band === 'anomaly') {
          this.stats.candidatesAnomalyBand++;
          this.log(
            `⚠️ FACTOR ANOMALY-BAND | ${chain.name} ${l.contractInfo.type} #${l.tokenId} | ` +
            `list $${l.priceUSD.toFixed(2)} | intrinsic $${val.intrinsicUSD.toFixed(2)} | ` +
            `discount ${(discount * 100).toFixed(1)}% (>40% — anomaly, NOT a candidate) | asset ${val.asset} (${val.denom}) | ${l.source}`
          );
        } else {
          this.stats.candidatesNormal++;
          this.log(
            `💰 FACTOR CANDIDATE | ${chain.name} ${l.contractInfo.type} ${l.contractInfo.kind || ''} #${l.tokenId} | ` +
            `list $${l.priceUSD.toFixed(2)} | intrinsic $${val.intrinsicUSD.toFixed(2)} | ` +
            `discount ${(discount * 100).toFixed(1)}% | est. profit $${profit.toFixed(2)} | ` +
            `asset ${val.asset} (${val.denom})` +
            (val.monthsToMaturity != null ? ` | matures in ~${val.monthsToMaturity.toFixed(1)}mo` : '') +
            ` | ${l.source}`
          );
        }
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
    const projected = elapsedDays > 0.02 ? (s.candidatesNormal / elapsedDays) * 30 : null;
    this.log(
      `📊 PAPER scan #${s.scanCount} | listings seen: ${s.listingsSeen} (new ${s.listingsNew}) | ` +
      `valued: ${s.valuationsAttempted} (failed ${s.valuationsFailed}) | ` +
      `skipped: depleted ${s.depletedSkipped}, cancelable ${s.cancelableSkipped}, non-transferable ${s.nonTransferableSkipped}, long-tail ${s.longTailSkipped}, unpriced ${s.unpricedSkipped} | ` +
      `candidates (normal band): ${s.candidatesNormal} | anomaly band (>40%): ${s.candidatesAnomalyBand} | ` +
      `est. profit $${s.totalProfitUSD.toFixed(2)}` +
      (projected != null ? ` | projected: ${projected.toFixed(1)} deals/mo` : '') +
      ` | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms`
    );
  }

  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'RPC init failed' };
    this.running = true;
    this.log('🤖 Kaprekar Factor PAPER SCANNER started — Sablier + Hedgey stream/lockup NFTs (READ-ONLY, no buyer, no txs)');
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (2 weeks). ${DECISION_RULE}`);
    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: 'Kaprekar Factor paper scanner started' };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ Kaprekar Factor paper scanner stopped (no txs were ever sent — scanner only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02 ? (this.stats.candidatesNormal / elapsedDays) * 30 : null;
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
        skipped: {
          depleted: this.stats.depletedSkipped,
          cancelable: this.stats.cancelableSkipped,
          nonTransferable: this.stats.nonTransferableSkipped,
          longTail: this.stats.longTailSkipped,
          unpriced: this.stats.unpricedSkipped,
        },
        candidatesNormal: this.stats.candidatesNormal,
        candidatesAnomalyBand: this.stats.candidatesAnomalyBand,
        totalIntrinsicUSD: Number(this.stats.totalIntrinsicUSD.toFixed(2)),
        totalProfitUSD: Number(this.stats.totalProfitUSD.toFixed(2)),
        projectedMonthlyDeals: projected != null ? Number(projected.toFixed(2)) : null,
        elapsedDays: Number(elapsedDays.toFixed(3)),
        discountBands: { normalMin: MIN_DISCOUNT, anomalyAbove: ANOMALY_DISCOUNT, minProfitUSD: MIN_PROFIT_USD },
        sources: this.stats.sources,
        openseaApiKeyNeeded: !this.openseaKey,
        coingecko: cg,
      },
    };
  }
}

module.exports = KaprekarFactorPaperScanner;

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[KaprekarFactorPaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new KaprekarFactorPaperScanner();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[KaprekarFactorPaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[KaprekarFactorPaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
