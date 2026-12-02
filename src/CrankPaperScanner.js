'use strict';

/**
 * Crank — PAPER SCANNER (BSC caller-fee functions)
 * =================================================
 * MONITOR ONLY. NO CALLER. NO TRANSACTIONS. NO CAPITAL. NO WALLET KEY.
 *
 * Keeps a registry of BSC contracts with public functions that pay the
 * caller — Chainlink Automation upkeeps (keepers are paid in LINK from
 * the upkeep's balance) plus a small set of named harvest/distribute
 * functions — and measures the unclaimed caller-fee value sitting on
 * them. It never calls anything; it only reads.
 *
 * VERDICT: NOT NOVEL. MEV bots harvest caller fees at scale; this
 * measures only sub-MEV-scale leftovers. Do not claim novelty anywhere.
 * No new name — it stays "the Crank".
 *
 * The 7 Laws as operating rules (brainstorm 3, Concept 4):
 *   - Benford — MATERIAL (relatively). The selection rule: count a
 *     function as neglected only when its reward has grown anomalous
 *     through neglect — long unclaimed AND (its first digit deviates
 *     from the Benford-expected distribution across the registry OR
 *     the reward has grown >= 2x since first seen). That is the
 *     sub-MEV-scale niche being measured.
 *   - Kaprekar — MODEST. Settlement converges (caller rewards convert
 *     to KENO); registry prioritizes KENO/BNB-denominated rewards.
 *     Settlement only — recorded, not executed, in the paper test.
 *   - Golden Ratio — MODEST. Tier ladder by reward size (1x <= $1,
 *     1.5x <= $1.50, 2x <= $2, 3x <= $3, 5x <= $5). Recorded per
 *     function; it gates nothing in the paper test.
 *   - Nash — MODEST. Cascade + 30% floor apply at settlement. The
 *     equilibrium angle (stay where MEV bots are not) is restated,
 *     not a new edge. Said plainly.
 *   - Euler — NO MATERIAL CHANGE. Rewards are tiny and sporadic;
 *     nothing to compound. Said plainly.
 *   - Ramanujan — NO MATERIAL CHANGE IN PRACTICE. At ~$5/call the
 *     1,729 KENO milestone likely never fires. Said plainly.
 *   - Inversion — MODEST. Destination-first split (40% pool first)
 *     applies at settlement. It changes where the leftovers go, not
 *     whether the bot wins the race.
 *
 * DESTINATION (confirmed by Nickeo Nov 30, 2026): the KENO/BNB
 * liquidity pool (POL). The paper test settles nothing — noted here
 * for the build phase, when/if anything is built.
 *
 * How the registry is verified (the Alchemix lesson — brainstorm 2):
 * many "anyone can call" functions pay the treasury, not the caller.
 * Every entry is probed as an ARBITRARY caller and only counted as
 * paying-the-caller when the on-chain read proves it:
 *   - Chainlink upkeeps: the registry itself pays the keeper.
 *     getUpkeep() gives balance/paused; getMinBalanceForUpkeep()
 *     gives the registry's own max LINK payment for the call;
 *     the target's checkUpkeep() says whether the call is needed
 *     right now. Reward = min(balance, maxPayment) when needed.
 *     (Registry 2.1 has no registry-level checkUpkeep — the check
 *     is called on the target contract directly.)
 *   - Named harvest functions (PancakeSwap MasterChef v1,
 *     Biswap MasterChef): pendingCake/pendingBSW are called with a
 *     dummy caller address that holds no position. They return 0
 *     for an arbitrary caller — verifying they pay the POSITION
 *     owner, not the caller. Negative controls, never counted.
 *   - Named distribute/collect functions (THENA Voter, PancakeSwap
 *     v3 NPM): no caller reward exists by design; verified by code
 *     presence only (eth_getCode). Never counted.
 *   - Gelato Automate: executors ARE paid from task treasuries,
 *     but tasks are not enumerable via any on-chain view — no
 *     getTaskIds. Tracked for presence only, never counted as
 *     verified. (An indexer would be needed to measure it.)
 *
 * Data sources (read-only): public BSC RPC eth_call only — NO
 * QuickNode. Prices via CoinGecko free API (DeFiLlama fallback in
 * PaperTestCommon — CoinGecko 429s from Render).
 *
 * Paper run: Nov 30 -> Dec 13, 2026 (~13 days — starts a day late).
 * DECISION RULE: less than $50/month of winnable caller-fee value =
 * drop the Crank permanently.
 *
 * Follows the KaprekarFactorPaperScanner skeleton and registers in
 * bot-server.js as 'crank-paper'.
 */

const { ethers } = require('ethers');
const C = require('./PaperTestCommon');

const PAPER_RUN_ENDS = '2026-12-13';
const DECISION_RULE = 'Less than $50/month of winnable caller-fee value = drop the Crank permanently.';
const SCAN_INTERVAL_MS = Number(process.env.CRANK_PAPER_SCAN_MS || 300_000); // 5 min
const MAX_UPKEEPS_PER_CYCLE = Number(process.env.CRANK_PAPER_MAX_UPKEEPS || 25);
const MAX_UPKEEPS_TRACKED = Number(process.env.CRANK_PAPER_MAX_TRACKED || 400);
const UPKEEP_IDS_TTL_MS = 3_600_000; // re-enumerate active upkeeps hourly
const NEGLECT_MIN_AGE_HRS = 12; // reward must sit unclaimed this long to count as neglected
const NEGLECT_GROWTH = 2; // ...and/or have grown >= 2x since first seen
const GAS_OVERHEAD = 1.2; // keeper perform gas + 20% overhead margin
const GAS_UNITS_NAMED = 200_000; // flat gas estimate for a named-function call
const GAS_FALLBACK_USD = 0.05; // if live gas price is unavailable

// Dummy caller for own-only view probes — an address that holds no
// position anywhere, so a nonzero return would mean the function pays
// an arbitrary caller (it never should for the named controls).
const PAPER_CALLER = '0x000000000000000000000000000000000000dEaD';

const LINK_BSC = '0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD'; // LINK on BSC (verified Nov 30, 2026)
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const CL_REGISTRY = '0xDc21E279934fF6721CaDfDD112DAfb3261f09A2C'; // Chainlink Automation Registry 2.1.0 on BSC (typeAndVersion verified Nov 30, 2026)

const BSC_RPCS = [
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org',
  'https://rpc-bsc.48.club',
];

// Chainlink AutomationRegistry 2.1 (KeeperRegistry2_1 / KeeperRegistryLogicB2_1).
// getUpkeep returns UpkeepInfoLegacy:
// (target, performGas, checkData, balance, admin, maxValidBlocknumber,
//  lastPerformedBlockNumber, amountSpent, paused, offchainConfig)
// getMinBalanceForUpkeep(id) = getMaxPaymentForGas(triggerType(id),
// performGas) — the registry's own max LINK payment for one perform.
// There is NO registry-level checkUpkeep in 2.1 — the check is called
// on the target contract (AutomationCompatibleInterface.checkUpkeep).
const REGISTRY_ABI = [
  'function typeAndVersion() view returns (string)',
  'function getActiveUpkeepIDs(uint256 startIndex, uint256 maxCount) view returns (uint256[])',
  'function getUpkeep(uint256 id) view returns (tuple(address target, uint32 performGas, bytes checkData, uint96 balance, address admin, uint64 maxValidBlocknumber, uint32 lastPerformedBlockNumber, uint96 amountSpent, bool paused, bytes offchainConfig))',
  'function getMinBalanceForUpkeep(uint256 id) view returns (uint96 minBalance)',
];
const TARGET_CHECK_ABI = [
  'function checkUpkeep(bytes checkData) view returns (bool upkeepNeeded, bytes performData)',
];
const PENDING_ABI = [
  'function pendingCake(uint256 pid, address user) view returns (uint256)',
  'function pendingBSW(uint256 pid, address user) view returns (uint256)',
];
const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

// Static registry — named caller-fee candidates. paysCallerSemantics is
// what the protocol's documented behavior says; the scanner verifies it
// on-chain per entry and only ever counts entries it has VERIFIED.
const STATIC_ENTRIES = [
  {
    id: 'pancakeswap-masterchef-v1',
    label: 'PancakeSwap MasterChef v1 — harvest (own-only)',
    contract: '0x73feaa1eE314F8c655E354234017bE2193C9E24E',
    kind: 'masterchef',
    viewFn: 'pendingCake',
    viewArgs: [0, PAPER_CALLER],
    rewardToken: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', // CAKE
    rewardSymbol: 'CAKE',
    paysCallerSemantics: false,
    note: 'harvest() pays the staker (msg.sender position), not an arbitrary caller — negative control',
  },
  {
    id: 'biswap-masterchef',
    label: 'Biswap MasterChef — harvest (own-only)',
    contract: '0xDbc1A13490deeF9c3C12b44FE77b503c1B061739',
    kind: 'masterchef',
    viewFn: 'pendingBSW',
    viewArgs: [0, PAPER_CALLER],
    rewardToken: '0x965F527D9159dCe6288a2219DB51fc6Eef120dD1', // BSW
    rewardSymbol: 'BSW',
    paysCallerSemantics: false,
    note: 'harvest() pays the staker (msg.sender position), not an arbitrary caller — negative control',
  },
  {
    id: 'thena-voter',
    label: 'THENA Voter — distribute() (pays gauges, not caller)',
    contract: '0x3A1D0952809F4948d15EBCe8d345962A282C4fCb',
    kind: 'semantics-only',
    paysCallerSemantics: false,
    note: 'distribute() has no caller reward and no reward view — verified by code presence only',
  },
  {
    id: 'pancakeswap-v3-npm',
    label: 'PancakeSwap v3 NPM — collect (position owner only)',
    contract: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364',
    kind: 'semantics-only',
    paysCallerSemantics: false,
    note: 'collect() pays the position owner, not an arbitrary caller — verified by code presence only',
  },
  {
    id: 'gelato-automate',
    label: 'Gelato Automate — executor tasks (not enumerable on-chain)',
    contract: '0x2A6C106ae13B558BB9E2Ec64Bd2f1f7BEFF3A5E0',
    kind: 'presence-only',
    paysCallerSemantics: true,
    note: 'executors ARE paid from task treasuries, but tasks are not enumerable via any on-chain view — cannot be measured without an indexer; tracked for presence only, never counted as verified',
  },
];

// Golden Ratio tiers (brainstorm 3) — recorded per function, gate nothing.
function phiTier(rewardUSD) {
  if (rewardUSD <= 1) return '1x';
  if (rewardUSD <= 1.5) return '1.5x';
  if (rewardUSD <= 2) return '2x';
  if (rewardUSD <= 3) return '3x';
  return '5x';
}

// First significant digit (Benford works on the leading digit, including
// sub-dollar rewards — PaperTestCommon.benfordFirstDigit floors, so
// $0.55 would read as digit 0 and be dropped).
function firstSigDigit(n) {
  if (!n || !isFinite(n) || n <= 0) return 0;
  const m = Math.floor(Math.log10(n));
  return Math.floor(n / 10 ** m);
}

// Trigger type is encoded in the upkeep ID itself (KeeperRegistryBase2_1
// _getTriggerType): bytes 4..14 nonzero => old migrated ID => CONDITION;
// otherwise byte 15: 0 CONDITION, 1 LOG, 2 CRON, 3 READY.
function triggerTypeOf(idStr) {
  const hex = BigInt(idStr).toString(16).padStart(64, '0');
  for (let i = 8; i < 30; i += 2) {
    if (hex.slice(i, i + 2) !== '00') return 'CONDITION';
  }
  const t = parseInt(hex.slice(30, 32), 16);
  return ['CONDITION', 'LOG', 'CRON', 'READY'][t] || 'UNKNOWN';
}

class CrankPaperScanner {
  constructor() {
    this.running = false;
    this.provider = null;
    this.rpcIndex = 0;
    this.decimalsCache = new Map();
    // Upkeep state: idStr -> { target, performGas, checkData, balanceLINK,
    // paused, lastPerformedBlockNumber, amountSpent, triggerType,
    // maxPaymentLINK, needed, neededReason, rewardUSD, gasUSD, profitable,
    // tier, firstSeenAt, firstSeenRewardUSD, lastSeenAt, episodeActive,
    // episodeValueUSD, neglected, neglectReason, lastError }
    this.upkeeps = new Map();
    this.upkeepIds = []; // active upkeep IDs (refreshed hourly)
    this.upkeepIdsAt = 0;
    this.upkeepCursor = 0;
    // Static entry state: id -> { rewardUSD, viewOk, codePresent, paysCallerVerified, lastSeenAt, firstSeenAt, lastError }
    this.staticState = new Map();
    for (const e of STATIC_ENTRIES) {
      this.staticState.set(e.id, { rewardUSD: 0, viewOk: false, codePresent: false, paysCallerVerified: false, lastSeenAt: null, firstSeenAt: null, lastError: null });
    }
    this.runStartedAt = Date.now();
    // The monthly projection is only honest once the registry has been
    // fully probed — the first pass discovers a BACKLOG of already-needed
    // upkeeps (a stock, not a flow). Episodes that start before the first
    // full pass are counted in totalValueSeenUSD but excluded from the
    // projection; only post-full-probe episodes (new need arising over
    // time) feed projectedMonthlyValueUSD.
    this.fullProbeAt = null;
    this.postProbeEpisodes = 0;
    this.postProbeValueUSD = 0;
    this.linkPriceUSD = null;
    this.bnbPriceUSD = null;
    this.gasPriceWei = null;
    this.stats = {
      scanCount: 0,
      upkeepsTotal: 0,
      upkeepsProbed: 0,
      upkeepsNeeded: 0,
      functionsTracked: 0,
      functionsPayingCaller: 0,
      rewardsSeenUSD: 0,
      profitableCalls: 0,
      neglectedCalls: 0,
      profitableEpisodes: 0,
      totalValueSeenUSD: 0,
      staticVerifiedNotPaying: 0,
      staticUnverifiable: 0,
      rpcErrors: 0,
      checkErrors: 0,
      lastCycleAt: null,
      benford: { n: 0, chiSq: null, flaggedDigits: [] },
      sources: {},
    };
    this.logs = [];
    this._timer = null;
    this._cycling = false;
  }

  log(msg, level = 'info') {
    const entry = { time: new Date().toISOString(), msg, level };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.pop();
    const prefix = level === 'error' ? '🔴' : level === 'warn' ? '🟡' : '🟢';
    console.log(`[CrankPaper] ${prefix} ${msg}`);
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
        this.log(`✅ Connected to BSC (public RPC #${i}: ${BSC_RPCS[i]})`);
        return true;
      } catch (e) {
        this.log(`⚠️ BSC RPC #${i} failed: ${(e.message || '').slice(0, 80)}`, 'warn');
      }
    }
    this.log('❌ All BSC RPC endpoints failed', 'error');
    return false;
  }

  async init() {
    if (!(await this._connect())) return false;
    try {
      const reg = new ethers.Contract(CL_REGISTRY, REGISTRY_ABI, this.provider);
      const ver = await this._race(reg.typeAndVersion(), 10_000);
      if (ver !== 'KeeperRegistry 2.1.0') {
        this.log(`⚠️ Unexpected registry version: ${ver} (expected KeeperRegistry 2.1.0)`, 'warn');
      } else {
        this.log('✅ Chainlink Automation Registry 2.1.0 confirmed on BSC');
      }
    } catch (e) {
      this.log(`⚠️ Registry version check failed: ${(e.message || '').slice(0, 80)} — continuing, upkeeps will confirm it`, 'warn');
    }
    await this._refreshUpkeepIds();
    this.log(`✅ Init done. Active upkeeps: ${this.upkeepIds.length} (capped at ${MAX_UPKEEPS_TRACKED}) + ${STATIC_ENTRIES.length} named entries. Destination: KENO/BNB pool (POL). Verdict: NOT NOVEL.`);
    return true;
  }

  async _refreshUpkeepIds() {
    try {
      const reg = new ethers.Contract(CL_REGISTRY, REGISTRY_ABI, this.provider);
      const ids = [];
      let start = 0;
      for (let p = 0; p < 5 && ids.length < MAX_UPKEEPS_TRACKED; p++) {
        const batch = await this._race(reg.getActiveUpkeepIDs(start, 100), 15_000);
        for (const b of batch) ids.push(b.toString());
        if (batch.length < 100) break;
        start += 100;
      }
      this.upkeepIds = ids.slice(0, MAX_UPKEEPS_TRACKED);
      this.upkeepIdsAt = Date.now();
      this.stats.upkeepsTotal = this.upkeepIds.length;
    } catch (e) {
      this.stats.rpcErrors++;
      this.log(`⚠️ getActiveUpkeepIDs failed: ${(e.message || '').slice(0, 100)}`, 'warn');
    }
  }

  async _decimals(tokenAddr) {
    const key = tokenAddr.toLowerCase();
    if (this.decimalsCache.has(key)) return this.decimalsCache.get(key);
    try {
      const erc = new ethers.Contract(tokenAddr, ERC20_ABI, this.provider);
      const d = Number(await this._race(erc.decimals(), 10_000));
      this.decimalsCache.set(key, d);
      return d;
    } catch (_) { this.decimalsCache.set(key, 18); return 18; }
  }

  async _prices() {
    try {
      const prices = await C.coingeckoPrices('binance-smart-chain', [LINK_BSC, WBNB]);
      const link = prices.get(LINK_BSC.toLowerCase());
      const bnb = prices.get(WBNB.toLowerCase());
      if (link != null) this.linkPriceUSD = link;
      if (bnb != null) this.bnbPriceUSD = bnb;
    } catch (_) { /* keep last prices; Llama fallback is inside coingeckoPrices */ }
    // ethers 6.15 removed provider.getGasPrice() — use getFeeData().
    // (Was the latent bug: the old call always threw, so gasPriceWei
    // stayed null and every gas estimate was the $0.05 fallback.)
    try {
      const feeData = await this._race(this.provider.getFeeData(), 10_000);
      if (feeData && feeData.gasPrice != null) this.gasPriceWei = feeData.gasPrice;
    } catch (_) { /* keep last gas price; _gasUSD falls back to $0.05 */ }
  }

  _gasUSD(gasUnits) {
    if (this.gasPriceWei != null && this.bnbPriceUSD != null) {
      return (Number(gasUnits) * Number(this.gasPriceWei) * this.bnbPriceUSD) / 1e18;
    }
    return GAS_FALLBACK_USD;
  }

  // Probe one Chainlink upkeep. Returns nothing — updates this.upkeeps.
  async _probeUpkeep(idStr) {
    const now = Date.now();
    let st = this.upkeeps.get(idStr);
    if (!st) {
      st = {
        id: idStr, target: null, performGas: 0, checkData: '0x', balanceLINK: 0,
        paused: false, lastPerformedBlockNumber: 0, amountSpentLINK: 0,
        triggerType: triggerTypeOf(idStr), maxPaymentLINK: 0, needed: null,
        neededReason: null, rewardUSD: 0, gasUSD: 0, profitable: false,
        tier: '1x', firstSeenAt: now, firstSeenRewardUSD: 0, lastSeenAt: null,
        episodeActive: false, episodeValueUSD: 0, neglected: false,
        neglectReason: null, everProfitable: false, lastError: null,
      };
      this.upkeeps.set(idStr, st);
    }
    const reg = new ethers.Contract(CL_REGISTRY, REGISTRY_ABI, this.provider);
    try {
      const u = await this._race(reg.getUpkeep(idStr), 15_000);
      st.target = u.target;
      st.performGas = Number(u.performGas);
      st.checkData = u.checkData;
      st.balanceLINK = Number(u.balance) / 1e18;
      st.paused = u.paused;
      st.lastPerformedBlockNumber = Number(u.lastPerformedBlockNumber);
      st.amountSpentLINK = Number(u.amountSpent) / 1e18;
    } catch (e) {
      st.lastError = `getUpkeep: ${(e.message || '').slice(0, 80)}`;
      this.stats.rpcErrors++;
      return;
    }
    if (st.paused) {
      st.needed = false;
      st.neededReason = 'paused';
      st.rewardUSD = 0;
      st.lastSeenAt = now;
      return;
    }
    try {
      const minBal = await this._race(reg.getMinBalanceForUpkeep(idStr), 15_000);
      st.maxPaymentLINK = Number(minBal) / 1e18;
    } catch (e) {
      st.lastError = `getMinBalanceForUpkeep: ${(e.message || '').slice(0, 80)}`;
      this.stats.rpcErrors++;
      return;
    }
    // Only CONDITION upkeeps can be checked via the target's checkUpkeep.
    // LOG/CRON/READY need trigger data the registry does not expose here.
    if (st.triggerType === 'CONDITION') {
      try {
        const target = new ethers.Contract(st.target, TARGET_CHECK_ABI, this.provider);
        const [needed] = await this._race(target.checkUpkeep(st.checkData), 20_000);
        st.needed = needed === true;
        st.neededReason = needed === true ? 'checkUpkeep=true' : 'checkUpkeep=false';
      } catch (e) {
        st.needed = null;
        st.neededReason = 'check-reverted';
        this.stats.checkErrors++;
      }
    } else {
      st.needed = null;
      st.neededReason = `trigger:${st.triggerType}`;
    }
    // Reward = min(balance, registry max payment) — but only when the call
    // is actually needed right now. A funded-but-not-needed upkeep has no
    // winnable value this cycle.
    const rewardLINK = st.needed === true ? Math.min(st.balanceLINK, st.maxPaymentLINK) : 0;
    st.rewardUSD = this.linkPriceUSD != null ? rewardLINK * this.linkPriceUSD : 0;
    st.gasUSD = this._gasUSD(Math.ceil(st.performGas * GAS_OVERHEAD) || GAS_UNITS_NAMED);
    st.profitable = st.rewardUSD > st.gasUSD && st.rewardUSD > 0;
    st.tier = phiTier(st.rewardUSD);
    st.lastSeenAt = now;
    if (st.firstSeenRewardUSD === 0 && st.rewardUSD > 0) st.firstSeenRewardUSD = st.rewardUSD;
    if (st.profitable) {
      st.everProfitable = true;
      if (!st.episodeActive) {
        // New profitable episode — count the winnable value once.
        st.episodeActive = true;
        st.episodeValueUSD = st.rewardUSD;
        this.stats.profitableEpisodes++;
        this.stats.totalValueSeenUSD += st.rewardUSD;
        if (this.fullProbeAt != null) {
          this.postProbeEpisodes++;
          this.postProbeValueUSD += st.rewardUSD;
        }
        this.log(
          `💰 CRANK EPISODE | upkeep ${idStr.slice(0, 10)}… | target ${st.target} | ` +
          `reward $${st.rewardUSD.toFixed(2)} (LINK ${rewardLINK.toFixed(4)}) | gas ~$${st.gasUSD.toFixed(3)} | ` +
          `balance ${st.balanceLINK.toFixed(4)} LINK | maxPay ${st.maxPaymentLINK.toFixed(4)} LINK | tier ${st.tier}`
        );
      }
    } else {
      st.episodeActive = false;
    }
  }

  // Probe one named static entry. Verifies on-chain whether the function
  // pays an arbitrary caller — and records the answer either way.
  async _probeStatic(entry) {
    const now = Date.now();
    const st = this.staticState.get(entry.id);
    st.lastSeenAt = now;
    if (st.firstSeenAt == null) st.firstSeenAt = now;
    try {
      const code = await this._race(this.provider.getCode(entry.contract), 10_000);
      st.codePresent = code !== '0x' && code.length > 2;
    } catch (e) {
      st.lastError = `getCode: ${(e.message || '').slice(0, 80)}`;
      this.stats.rpcErrors++;
      return;
    }
    if (!st.codePresent) {
      st.lastError = 'no code at address';
      return;
    }
    if (entry.kind === 'masterchef') {
      // Call the per-user pending view as the dummy caller. It returns the
      // pending reward FOR THAT USER — 0 for an address with no position.
      // That is the verification: an arbitrary caller has nothing to claim.
      try {
        const c = new ethers.Contract(entry.contract, PENDING_ABI, this.provider);
        const pending = await this._race(c[entry.viewFn](entry.viewArgs[0], entry.viewArgs[1]), 15_000);
        st.viewOk = true;
        st.rewardUSD = 0; // dummy caller has no position — nothing payable to an arbitrary caller
        st.paysCallerVerified = false;
        st.lastError = null;
        if (pending > 0n) {
          // Should not happen for an address with no stake — flag, never count.
          this.log(`⚠️ ${entry.id}: pending view returned > 0 for the dummy caller (${pending}) — flagged, NOT counted as paying-caller`, 'warn');
        }
      } catch (e) {
        st.lastError = `${entry.viewFn}: ${(e.message || '').slice(0, 80)}`;
        this.stats.rpcErrors++;
      }
      return;
    }
    // semantics-only / presence-only: no reward view exists. The entry is
    // verified only as "code present + documented behavior". Never counted
    // as paying-caller (Gelato's mechanism pays executors, but its tasks
    // are not enumerable — unverifiable here, said plainly).
    st.viewOk = true;
    st.rewardUSD = 0;
    st.paysCallerVerified = false;
    st.lastError = null;
  }

  // Benford distribution over current nonzero rewards + neglect flags.
  _updateBenfordAndNeglect() {
    const counts = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const now = Date.now();
    for (const st of this.upkeeps.values()) {
      if (st.rewardUSD >= 0.01) {
        const d = firstSigDigit(st.rewardUSD);
        if (d >= 1 && d <= 9) counts[d]++;
      }
    }
    const b = C.benfordChiSq(counts);
    this.stats.benford = { n: b.n, chiSq: b.chiSq, flaggedDigits: b.flaggedDigits };
    // Neglect: profitable AND long unclaimed AND (Benford-flagged digit OR
    // reward grew >= 2x since first seen). This is the brainstorm-3
    // targeting rule — the sub-MEV-scale niche.
    for (const st of this.upkeeps.values()) {
      if (!st.profitable) { st.neglected = false; st.neglectReason = null; continue; }
      const ageHrs = (now - st.firstSeenAt) / 3_600_000;
      const digitFlagged = st.rewardUSD >= 0.01 && b.flaggedDigits.includes(firstSigDigit(st.rewardUSD));
      const grown = st.firstSeenRewardUSD > 0 && st.rewardUSD >= st.firstSeenRewardUSD * NEGLECT_GROWTH;
      if (ageHrs >= NEGLECT_MIN_AGE_HRS && (digitFlagged || grown)) {
        st.neglected = true;
        st.neglectReason = [
          `unclaimed ${ageHrs.toFixed(1)}h`,
          digitFlagged ? `Benford digit ${firstSigDigit(st.rewardUSD)} flagged` : null,
          grown ? `reward grew ${(st.rewardUSD / st.firstSeenRewardUSD).toFixed(1)}x since first seen` : null,
        ].filter(Boolean).join(' + ');
      } else {
        st.neglected = false;
        st.neglectReason = null;
      }
    }
  }

  _recomputeStats() {
    let tracked = 0;
    let payingCaller = 0;
    let rewardsSeen = 0;
    let profitable = 0;
    let neglected = 0;
    let needed = 0;
    for (const st of this.upkeeps.values()) {
      if (st.lastSeenAt == null) continue;
      tracked++;
      if (st.everProfitable) payingCaller++;
      if (st.needed === true) needed++;
      rewardsSeen += st.rewardUSD;
      if (st.profitable) profitable++;
      if (st.neglected) neglected++;
    }
    for (const [id, st] of this.staticState.entries()) {
      if (st.lastSeenAt == null) continue;
      tracked++;
      if (st.paysCallerVerified) payingCaller++;
    }
    this.stats.upkeepsProbed = this.upkeeps.size;
    this.stats.upkeepsNeeded = needed;
    this.stats.functionsTracked = tracked;
    this.stats.functionsPayingCaller = payingCaller;
    this.stats.rewardsSeenUSD = Number(rewardsSeen.toFixed(2));
    this.stats.profitableCalls = profitable;
    this.stats.neglectedCalls = neglected;
    this.stats.staticVerifiedNotPaying = [...this.staticState.values()].filter((s) => s.viewOk && !s.paysCallerVerified).length;
    this.stats.staticUnverifiable = [...this.staticState.values()].filter((s) => !s.viewOk).length;
  }

  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return;
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    try {
      await this._prices();
      if (Date.now() - this.upkeepIdsAt > UPKEEP_IDS_TTL_MS) await this._refreshUpkeepIds();

      // Round-robin slice of Chainlink upkeeps (bounded per cycle so the
      // public RPC is not hammered — 25 upkeeps x 3 calls each).
      const slice = [];
      const n = this.upkeepIds.length;
      for (let i = 0; i < Math.min(MAX_UPKEEPS_PER_CYCLE, n); i++) {
        slice.push(this.upkeepIds[(this.upkeepCursor + i) % n]);
      }
      this.upkeepCursor = (this.upkeepCursor + MAX_UPKEEPS_PER_CYCLE) % Math.max(n, 1);
      for (const id of slice) {
        await this._probeUpkeep(id);
      }

      // Named static entries every cycle (cheap — one view each).
      for (const entry of STATIC_ENTRIES) {
        await this._probeStatic(entry);
      }

      // First full pass over the registry complete — the backlog is now
      // known, so new episodes from here on are a flow, not a stock.
      if (this.fullProbeAt == null && this.upkeepIds.length > 0 && this.upkeeps.size >= this.upkeepIds.length) {
        this.fullProbeAt = Date.now();
        this.log(`✅ Registry fully probed: ${this.upkeeps.size} upkeeps + ${STATIC_ENTRIES.length} named entries. Monthly projection now counts only new episodes from here on.`);
      }

      this._updateBenfordAndNeglect();
      this._recomputeStats();
    } catch (e) {
      this.log(`⚠️ Cycle error (scanner keeps running): ${(e.message || '').slice(0, 120)}`, 'warn');
    } finally {
      this._cycling = false;
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this._logSummary(cycleStart);
  }

  // Monthly projection: post-full-probe episodes only (see the
  // fullProbeAt note in the constructor). Needs > ~30 min of post-probe
  // time before it means anything.
  _projectedMonthly() {
    if (this.fullProbeAt == null) return null;
    const postDays = (Date.now() - this.fullProbeAt) / 86_400_000;
    if (postDays <= 0.02) return null;
    return (this.postProbeValueUSD / postDays) * 30;
  }

  _logSummary(cycleStart) {
    const s = this.stats;
    const projected = this._projectedMonthly();
    const b = s.benford;
    this.log(
      `📊 PAPER scan #${s.scanCount} | upkeeps active: ${s.upkeepsTotal} (probed ${s.upkeepsProbed}, needed now ${s.upkeepsNeeded}) | ` +
      `functions tracked: ${s.functionsTracked} | verified paying-caller: ${s.functionsPayingCaller} | ` +
      `unclaimed rewards now: $${s.rewardsSeenUSD.toFixed(2)} | profitable calls: ${s.profitableCalls} | ` +
      `neglected (Benford): ${s.neglectedCalls} | episodes: ${s.profitableEpisodes} | ` +
      `value seen: $${s.totalValueSeenUSD.toFixed(2)}` +
      (projected != null ? ` | projected: $${projected.toFixed(2)}/mo (post-full-probe)` : (this.fullProbeAt == null ? ' | projected: n/a (registry not fully probed yet)' : ' | projected: n/a (need >30 min post-probe)')) +
      (b.n >= 20 ? ` | Benford n=${b.n} chiSq=${b.chiSq} flagged=[${b.flaggedDigits.join(',')}]` : ' | Benford n<20 (not yet meaningful)') +
      ` | LINK $${this.linkPriceUSD != null ? this.linkPriceUSD.toFixed(2) : '?'} | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms`
    );
  }

  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'BSC RPC init failed' };
    this.running = true;
    this.log('🤖 Crank PAPER SCANNER started — BSC caller-fee functions (READ-ONLY, no calls, no txs)');
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (~13 days — started a day late). ${DECISION_RULE}`);
    this.log('🎯 Destination (confirmed Nov 30, 2026): KENO/BNB liquidity pool (POL). Verdict: NOT NOVEL — measures sub-MEV leftovers only.');
    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: 'Crank paper scanner started' };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ Crank paper scanner stopped (no txs were ever sent — scanner only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = this._projectedMonthly();
    const cg = C.coingeckoHealth();
    // Top functions by current reward — compact, capped at 10.
    const top = [...this.upkeeps.values()]
      .filter((st) => st.lastSeenAt != null)
      .sort((a, b) => b.rewardUSD - a.rewardUSD)
      .slice(0, 10)
      .map((st) => ({
        id: `${st.id.slice(0, 10)}…`,
        target: st.target,
        rewardUSD: Number(st.rewardUSD.toFixed(2)),
        gasUSD: Number(st.gasUSD.toFixed(3)),
        profitable: st.profitable,
        neglected: st.neglected,
        neglectReason: st.neglectReason,
        needed: st.needed,
        triggerType: st.triggerType,
        tier: st.tier,
        ageHrs: Number(((Date.now() - st.firstSeenAt) / 3_600_000).toFixed(1)),
        balanceLINK: Number(st.balanceLINK.toFixed(4)),
        maxPaymentLINK: Number(st.maxPaymentLINK.toFixed(4)),
      }));
    return {
      running: this.running,
      uptimeSeconds: Math.floor((Date.now() - this.runStartedAt) / 1000),
      scanCount: this.stats.scanCount,
      totalProfit: 0,
      tradeCount: 0,
      stats: this.stats,
      recentLogs: this.logs.slice(0, 30),
      paper: {
        mode: 'PAPER SCANNER ONLY — no caller, no transactions, no capital',
        runStartedAt: new Date(this.runStartedAt).toISOString(),
        paperRunEnds: PAPER_RUN_ENDS,
        decisionRule: DECISION_RULE,
        destination: 'KENO/BNB liquidity pool (POL) — confirmed Nov 30, 2026',
        verdict: 'NOT NOVEL — MEV bots harvest caller fees at scale; measures sub-MEV leftovers only',
        scanCount: this.stats.scanCount,
        functionsTracked: this.stats.functionsTracked,
        functionsPayingCaller: this.stats.functionsPayingCaller,
        upkeepsTotal: this.stats.upkeepsTotal,
        upkeepsProbed: this.stats.upkeepsProbed,
        upkeepsNeeded: this.stats.upkeepsNeeded,
        rewardsSeenUSD: this.stats.rewardsSeenUSD,
        profitableCalls: this.stats.profitableCalls,
        neglectedCalls: this.stats.neglectedCalls,
        profitableEpisodes: this.stats.profitableEpisodes,
        totalValueSeenUSD: Number(this.stats.totalValueSeenUSD.toFixed(2)),
        registryFullyProbedAt: this.fullProbeAt != null ? new Date(this.fullProbeAt).toISOString() : null,
        postProbeEpisodes: this.postProbeEpisodes,
        postProbeValueUSD: Number(this.postProbeValueUSD.toFixed(2)),
        projectedMonthlyValueUSD: projected != null ? Number(projected.toFixed(2)) : null,
        projectedMonthlyBasis: 'post-full-probe episodes only — the first-pass backlog is a stock, not a flow (null until >30 min after the registry is fully probed)',
        elapsedDays: Number(elapsedDays.toFixed(3)),
        gasEstimateUSD: this.gasPriceWei != null && this.bnbPriceUSD != null
          ? Number(((Number(this.gasPriceWei) * GAS_UNITS_NAMED * this.bnbPriceUSD) / 1e18).toFixed(4))
          : GAS_FALLBACK_USD,
        linkPriceUSD: this.linkPriceUSD != null ? Number(this.linkPriceUSD.toFixed(2)) : null,
        benford: this.stats.benford,
        staticEntries: STATIC_ENTRIES.map((e) => ({
          id: e.id,
          kind: e.kind,
          paysCallerSemantics: e.paysCallerSemantics,
          verified: this.staticState.get(e.id),
        })),
        topFunctions: top,
        sources: this.stats.sources,
        coingecko: cg,
      },
    };
  }
}

module.exports = CrankPaperScanner;

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[CrankPaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new CrankPaperScanner();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[CrankPaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[CrankPaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
