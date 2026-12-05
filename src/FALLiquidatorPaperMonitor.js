'use strict';

/**
 * FAL Liquidator — PAPER MONITOR (Venus Core Pool, BSC)
 * ======================================================
 * MONITOR ONLY. NO EXECUTOR. NO TRANSACTIONS. NO CAPITAL. NO WALLET KEY.
 *
 * Watches Venus (BSC's biggest lending protocol) for loans that have gone
 * underwater (shortfall > 0 via Comptroller.getAccountLiquidity) and LOGS
 * each candidate: borrower, collateral asset + amount, debt asset + amount,
 * estimated repayable debt, estimated 10% liquidation bonus, timestamp.
 * That is all it does. It never repays, never liquidates, never sends a
 * transaction, never touches a wallet key. There is no executor code in
 * this file, on purpose.
 *
 * Data sources (all read-only eth_calls via the existing BSC RPC):
 *   - Comptroller.getAccountLiquidity(account) -> (error, liquidity, shortfall)
 *   - Comptroller.getAllMarkets() / closeFactorMantissa()
 *   - Comptroller.oracle() -> ResilientOracle.getUnderlyingPrice(vToken)
 *   - PoolLens.vTokenBalancesAll(...) (attempted first for enrichment;
 *     falls back to direct vToken calls if it reverts — observed Nov 28)
 *   - vToken Borrow events (eth_getLogs) for borrower discovery
 *
 * Verified live Nov 28, 2026 (public BSC RPC probe):
 *   - Comptroller 0xfD36E2c2a6789Db23113685031d7F16329158384, 55 core markets
 *   - closeFactor = 0.5 (50%). liquidationIncentiveMantissa() does NOT exist
 *     on the diamond Comptroller -> bonus uses the DOCUMENTED 10% (1.10).
 *   - Oracle prices are 1e18-scaled USD (vUSDC ~0.9999, vBNB ~$552).
 *   - getAccountLiquidity works. Public RPCs rate-limit eth_getLogs;
 *     production runs on BSC_RPC_PRIMARY (QuickNode, already wired in).
 *
 * Paper run: Nov 28 -> Dec 12, 2026 (2 weeks).
 * DECISION RULE: if the paper run shows less than ~$1,000/month of
 * repayable debt, do NOT build the executor.
 *
 * Follows the LiveArbBot skeleton (constructor/init/start/stop/log/getStatus).
 * Registered in bot-server.js as 'fal-liquidator-paper'. Enabled with no
 * requires: it needs only the BSC RPC, never a key.
 */

const { ethers } = require('ethers');

// ── Venus (BSC mainnet, verified) ────────────────────────────────────────────
const COMPTROLLER = '0xfD36E2c2a6789Db23113685031d7F16329158384';
const POOL_LENS   = '0x9459a33c0a4EAd7794497Da85867859CdB06aCc5'; // Venus docs, BNB Mainnet

// Documented Venus liquidation incentive: 10% bonus (repay $1,000 of bad
// debt -> seize $1,100 of collateral). The live read
// Comptroller.liquidationIncentiveMantissa() does not exist on the current
// diamond Comptroller (reverts "Diamond: Function does not exist"), so the
// documented value is used and labelled as such everywhere it appears.
const DOCUMENTED_LIQUIDATION_INCENTIVE = 1.10; // 10% gross bonus
const FALLBACK_CLOSE_FACTOR = 0.5;             // live read worked (0.5); fallback only

const COMPTROLLER_ABI = [
  'function getAllMarkets() view returns (address[])',
  'function closeFactorMantissa() view returns (uint256)',
  'function oracle() view returns (address)',
  'function getAccountLiquidity(address) view returns (uint256,uint256,uint256)',
];
const ORACLE_ABI = [
  'function getUnderlyingPrice(address) view returns (uint256)',
];
const POOL_LENS_ABI = [
  'function vTokenBalancesAll(address[] vTokens, address account) returns (tuple(address vToken, uint256 balanceOf, uint256 borrowBalanceCurrent, uint256 balanceOfUnderlying, uint256 tokenBalance, uint256 tokenAllowance)[])',
];
const VTOKEN_ABI = [
  'function symbol() view returns (string)',
  'function underlying() view returns (address)',
  'function balanceOf(address) view returns (uint256)',
  'function borrowBalanceCurrent(address) returns (uint256)',
  'function balanceOfUnderlying(address) returns (uint256)',
];
const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

const BORROW_TOPIC = ethers.id('Borrow(address,uint256,uint256,uint256)');

const BSC_RPC_ENDPOINTS = [
  process.env.BSC_RPC_PRIMARY,                // QuickNode URL — NEVER log its value
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org',
  'https://bsc.rpc.blxrbdn.com',
  'https://rpc-bsc.48.club',
].filter(Boolean);

// ── Paper-run config (env-overridable) ───────────────────────────────────────
const PAPER_RUN_ENDS = '2026-12-12'; // 2-week paper run ends Dec 12, 2026
const DECISION_RULE  = 'If paper run shows < ~$1,000/mo repayable debt, do NOT build the executor.';
const SCAN_INTERVAL_MS   = Number(process.env.FAL_PAPER_SCAN_MS || 60_000);       // 60s cycles
const LOOKBACK_BLOCKS    = Number(process.env.FAL_PAPER_LOOKBACK_BLOCKS || 100_000); // ~3.5 days of Borrow events at bootstrap (raised Dec 5, 2026 from 20,000/~17h: the monitor only tracked borrowers who borrowed inside the window, so the 181 borrowers it saw were a thin slice of Venus' borrower set while $2M+/day was being liquidated)
const LOG_CHUNK_BLOCKS   = 2_500;    // eth_getLogs chunk size (public RPCs cap ranges)
const MAX_CHECKS_PER_CYCLE = Number(process.env.FAL_PAPER_MAX_CHECKS || 150);      // round-robin cap
const DEDUPE_MINUTES     = 30;       // same borrower re-flagged inside this window: no double-count
const PRICE_REFRESH_EVERY_CYCLES = 5;

class FALLiquidatorPaperMonitor {
  constructor() {
    this.provider = null;
    this.rpcLabel = 'unknown';
    this.running  = false;

    this.comptroller = null;
    this.oracle      = null;
    this.poolLens    = null;
    this.markets     = [];   // { address, symbol, underlying, underlyingDecimals, underlyingSymbol }
    this.prices      = new Map(); // vToken address -> { price: bigint, at: ms }
    this.closeFactor = FALLBACK_CLOSE_FACTOR;
    this.incentive   = DOCUMENTED_LIQUIDATION_INCENTIVE;

    this.borrowers   = new Map(); // address -> { firstSeen: ms, lastChecked: ms }
    this.borrowerList = [];       // insertion order, for round-robin
    this.cursor      = 0;
    this.flagged     = new Map(); // address -> { firstFlaggedAt, lastFlaggedAt, repayableUSD, bonusUSD }
    this.uniqueFlagged = new Set();

    this.runStartedAt = Date.now();
    this.lastScannedBlock = null;

    this.stats = {
      scanCount:        0,
      checksTotal:      0,
      liquidityErrors:  0,
      getLogsErrors:    0,
      getLogsSkippedRanges: 0,
      borrowerParseErrors: 0,
      candidatesSeen:   0,   // distinct liquidation episodes logged
      totalRepayableDebtUSD: 0,
      totalEstBonusUSD:      0,
      poolLensOk:       0,
      poolLensFallback: 0,
      lastCycleAt:      null,
      lastCandidateAt:  null,
      uptime:           Date.now(),
    };

    this.logs = [];
    this._timer = null;
  }

  // ── Logging (same shape as LiveArbBot) ─────────────────────────────────────
  log(msg, level = 'info') {
    const entry = { time: new Date().toISOString(), msg, level };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.pop();
    const prefix = level === 'error' ? '🔴' : level === 'warn' ? '🟡' : '🟢';
    console.log(`[FALLiquidatorPaper] ${prefix} ${msg}`);
  }

  // ── USD math (pure BigInt; price is 1e18-scaled USD per whole underlying) ──
  _usd(amountSmallestUnits, price1e18, decimals) {
    if (!amountSmallestUnits || !price1e18) return 0;
    const scaled = (BigInt(amountSmallestUnits) * BigInt(price1e18)) / (10n ** BigInt(decimals));
    return Number(scaled) / 1e18;
  }

  // Race a promise against a wall-clock timeout. (ethers' FetchRequest
  // timeout does not fire on a hung connect in this environment, so the
  // race is the real guard — a hung RPC must fail fast, never stall.)
  _race(promise, ms) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC timeout after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  // ── RPC connect (never logs the endpoint URL value) ────────────────────────
  // Each endpoint gets a 15s per-request timeout: a hung RPC must fail fast
  // and fall through to the next endpoint instead of stalling the monitor.
  _makeProvider(rpc) {
    const req = new ethers.FetchRequest(rpc);
    req.timeout = 15_000;
    return new ethers.JsonRpcProvider(req);
  }

  async _connect() {
    for (let i = 0; i < BSC_RPC_ENDPOINTS.length; i++) {
      const rpc = BSC_RPC_ENDPOINTS[i];
      try {
        const provider = this._makeProvider(rpc);
        await this._race(provider.getBlockNumber(), 12_000);
        this.provider = provider;
        this._rpcIndex = i;
        // Label only — the URL (which may contain a key) is never printed.
        this.rpcLabel = (process.env.BSC_RPC_PRIMARY && rpc === process.env.BSC_RPC_PRIMARY)
          ? 'primary (QuickNode)'
          : `public fallback #${i}`;
        this.log(`✅ Connected to BSC (${this.rpcLabel})`);
        return true;
      } catch (e) {
        // Log WHY this endpoint failed (label + short error, never the URL):
        // a 401/403 on the primary usually means the QuickNode plan lapsed.
        const label = (process.env.BSC_RPC_PRIMARY && rpc === process.env.BSC_RPC_PRIMARY)
          ? 'primary (QuickNode)'
          : `public fallback #${i}`;
        this.log(`⚠️ RPC ${label} failed: ${(e.message || 'unknown').slice(0, 100)}`, 'warn');
        continue;
      }
    }
    this.log('❌ All BSC RPC endpoints failed', 'error');
    return false;
  }

  // Lazily built providers for the OTHER RPC endpoints, used only as a
  // fallback for eth_getLogs (the connected RPC may forbid/rate-limit it).
  // Labels only — URLs are never logged.
  _altProviders() {
    if (!this._altProvidersCache) {
      this._altProvidersCache = BSC_RPC_ENDPOINTS
        .map((rpc, i) => ({ rpc, i }))
        .filter(({ i }) => i !== this._rpcIndex)
        .map(({ rpc, i }) => ({
          label: (process.env.BSC_RPC_PRIMARY && rpc === process.env.BSC_RPC_PRIMARY)
            ? 'primary (QuickNode)' : `public fallback #${i}`,
          provider: this._makeProvider(rpc),
        }));
    }
    return this._altProvidersCache;
  }

  async _getLogsWithFallbacks(filter) {
    // Try the connected provider first, then each alternate once. Short
    // per-attempt race: a healthy RPC answers getLogs in <2s; 10s is
    // plenty to tell working from broken without stalling the cycle.
    const attempts = [{ label: this.rpcLabel, provider: this.provider }, ...this._altProviders()];
    let lastErr = null;
    for (const { label, provider } of attempts) {
      try {
        return await this._race(provider.getLogs(filter), 10_000);
      } catch (e) {
        lastErr = e;
        if (label !== this.rpcLabel) this.log(`⚠️ getLogs also failed on ${label} (${(e.message || '').slice(0, 60)})`, 'warn');
      }
    }
    throw lastErr || new Error('getLogs failed on all RPCs');
  }

  async init() {
    if (!(await this._connect())) return false;

    this.comptroller = new ethers.Contract(COMPTROLLER, COMPTROLLER_ABI, this.provider);
    this.poolLens = new ethers.Contract(POOL_LENS, POOL_LENS_ABI, this.provider);

    // Markets + close factor + oracle (live reads; documented fallbacks)
    try {
      const markets = await this._race(this.comptroller.getAllMarkets(), 15_000);
      this.log(`📋 Venus Core Pool: ${markets.length} markets`);
      // Fetch market metadata in parallel batches of 8 — sequential calls
      // on a slow public RPC took minutes for 55 markets.
      for (let i = 0; i < markets.length; i += 8) {
        const chunk = markets.slice(i, i + 8);
        const results = await Promise.allSettled(chunk.map((a) => this._fetchMarketMeta(a)));
        for (const r of results) if (r.status === 'fulfilled' && r.value) this.markets.push(r.value);
      }
      this.log(`📋 ${this.markets.length} markets usable`);
    } catch (e) {
      this.log(`❌ getAllMarkets failed: ${e.message.slice(0, 120)}`, 'error');
      return false;
    }

    try {
      const cf = await this._race(this.comptroller.closeFactorMantissa(), 15_000);
      this.closeFactor = Number(cf) / 1e18;
    } catch (_) {
      this.log(`⚠️ closeFactor read failed — using documented fallback ${FALLBACK_CLOSE_FACTOR}`, 'warn');
      this.closeFactor = FALLBACK_CLOSE_FACTOR;
    }
    this.log(`📐 Close factor: ${this.closeFactor} | Liquidation bonus: ${this.incentive} (documented 10% — live read unavailable on diamond Comptroller)`);

    try {
      const oracleAddr = await this._race(this.comptroller.oracle(), 15_000);
      this.oracle = new ethers.Contract(oracleAddr, ORACLE_ABI, this.provider);
      await this._refreshPrices();
    } catch (e) {
      this.log(`❌ Oracle setup failed: ${e.message.slice(0, 120)}`, 'error');
      return false;
    }

    // Bootstrap: Borrow events over the lookback window (best-effort, time-
    // boxed to 60s so a failing getLogs path can never block startup;
    // public RPCs rate-limit/forbid getLogs, QuickNode handles it).
    try {
      const latest = await this._race(this.provider.getBlockNumber(), 12_000);
      const from = Math.max(0, latest - LOOKBACK_BLOCKS);
      const found = await this._fetchBorrowers(from, latest, Date.now() + 60_000);
      this.lastScannedBlock = latest;
      this.log(`🔍 Bootstrap: ${found} borrowers from Borrow events (blocks ${from}–${latest})`);
    } catch (e) {
      this.log(`⚠️ Bootstrap Borrow scan failed (${e.message.slice(0, 100)}) — continuing with live tail only`, 'warn');
      try { this.lastScannedBlock = await this._race(this.provider.getBlockNumber(), 12_000); } catch (_) {}
    }
    return true;
  }

  // One market's metadata (symbol / underlying / decimals). Returns null on
  // failure — the caller skips that market. Underlying symbol is derived
  // from the vToken symbol (vUSDC -> USDC); no extra ERC20 symbol call.
  async _fetchMarketMeta(addr) {
    try {
      const vt = new ethers.Contract(addr, VTOKEN_ABI, this.provider);
      const symbol = await this._race(vt.symbol(), 10_000);
      let underlying = null, underlyingDecimals = 18;
      const underlyingSymbol = symbol.replace(/^v/, '') || symbol;
      try {
        underlying = await this._race(vt.underlying(), 10_000);
        const erc = new ethers.Contract(underlying, ERC20_ABI, this.provider);
        underlyingDecimals = Number(await this._race(erc.decimals(), 10_000));
      } catch (_) {
        // vBNB has no underlying() — native BNB, 18 decimals.
        underlying = null; underlyingDecimals = 18;
      }
      return { address: addr, symbol, underlying, underlyingDecimals, underlyingSymbol };
    } catch (e) {
      this.log(`⚠️ Skipping market ${addr.slice(0, 10)}…: ${(e.message || '').slice(0, 80)}`, 'warn');
      return null;
    }
  }

  async _refreshPrices() {
    if (!this.oracle) return;
    for (let i = 0; i < this.markets.length; i += 8) {
      const chunk = this.markets.slice(i, i + 8);
      await Promise.allSettled(chunk.map(async (m) => {
        try {
          const price = await this._race(this.oracle.getUnderlyingPrice(m.address), 10_000);
          this.prices.set(m.address, { price: BigInt(price), at: Date.now() });
        } catch (_) { /* keep last price */ }
      }));
    }
  }

  _priceOf(vTokenAddr) {
    const p = this.prices.get(vTokenAddr);
    return p ? p.price : 0n;
  }

  // ── Borrower discovery via Borrow events (chunked, failure-tolerant) ──────
  // deadlineMs (optional): stop trying after this wall-clock time and return
  // what was found — the bootstrap must never block startup indefinitely.
  async _fetchBorrowers(fromBlock, toBlock, deadlineMs = 0) {
    if (toBlock <= fromBlock || this.markets.length === 0) return 0;
    const addresses = this.markets.map((m) => m.address);
    let added = 0;
    let chunk = LOG_CHUNK_BLOCKS;
    let start = fromBlock;
    while (start <= toBlock) {
      if (deadlineMs && Date.now() > deadlineMs) {
        this.log(`⚠️ Borrower bootstrap time-box reached — continuing with ${added} borrowers found so far`, 'warn');
        break;
      }
      const end = Math.min(toBlock, start + chunk - 1);
      try {
        const logs = await this._getLogsWithFallbacks({ address: addresses, topics: [BORROW_TOPIC], fromBlock: start, toBlock: end });
        for (const l of logs) {
          try {
            // Venus Borrow(address borrower, uint, uint, uint) has NO indexed
            // params (VTokenInterfaces.sol), so the borrower is the first
            // 32-byte word of log.data — NOT topics[1], which is undefined
            // for every Borrow log. The old topics[1] read threw here and
            // the catch below silently skipped every borrower found.
            let borrower;
            if (l.topics && l.topics.length > 1 && l.topics[1]) {
              borrower = ethers.getAddress('0x' + l.topics[1].slice(26));
            } else if (l.data && l.data.length >= 66) {
              borrower = ethers.getAddress('0x' + l.data.slice(26, 66));
            } else {
              continue;
            }
            if (!this.borrowers.has(borrower)) {
              this.borrowers.set(borrower, { firstSeen: Date.now(), lastChecked: 0 });
              this.borrowerList.push(borrower);
              added++;
            }
          } catch (_) { this.stats.borrowerParseErrors++; }
        }
        start = end + 1;
        chunk = LOG_CHUNK_BLOCKS; // reset after success
      } catch (e) {
        this.stats.getLogsErrors++;
        if (chunk > 500) {
          chunk = Math.floor(chunk / 2); // shrink range and retry same window
          continue;
        }
        // Give up on this chunk: log it, skip ahead, keep running.
        this.stats.getLogsSkippedRanges++;
        this.log(`⚠️ getLogs failed for blocks ${start}–${end} (${(e.message || '').slice(0, 80)}) — range skipped`, 'warn');
        start = end + 1;
        chunk = LOG_CHUNK_BLOCKS;
      }
    }
    return added;
  }

  // ── One scan cycle ─────────────────────────────────────────────────────────
  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return; // never overlap cycles if one runs long
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    try {
      // 1) Tail: new Borrow events since last scan.
      try {
        const latest = await this._race(this.provider.getBlockNumber(), 12_000);
        if (this.lastScannedBlock != null && latest > this.lastScannedBlock) {
          const from = this.lastScannedBlock + 1;
          // Bound the tail per cycle so a long outage can't wedge the loop.
          const to = Math.min(latest, from + LOG_CHUNK_BLOCKS * 2 - 1);
          const added = await this._fetchBorrowers(from, to);
          if (added > 0) this.log(`🔍 Tail: +${added} new borrowers (blocks ${from}–${to})`);
          this.lastScannedBlock = to;
          if (to < latest) this.log(`⚠️ Tail behind head by ${latest - to} blocks — catching up next cycles`, 'warn');
        } else if (this.lastScannedBlock == null) {
          this.lastScannedBlock = latest;
        }
      } catch (e) {
        this.stats.getLogsErrors++;
        this.log(`⚠️ Tail Borrow scan failed: ${(e.message || '').slice(0, 100)}`, 'warn');
      }

      // 2) Round-robin liquidity checks.
      const n = this.borrowerList.length;
      if (n > 0) {
        const checks = Math.min(MAX_CHECKS_PER_CYCLE, n);
        for (let i = 0; i < checks; i++) {
          const addr = this.borrowerList[this.cursor % n];
          this.cursor = (this.cursor + 1) % n;
          await this._checkBorrower(addr);
        }
      }

      // 3) Refresh oracle prices every few cycles.
      if (this.stats.scanCount % PRICE_REFRESH_EVERY_CYCLES === 0) await this._refreshPrices();
    } catch (e) {
      this.log(`⚠️ Cycle error (monitor keeps running): ${(e.message || '').slice(0, 120)}`, 'warn');
    } finally {
      this._cycling = false;
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this._logSummary(cycleStart);
  }

  async _checkBorrower(addr) {
    this.stats.checksTotal++;
    let shortfall = 0n;
    try {
      const [err, , short] = await this._race(this.comptroller.getAccountLiquidity(addr), 10_000);
      if (err !== 0n) { this.stats.liquidityErrors++; return; }
      shortfall = short;
    } catch (_) { this.stats.liquidityErrors++; return; }
    const rec = this.borrowers.get(addr);
    if (rec) rec.lastChecked = Date.now();
    if (shortfall > 0n) {
      await this._enrichAndLog(addr, shortfall);
    } else if (this.flagged.has(addr)) {
      // Position healed (or was taken): episode closes, no re-count later.
      this.flagged.delete(addr);
      this.log(`✅ Position healed/closed: ${addr} (shortfall back to 0)`);
    }
  }

  // Direct vToken balance reads (fallback when PoolLens reverts).
  async _directBalances(addr) {
    const out = [];
    for (const m of this.markets) {
      try {
        const vt = new ethers.Contract(m.address, VTOKEN_ABI, this.provider);
        const borrowBalance = BigInt(await this._race(vt.borrowBalanceCurrent.staticCall(addr), 10_000));
        const balanceOfUnderlying = BigInt(await this._race(vt.balanceOfUnderlying.staticCall(addr), 10_000));
        out.push({ market: m, balanceOfUnderlying, borrowBalance });
      } catch (_) { /* market unreadable for this account — skip */ }
    }
    return out;
  }

  // ── Enrich a flagged borrower and log the candidate (paper only) ───────────
  async _enrichAndLog(addr, shortfall) {
    const shortfallUSD = Number(shortfall) / 1e18;
    let perMarket = null; // [{ market, balanceOfUnderlying, borrowBalance }]
    try {
      const res = await this._race(
        this.poolLens.vTokenBalancesAll.staticCall(this.markets.map((m) => m.address), addr),
        15_000
      );
      this.stats.poolLensOk++;
      perMarket = res.map((r, i) => ({
        market: this.markets[i],
        balanceOfUnderlying: BigInt(r.balanceOfUnderlying),
        borrowBalance: BigInt(r.borrowBalanceCurrent),
      }));
    } catch (_) {
      // PoolLens reverted (observed Nov 28) — fall back to direct vToken calls.
      this.stats.poolLensFallback++;
      try {
        perMarket = await this._race(this._directBalances(addr), 20_000);
      } catch (e) {
        this.log(`⚠️ Enrichment failed for ${addr} (${(e.message || '').slice(0, 80)}) — candidate noted, details unavailable`, 'warn');
        perMarket = [];
      }
    }

    let totalDebtUSD = 0, totalCollUSD = 0;
    let topDebt = null, topColl = null;
    for (const { market, balanceOfUnderlying, borrowBalance } of perMarket) {
      const price = this._priceOf(market.address);
      if (!price) continue;
      const debtUSD = this._usd(borrowBalance, price, market.underlyingDecimals);
      const collUSD = this._usd(balanceOfUnderlying, price, market.underlyingDecimals);
      if (debtUSD > 0) {
        totalDebtUSD += debtUSD;
        if (!topDebt || debtUSD > topDebt.usd) {
          topDebt = { symbol: market.underlyingSymbol, amount: Number(borrowBalance) / 10 ** market.underlyingDecimals, usd: debtUSD };
        }
      }
      if (collUSD > 0) {
        totalCollUSD += collUSD;
        if (!topColl || collUSD > topColl.usd) {
          topColl = { symbol: market.underlyingSymbol, amount: Number(balanceOfUnderlying) / 10 ** market.underlyingDecimals, usd: collUSD };
        }
      }
    }

    const repayableUSD = this.closeFactor * totalDebtUSD;
    const bonusUSD = repayableUSD * (this.incentive - 1);
    const now = Date.now();
    const prev = this.flagged.get(addr);
    const isNewEpisode = !prev || (now - prev.lastFlaggedAt > DEDUPE_MINUTES * 60_000);

    if (isNewEpisode) {
      this.flagged.set(addr, { firstFlaggedAt: prev ? prev.firstFlaggedAt : now, lastFlaggedAt: now, repayableUSD, bonusUSD });
      this.uniqueFlagged.add(addr);
      this.stats.candidatesSeen++;
      this.stats.totalRepayableDebtUSD += repayableUSD;
      this.stats.totalEstBonusUSD += bonusUSD;
      this.stats.lastCandidateAt = new Date().toISOString();
      const debtStr = topDebt ? `${topDebt.symbol} ${topDebt.amount.toFixed(4)} ($${topDebt.usd.toFixed(2)})` : 'n/a';
      const collStr = topColl ? `${topColl.symbol} ${topColl.amount.toFixed(4)} ($${topColl.usd.toFixed(2)})` : 'n/a';
      this.log(
        `💧 LIQUIDATION CANDIDATE | borrower ${addr} | debt: ${debtStr} | collateral: ${collStr} | ` +
        `total debt $${totalDebtUSD.toFixed(2)} | total collateral $${totalCollUSD.toFixed(2)} | ` +
        `shortfall $${shortfallUSD.toFixed(2)} | repayable ~$${repayableUSD.toFixed(2)} | ` +
        `est. bonus ~$${bonusUSD.toFixed(2)} (10% gross, documented) | ${new Date().toISOString()}`
      );
    } else {
      this.flagged.set(addr, { ...prev, lastFlaggedAt: now, repayableUSD, bonusUSD });
      if (Math.abs(repayableUSD - prev.repayableUSD) / Math.max(prev.repayableUSD, 1) > 0.1) {
        this.log(`💧 Candidate update: ${addr} repayable now ~$${repayableUSD.toFixed(2)} (was $${prev.repayableUSD.toFixed(2)})`);
      }
    }
  }

  _logSummary(cycleStart) {
    const s = this.stats;
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02
      ? (s.totalRepayableDebtUSD / elapsedDays) * 30
      : null;
    this.log(
      `📊 PAPER scan #${s.scanCount} | borrowers tracked: ${this.borrowerList.length} | ` +
      `checks total: ${s.checksTotal} | candidates: ${s.candidatesSeen} (unique ${this.uniqueFlagged.size}, active ${this.flagged.size}) | ` +
      `repayable seen: $${s.totalRepayableDebtUSD.toFixed(2)} | est. bonus: $${s.totalEstBonusUSD.toFixed(2)}` +
      (projected != null ? ` | projected: $${projected.toFixed(0)}/mo at current rate` : '') +
      ` | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms`
    );
  }

  // ── Lifecycle (LiveArbBot shape) ───────────────────────────────────────────
  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'Venus/RPC init failed' };

    this.running = true;
    this.log(`🤖 FAL Liquidator PAPER MONITOR started — Venus Core Pool, BSC (READ-ONLY, no executor, no txs)`);
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (2 weeks). ${DECISION_RULE}`);
    this.log(`📊 Scanning ${this.borrowerList.length} known borrowers, ${this.markets.length} markets, every ${SCAN_INTERVAL_MS / 1000}s`);

    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: `Paper monitor started — ${this.borrowerList.length} borrowers, ${this.markets.length} markets` };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ FAL Liquidator paper monitor stopped (no txs were ever sent — monitor only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02
      ? (this.stats.totalRepayableDebtUSD / elapsedDays) * 30
      : null;
    return {
      running: this.running,
      uptimeSeconds: Math.floor((Date.now() - this.stats.uptime) / 1000),
      scanCount: this.stats.scanCount,
      totalProfit: 0,          // paper monitor: no trades, no profit — by design
      tradeCount: 0,           // paper monitor: no trades — by design
      stats: this.stats,
      recentLogs: this.logs.slice(0, 30),
      paper: {
        mode: 'PAPER MONITOR ONLY — no executor, no transactions, no capital',
        runStartedAt: new Date(this.runStartedAt).toISOString(),
        paperRunEnds: PAPER_RUN_ENDS,
        decisionRule: DECISION_RULE,
        scanCount: this.stats.scanCount,
        borrowersTracked: this.borrowerList.length,
        checksTotal: this.stats.checksTotal,
        candidatesSeen: this.stats.candidatesSeen,
        uniqueBorrowersFlagged: this.uniqueFlagged.size,
        activeCandidates: this.flagged.size,
        totalRepayableDebtUSD: Number(this.stats.totalRepayableDebtUSD.toFixed(2)),
        totalEstBonusUSD: Number(this.stats.totalEstBonusUSD.toFixed(2)),
        projectedMonthlyRepayableUSD: projected != null ? Number(projected.toFixed(2)) : null,
        elapsedDays: Number(elapsedDays.toFixed(3)),
        rpc: this.rpcLabel,
        markets: this.markets.length,
        closeFactor: this.closeFactor,
        liquidationBonus: this.incentive,
        getLogsErrors: this.stats.getLogsErrors,
        borrowerParseErrors: this.stats.borrowerParseErrors,
      },
    };
  }
}

module.exports = FALLiquidatorPaperMonitor;

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[FALLiquidatorPaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new FALLiquidatorPaperMonitor();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[FALLiquidatorPaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[FALLiquidatorPaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
