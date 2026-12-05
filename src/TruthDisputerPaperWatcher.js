'use strict';

/**
 * Truth Disputer — PAPER WATCHER (Polymarket / UMA Optimistic Oracle)
 * ======================================================================
 * WATCHER ONLY. NO DISPUTES. NO BONDS. NO TRANSACTIONS. NO CAPITAL.
 *
 * Watches Polymarket markets as they move through the UMA Optimistic
 * Oracle (proposed -> disputed / resolved), reads each proposal's answer
 * ON-CHAIN from the UmaCtfAdapter + OOv2 (Polygon, eth_call only), and
 * judges correctness from public data — sports scores via ESPN, never a
 * guess. Counts proposals that were WRONG, went undisputed, and where the
 * bot would have been FIRST (Nash first-mover discount).
 *
 * The 7 Laws as operating rules (brainstorm 3):
 *   - Inversion: targets ranked by wrongness x participants affected, not
 *     bond size. The watcher records participants (volume) alongside bond.
 *   - Benford: first-pass judge — timing anomaly (proposed before the
 *     event ended), distribution anomaly (market-price first digits),
 *     proposer-history anomaly (per-proposer wrong rate). Scores logged.
 *   - Golden Ratio: confidence tiers are a BUILD-phase rule; the paper
 *     test judges at 0.95 confidence (ESPN final score) only.
 *   - Nash: only counts opportunities where the bot would have been FIRST
 *     — a market someone else disputed is not an opportunity.
 *   - Kaprekar / Euler / Ramanujan: settlement rules for the BUILD phase.
 *
 * Data sources (read-only): Polymarket Gamma API (no key) + Polygon
 * public RPC eth_call (UmaCtfAdapter getQuestion -> OOv2 getRequest) +
 * ESPN public scoreboards (no key). NO QuickNode.
 *
 * On-chain path verified from polymarket-pandas (UmaMixin):
 *   adapter.getQuestion(questionID) -> requestTimestamp + ancillaryData
 *   OOv2.getRequest(adapter, YES_OR_NO_QUERY, timestamp, ancillaryData)
 *     -> proposer, disputer, bond, proposedPrice, resolvedPrice, ...
 *   YES_OR_NO proposedPrice: 1e18 = Yes, 0 = No, 0.5e18 = 50/50.
 *
 * Paper run: Nov 29 -> Dec 13, 2026 (2 weeks).
 * DECISION RULE: fewer than 1 correct-dispute opportunity/month at >2/3
 * confidence = do NOT build the disputer. (The bond capital question is
 * separate — see brainstorm 2.)
 *
 * Follows the FALLiquidatorPaperMonitor skeleton and registers in
 * bot-server.js as 'truth-disputer-paper'.
 */

const { ethers } = require('ethers');
const C = require('./PaperTestCommon');

const PAPER_RUN_ENDS = '2026-12-13';
const DECISION_RULE = 'Fewer than 1 correct-dispute opportunity/month at >2/3 confidence = do NOT build the disputer.';
const SCAN_INTERVAL_MS = Number(process.env.DISPUTER_PAPER_SCAN_MS || 300_000); // 5 min
const MAX_ONCHAIN_READS_PER_CYCLE = Number(process.env.DISPUTER_PAPER_MAX_READS || 10);
const JUDGE_CONFIDENCE = 0.95; // ESPN final score — above the 2/3 break-even
const GAMMA_LOOKBACK_DAYS = 3;
// Dec 5, 2026 diagnosis (verified live from the VM): Gamma's markets
// endpoint ignores `tag`/`tags` params, returns at most 100 rows (limit caps
// at 100 — paginate with offset), and the list response carries NO `category`
// field (only the single-market fetch has one) and EMPTY `tags` arrays, so
// there is no server-side sports filter. The unfiltered fetch is ~73%
// neg-risk politics markets — unjudgeable by design — so the 100-market
// budget was spent on markets the ESPN judge can never judge (100 tracked, 71
// resolved undisputed, 0 judged). Fix: paginate (GAMMA_PAGES x 100) and keep
// only judgeable-candidate markets in the tracked set — non-neg-risk AND
// (a question matching the same beat-pattern the ESPN judge requires,
// "Will X beat/defeat/win against Y?", OR a parent event whose ticker starts
// with a sports-league code, which catches game markets in other question
// formats). Honest caveat from the same live probes: beat-pattern questions
// are ~absent from the recent closed flow (0 in ~1,400 sampled markets
// across offsets) and the sports-ticker hits were mostly award futures — so
// the tracked set may stay SMALL. That is the measurement, not a bug: the
// counters below report the composition plainly (marketsTracked vs
// skippedNegRisk vs skippedNonSports).
const GAMMA_PAGES = Number(process.env.DISPUTER_PAPER_GAMMA_PAGES || 5); // 5 x 100 markets per cycle
const BEAT_PATTERN = /will (.+?) (beat|defeat|win against|win vs|outscore) (.+?)(?:\?|$)/i;
const SPORTS_TICKER = /^(nfl|nba|mlb|nhl|cfb|ncaaf|ncaab|soccer|epl|laliga|serie-a|bundesliga|ligue-1|ucl|uel|tennis|golf|mma|ufc|f1|nascar|mls|wnba|ncaaw)-/i;

// UmaCtfAdapter versions on Polygon — the oracle is fingerprinted per market
// (Nov 29, 2026, verified live): conditionId must equal
// keccak256(oracle || questionID || 2). Current standard markets use v3.1;
// older ones use v2 or v1. Neg-risk markets' CTF oracle is the NegRiskAdapter
// (0xd91E80cF...) — they are unjudgeable by design, so no on-chain read is
// attempted for them at all (see _readProposal).
// ABI shapes verified live Nov 29, 2026: v2 = 10 fields, v3.1 = 12 fields
// (V1 layout — the 10-field decode ERRORS on v3.1), v1 = 12 fields.
const UMA_ADAPTERS = [
  { label: 'v3.1', addr: '0x157Ce2d672854c848c9b79C49a8Cc6cc89176a49', abi: 'v1' },
  { label: 'v2', addr: '0x6A9D222616C90FcA5754cd1333cFD9b7fb6a4F74', abi: 'v2' },
  { label: 'v1', addr: '0xCB1822859cEF82Cd2Eb4E6276C7916e692995130', abi: 'v1' },
];
const OO_V2 = '0xeE3Afe347D5C74317041E2618C49534dAf887c24'; // OptimisticOracleV2 — v3.1's optimisticOracle() points here (verified live Nov 29, 2026)
const OO_V2_CURRENT = '0x2c0367a9db231ddebd88a94b4f6461a6e47c58b1'; // current binary/neg-risk OO (fallback)
const POLYGON_RPCS = [
  'https://polygon-bor-rpc.publicnode.com',
  'https://polygon-rpc.com',
  'https://polygon.llamarpc.com',
];

// V2 adapter getQuestion — 10 fields (liveness/refund dropped).
const ADAPTER_V2_ABI = [
  'function getQuestion(bytes32 questionID) view returns (tuple(uint256 requestTimestamp, uint256 reward, uint256 proposalBond, uint256 emergencyResolutionTimestamp, bool resolved, bool paused, bool reset, address rewardToken, address creator, bytes ancillaryData))',
];
// Neg-risk adapter getQuestion — 12 fields (V1 layout).
const ADAPTER_V1_ABI = [
  'function getQuestion(bytes32 questionID) view returns (tuple(uint256 requestTimestamp, uint256 reward, uint256 proposalBond, uint256 liveness, uint256 emergencyResolutionTimestamp, bool resolved, bool paused, bool reset, bool refund, address rewardToken, address creator, bytes ancillaryData))',
];
const OO_ABI = [
  'function getRequest(address requester, bytes32 identifier, uint256 timestamp, bytes ancillaryData) view returns (tuple(address proposer, address disputer, address currency, bool settled, tuple(bool eventBased, bool refundOnDispute, bool callbackOnPriceProposed, bool callbackOnPriceDisputed, bool callbackOnPriceSettled, uint256 bond, uint256 customLiveness) requestSettings, int256 proposedPrice, int256 resolvedPrice, uint256 expirationTime, uint256 reward, uint256 finalFee))',
  'function getCurrentTime() view returns (uint256)',
];
const YES_OR_NO_IDENTIFIER = ethers.encodeBytes32String('YES_OR_NO_QUERY'); // bytes32("YES_OR_NO_QUERY") — the string right-padded, NOT keccak (ethers.id would hash it and every getRequest would return a zero struct)

// ESPN scoreboard leagues tried for sports judgments (no key, public API).
const ESPN_LEAGUES = [
  { sport: 'football', league: 'nfl' },
  { sport: 'basketball', league: 'nba' },
  { sport: 'baseball', league: 'mlb' },
  { sport: 'hockey', league: 'nhl' },
  { sport: 'soccer', league: 'eng.1' },
  { sport: 'soccer', league: 'esp.1' },
  { sport: 'soccer', league: 'ger.1' },
  { sport: 'soccer', league: 'ita.1' },
  { sport: 'soccer', league: 'fra.1' },
  { sport: 'soccer', league: 'uefa.champions' },
  { sport: 'football', league: 'college-football' },
  { sport: 'basketball', league: 'mens-college-basketball' },
];

class TruthDisputerPaperWatcher {
  constructor() {
    this.running = false;
    this.polygonProvider = null;
    this.markets = new Map(); // gamma id -> record
    this._skippedSeen = new Set(); // `nr:<id>` / `ns:<id>` — dedup for skip counters
    this.proposerStats = new Map(); // proposer address -> { proposed, judgedWrong, judgedRight }
    this.priceDigitCounts = new Array(10).fill(0);
    this.espnCache = new Map(); // `${sport}/${league}/${date}` -> { games, at }
    this.runStartedAt = Date.now();
    this.stats = {
      scanCount: 0,
      marketsSeen: 0,
      proposedSeen: 0,
      disputedByOthers: 0,
      resolvedUndisputed: 0,
      judgedTotal: 0,
      judgedWrong: 0,
      judgedRight: 0,
      unjudgeable: 0,
      opportunitiesFirstMover: 0,
      totalEstValueUSD: 0,
      prematureProposals: 0,
      onchainReads: 0,
      onchainFailures: 0,
      skippedNegRisk: 0, // neg-risk markets: unjudgeable by design, no read attempted
      skippedNonSports: 0, // fetched markets failing the judgeable (beat-pattern) filter — never tracked
      gammaErrors: 0,
      espnErrors: 0,
      rpcErrors: 0,
      lastCycleAt: null,
      lastOpportunityAt: null,
      oov2Reachable: { old: false, current: false },
      uptime: Date.now(),
    };
    this.logs = [];
    this._timer = null;
  }

  log(msg, level = 'info') {
    const entry = { time: new Date().toISOString(), msg, level };
    this.logs.unshift(entry);
    if (this.logs.length > 200) this.logs.pop();
    const prefix = level === 'error' ? '🔴' : level === 'warn' ? '🟡' : '🟢';
    console.log(`[TruthDisputerPaper] ${prefix} ${msg}`);
  }

  _race(promise, ms) { return C.race(promise, ms); }

  async init() {
    for (let i = 0; i < POLYGON_RPCS.length; i++) {
      try {
        const req = new ethers.FetchRequest(POLYGON_RPCS[i]);
        req.timeout = 15_000;
        const provider = new ethers.JsonRpcProvider(req);
        await this._race(provider.getBlockNumber(), 12_000);
        this.polygonProvider = provider;
        this.log(`✅ Connected to Polygon (public RPC #${i})`);
        break;
      } catch (e) {
        this.log(`⚠️ Polygon RPC #${i} failed: ${(e.message || '').slice(0, 80)}`, 'warn');
      }
    }
    if (!this.polygonProvider) {
      this.log('❌ All Polygon RPC endpoints failed', 'error');
      return false;
    }
    // OOv2 health check (eth_call only) — both known OO instances.
    for (const [label, addr] of [['old', OO_V2], ['current', OO_V2_CURRENT]]) {
      try {
        const oo = new ethers.Contract(addr, OO_ABI, this.polygonProvider);
        const t = await this._race(oo.getCurrentTime(), 12_000);
        this.stats.oov2Reachable[label] = true;
        this.log(`✅ OOv2 (${label} ${addr.slice(0, 10)}…) reachable — chain time ${Number(t)}`);
      } catch (e) {
        this.log(`⚠️ OOv2 (${label}) health check failed: ${(e.message || '').slice(0, 80)}`, 'warn');
      }
    }
    return true;
  }

  // ── On-chain: proposed answer for one market ───────────────────────────────
  // Neg-risk markets are skipped entirely: they are unjudgeable by design
  // (the watcher never judges them), so no read budget is spent on them.
  // Standard markets: fingerprint the UmaCtfAdapter version from Gamma's
  // conditionId (keccak256(oracle || questionID || 2) must match), then
  // getQuestion with that version's ABI, then OOv2 getRequest with the
  // adapter as requester. A zero struct at any step means "wrong adapter"
  // — the next candidate is tried before giving up.
  _fingerprintOracle(market) {
    if (!market.questionID || !market.conditionId) return null;
    try {
      for (const a of UMA_ADAPTERS) {
        const computed = ethers.solidityPackedKeccak256(
          ['address', 'bytes32', 'uint256'],
          [a.addr, market.questionID, 2]
        );
        if (computed.toLowerCase() === String(market.conditionId).toLowerCase()) return a;
      }
    } catch (_) {}
    return null;
  }

  async _readProposal(market) {
    if (!market.questionID) return null;
    if (market.negRisk) { this.stats.skippedNegRisk = (this.stats.skippedNegRisk || 0) + 1; return null; }
    const fingerprinted = this._fingerprintOracle(market);
    // Try the fingerprinted adapter first, then the others in order.
    const order = fingerprinted
      ? [fingerprinted, ...UMA_ADAPTERS.filter((a) => a.addr !== fingerprinted.addr)]
      : [...UMA_ADAPTERS];
    try {
      for (const adapterInfo of order) {
        const adapter = new ethers.Contract(
          adapterInfo.addr,
          adapterInfo.abi === 'v2' ? ADAPTER_V2_ABI : ADAPTER_V1_ABI,
          this.polygonProvider
        );
        let q;
        try {
          q = await this._race(adapter.getQuestion(market.questionID), 15_000);
        } catch (_) { continue; } // wrong ABI shape for this adapter — try next
        if (!q || Number(q.requestTimestamp) === 0) continue; // no question here
        // OO instance: the adapter's optimisticOracle() if readable, else try both.
        const ooOrder = [OO_V2, OO_V2_CURRENT];
        for (const ooAddr of ooOrder) {
          const oo = new ethers.Contract(ooAddr, OO_ABI, this.polygonProvider);
          const req = await this._race(
            oo.getRequest(adapterInfo.addr, YES_OR_NO_IDENTIFIER, q.requestTimestamp, q.ancillaryData),
            15_000
          );
          if (req.proposer === ethers.ZeroAddress && Number(req.expirationTime) === 0) continue;
          this.stats.onchainReads++;
          const proposedPrice = BigInt(req.proposedPrice);
          const bond = BigInt(req.requestSettings.bond);
          const expirationTime = Number(req.expirationTime);
          const customLiveness = Number(req.requestSettings.customLiveness);
          // Proposal time ≈ expiration - liveness. Before the event end = premature.
          const proposedAt = expirationTime > 0 && customLiveness > 0 ? expirationTime - customLiveness : null;
          return {
            proposer: req.proposer,
            disputer: req.disputer,
            bondUSD: Number(bond) / 1e6, // USDC.e, 6 decimals
            proposedPrice,
            resolvedPrice: BigInt(req.resolvedPrice),
            settled: req.settled,
            expirationTime,
            proposedAt,
            proposalBond: Number(q.proposalBond) / 1e6,
            adapter: adapterInfo.label,
          };
        }
      }
      return null;
    } catch (e) {
      this.stats.onchainFailures++;
      return null;
    }
  }

  // ── ESPN ───────────────────────────────────────────────────────────────────
  async _espnScoreboard(sport, league, dateStr) {
    const key = `${sport}/${league}/${dateStr}`;
    const hit = this.espnCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.games;
    const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/${league}/scoreboard?dates=${dateStr}`;
    const r = await C.fetchJson(url, { timeoutMs: 15_000 });
    if (!r.ok || !r.data || !Array.isArray(r.data.events)) {
      this.stats.espnErrors++;
      this.espnCache.set(key, { games: [], at: Date.now() });
      return [];
    }
    const games = [];
    for (const ev of r.data.events) {
      try {
        const comps = (ev.competitions?.[0]?.competitors) || [];
        if (comps.length < 2) continue;
        const [a, b] = comps;
        const completed = ev.status?.type?.completed === true;
        games.push({
          name: ev.name || '',
          completed,
          teams: [
            { name: a.team.displayName, short: a.team.shortDisplayName, abbr: a.team.abbreviation, score: Number(a.score), winner: !!a.winner },
            { name: b.team.displayName, short: b.team.shortDisplayName, abbr: b.team.abbreviation, score: Number(b.score), winner: !!b.winner },
          ],
        });
      } catch (_) {}
    }
    this.espnCache.set(key, { games, at: Date.now() });
    return games;
  }

  _norm(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  _teamInQuestion(team, questionNorm) {
    for (const cand of [team.name, team.short, team.abbr]) {
      const n = this._norm(cand);
      if (n.length >= 4 && questionNorm.includes(n)) return true;
      if (n.length >= 3 && questionNorm.split(' ').includes(n)) return true;
    }
    return false;
  }

  // Judge a binary Yes/No sports market from an ESPN final score.
  // Returns { verdict: 'wrong'|'right'|'unjudgeable', confidence, detail }.
  // NEVER guesses — anything that does not match cleanly is unjudgeable.
  async _judgeSports(market, proposedYes) {
    const q = market.question || '';
    const qn = this._norm(q);
    // Proposition patterns: "Will X beat/defeat/win against Y?"
    const m = qn.match(/will (.+?) (beat|defeat|win against|win vs|outscore) (.+?)(?:\?|$)/);
    if (!m) return { verdict: 'unjudgeable', confidence: 0, detail: 'no beat-pattern in question' };
    const teamAName = m[1].trim();
    const teamBName = m[3].trim();
    // Event date: the market end date (game day, ±1 day for timezones).
    const end = new Date(market.endDate || Date.now());
    const dates = [];
    for (const off of [0, -1, 1]) {
      const d = new Date(end.getTime() + off * 86_400_000);
      dates.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`);
    }
    for (const { sport, league } of ESPN_LEAGUES) {
      for (const dateStr of dates) {
        const games = await this._espnScoreboard(sport, league, dateStr);
        for (const g of games) {
          if (!g.completed) continue;
          const [t1, t2] = g.teams;
          const aInQ = this._teamInQuestion(t1, qn) || this._norm(teamAName).includes(this._norm(t1.short)) || this._norm(t1.name).includes(teamAName);
          const bInQ = this._teamInQuestion(t2, qn) || this._norm(teamBName).includes(this._norm(t2.short)) || this._norm(t2.name).includes(teamBName);
          const aInQ2 = this._teamInQuestion(t2, qn) || this._norm(teamAName).includes(this._norm(t2.short));
          const bInQ2 = this._teamInQuestion(t1, qn) || this._norm(teamBName).includes(this._norm(t1.short));
          // Match either orientation (question team A = game team 1 or 2).
          let aWon = null;
          if ((aInQ && bInQ) || (aInQ && bInQ2) || (aInQ2 && bInQ) || (aInQ2 && bInQ2)) {
            // Determine whether question-team-A won: find which game team
            // matches team A, then check its score.
            const aIsT1 = aInQ || aInQ2;
            const aTeam = aIsT1 ? t1 : t2;
            const bTeam = aIsT1 ? t2 : t1;
            if (aTeam.score === bTeam.score) return { verdict: 'unjudgeable', confidence: 0, detail: 'game was a draw' };
            aWon = aTeam.score > bTeam.score;
          } else {
            continue;
          }
          // Proposed Yes = team A won. Wrong if the proposal contradicts the score.
          const proposedCorrect = proposedYes === aWon;
          return {
            verdict: proposedCorrect ? 'right' : 'wrong',
            confidence: JUDGE_CONFIDENCE,
            detail: `${sport}/${league} ${g.name}: ${t1.name} ${t1.score}–${t2.score} ${t2.name} (final) — team A ${aWon ? 'won' : 'lost'}, proposed ${proposedYes ? 'Yes' : 'No'}`,
          };
        }
      }
    }
    return { verdict: 'unjudgeable', confidence: 0, detail: 'no matching completed ESPN game found' };
  }

  // ── One scan cycle ─────────────────────────────────────────────────────────
  async _cycle() {
    if (!this.running) return;
    if (this._cycling) return;
    this._cycling = true;
    this.stats.scanCount++;
    const cycleStart = Date.now();
    try {
      const since = new Date(Date.now() - GAMMA_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
      // Paginate: Gamma caps limit at 100, so pull GAMMA_PAGES x 100 rows.
      const allMarkets = [];
      for (let page = 0; page < GAMMA_PAGES; page++) {
        const url = `https://gamma-api.polymarket.com/markets?closed=true&end_date_min=${since}&limit=100&offset=${page * 100}`;
        const r = await C.fetchJson(url, { timeoutMs: 20_000 });
        if (!r.ok || !Array.isArray(r.data)) {
          this.stats.gammaErrors++;
          this.log(`⚠️ Gamma fetch failed (HTTP ${r.status}): ${(r.error || '').slice(0, 80)}`, 'warn');
          break;
        }
        allMarkets.push(...r.data);
        if (r.data.length < 100) break; // last page
      }
      let readsThisCycle = 0;
      for (const m of allMarkets) {
        // Judgeable filter: neg-risk markets are unjudgeable by design, and
        // the ESPN judge only handles beat-pattern game questions — anything
        // else can never be judged, so it never enters the tracked set.
        // Skip counters count UNIQUE markets (deduped via _skippedSeen).
        const mid = String(m.id);
        if (m.negRisk) {
          if (!this._skippedSeen.has(`nr:${mid}`)) { this._skippedSeen.add(`nr:${mid}`); this.stats.skippedNegRisk++; }
          continue;
        }
        const evTick = (m.events && m.events[0] && (m.events[0].ticker || m.events[0].slug)) || '';
        if (!BEAT_PATTERN.test(m.question || '') && !SPORTS_TICKER.test(evTick)) {
          if (!this._skippedSeen.has(`ns:${mid}`)) { this._skippedSeen.add(`ns:${mid}`); this.stats.skippedNonSports++; }
          continue;
        }
        const id = mid;
        let rec = this.markets.get(id);
        if (!rec) {
          rec = {
            id, question: m.question, outcomes: m.outcomes, endDate: m.endDate,
            umaBond: m.umaBond != null ? Number(m.umaBond) : null,
            negRisk: !!m.negRisk, questionID: m.questionID || null,
            conditionId: m.conditionId || null,
            statuses: [], firstSeen: Date.now(), proposed: null, judgment: null,
            finalized: false, volume: Number(m.volumeNum || 0),
          };
          this.markets.set(id, rec);
          this.stats.marketsSeen++;
        }
        let statuses = [];
        try { statuses = JSON.parse(m.umaResolutionStatuses || '[]'); } catch (_) {}
        const prevStatuses = rec.statuses;
        rec.statuses = statuses;
        const wasProposed = prevStatuses.includes('proposed');
        const isProposed = statuses.includes('proposed');
        if (isProposed && !wasProposed) {
          this.stats.proposedSeen++;
          // Benford: record first digit of the Yes price at proposal time.
          try {
            const prices = JSON.parse(m.outcomePrices || '[]');
            const yesPrice = Number(prices[0]);
            if (yesPrice > 0 && yesPrice < 1) {
              const d = C.benfordFirstDigit(yesPrice * 100);
              if (d > 0) this.priceDigitCounts[d]++;
            }
          } catch (_) {}
        }
        if (statuses.includes('disputed') && !prevStatuses.includes('disputed')) {
          this.stats.disputedByOthers++;
          if (rec.judgment) {
            // Someone else disputed it — the bot was not first. No count.
            this.log(`ℹ️ Market ${id} disputed by someone else — not a first-mover opportunity (judgment was ${rec.judgment.verdict})`);
          }
        }
        // Read the on-chain proposal (bounded per cycle) when the market is
        // in, or has passed through, the proposed state and we have no read.
        // Neg-risk markets never enter the read path (unjudgeable by design)
        // so they cannot consume the read budget.
        if ((isProposed || statuses.includes('resolved')) && !rec.proposed && !rec.negRisk && readsThisCycle < MAX_ONCHAIN_READS_PER_CYCLE) {
          readsThisCycle++;
          rec.proposed = await this._readProposal(rec);
          if (rec.proposed) {
            const p = rec.proposed;
            // Benford timing anomaly: proposed before the event ended.
            if (p.proposedAt && rec.endDate && p.proposedAt * 1000 < new Date(rec.endDate).getTime()) {
              this.stats.prematureProposals++;
              rec.premature = true;
            }
            // Proposer-history tracking.
            const ps = this.proposerStats.get(p.proposer) || { proposed: 0, judgedWrong: 0, judgedRight: 0 };
            ps.proposed++;
            this.proposerStats.set(p.proposer, ps);
          }
        }
        // Judge once we have the proposed answer and the market is binary.
        if (rec.proposed && !rec.judgment && !rec.negRisk) {
          const pp = rec.proposed.proposedPrice;
          if (pp === 10n ** 18n || pp === 0n) {
            const proposedYes = pp === 10n ** 18n;
            const j = await this._judgeSports(rec, proposedYes);
            if (j.verdict !== 'unjudgeable') {
              rec.judgment = j;
              this.stats.judgedTotal++;
              if (j.verdict === 'wrong') {
                this.stats.judgedWrong++;
                const ps = this.proposerStats.get(rec.proposed.proposer);
                if (ps) ps.judgedWrong++;
              } else {
                this.stats.judgedRight++;
                const ps = this.proposerStats.get(rec.proposed.proposer);
                if (ps) ps.judgedRight++;
              }
            } else {
              this.stats.unjudgeable++;
              rec.judgment = { verdict: 'unjudgeable', confidence: 0, detail: j.detail };
            }
          } else {
            this.stats.unjudgeable++;
            rec.judgment = { verdict: 'unjudgeable', confidence: 0, detail: 'proposed price was 50/50' };
          }
        } else if (rec.proposed && !rec.judgment && rec.negRisk) {
          this.stats.unjudgeable++;
          rec.judgment = { verdict: 'unjudgeable', confidence: 0, detail: 'neg-risk market — binary judge does not apply (v1)' };
        }
        // Finalize: resolved + never disputed + judged wrong = first-mover opportunity.
        if (statuses.includes('resolved') && !statuses.includes('disputed') && !rec.finalized) {
          rec.finalized = true;
          this.stats.resolvedUndisputed++;
          if (rec.judgment && rec.judgment.verdict === 'wrong' && rec.judgment.confidence > 2 / 3) {
            const bond = rec.proposed ? (rec.proposed.bondUSD || rec.umaBond || 500) : (rec.umaBond || 500);
            const value = bond / 2; // disputer earns half the proposer bond
            this.stats.opportunitiesFirstMover++;
            this.stats.totalEstValueUSD += value;
            this.stats.lastOpportunityAt = new Date().toISOString();
            this.log(
              `🎯 DISPUTE OPPORTUNITY (first-mover) | market ${id} | "${(rec.question || '').slice(0, 80)}" | ` +
              `proposed ${rec.proposed ? (rec.proposed.proposedPrice === 10n ** 18n ? 'Yes' : 'No') : '?'} — WRONG | ` +
              `bond $${bond} → disputer earns ~$${value.toFixed(0)} | ` +
              `judgment: ${rec.judgment.detail} | volume $${rec.volume.toFixed(0)}${rec.premature ? ' | ⚠️ premature proposal' : ''}`
            );
          }
        }
      }
    } catch (e) {
      this.log(`⚠️ Cycle error (watcher keeps running): ${(e.message || '').slice(0, 120)}`, 'warn');
    } finally {
      this._cycling = false;
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this._logSummary(cycleStart);
  }

  _logSummary(cycleStart) {
    const s = this.stats;
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02 ? (s.opportunitiesFirstMover / elapsedDays) * 30 : null;
    const ben = C.benfordChiSq(this.priceDigitCounts);
    this.log(
      `📊 PAPER scan #${s.scanCount} | markets tracked: ${this.markets.size} | proposed seen: ${s.proposedSeen} | ` +
      `disputed by others: ${s.disputedByOthers} | resolved undisputed: ${s.resolvedUndisputed} | ` +
      `judged: ${s.judgedTotal} (wrong ${s.judgedWrong}, right ${s.judgedRight}, unjudgeable ${s.unjudgeable}) | ` +
      `first-mover opportunities: ${s.opportunitiesFirstMover} (~$${s.totalEstValueUSD.toFixed(0)} est. value)` +
      (projected != null ? ` | projected: ${projected.toFixed(2)}/mo` : '') +
      ` | premature proposals: ${s.prematureProposals}` +
      `${ben.chiSq != null ? ` | Benford price χ² ${ben.chiSq}` : ''}` +
      ` | run since ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ends ${PAPER_RUN_ENDS} | cycle ${Date.now() - cycleStart}ms`
    );
  }

  async start() {
    if (this.running) return { ok: false, msg: 'Already running' };
    const ready = await this.init();
    if (!ready) return { ok: false, msg: 'Polygon init failed' };
    this.running = true;
    this.log('🤖 Truth Disputer PAPER WATCHER started — Polymarket/UMA (READ-ONLY, no disputes, no bonds, no txs)');
    this.log(`📏 Paper run: ${new Date(this.runStartedAt).toISOString().slice(0, 10)} → ${PAPER_RUN_ENDS} (2 weeks). ${DECISION_RULE}`);
    this._timer = setInterval(() => { this._cycle().catch(() => {}); }, SCAN_INTERVAL_MS);
    this._cycle().catch(() => {});
    return { ok: true, msg: 'Truth Disputer paper watcher started' };
  }

  stop() {
    this.running = false;
    if (this._timer) clearInterval(this._timer);
    this.log('⏹ Truth Disputer paper watcher stopped (no disputes were ever posted — watcher only)');
    return { ok: true };
  }

  getStatus() {
    const elapsedDays = (Date.now() - this.runStartedAt) / 86_400_000;
    const projected = elapsedDays > 0.02 ? (this.stats.opportunitiesFirstMover / elapsedDays) * 30 : null;
    const ben = C.benfordChiSq(this.priceDigitCounts);
    const proposerHistory = [...this.proposerStats.entries()]
      .map(([addr, s]) => ({ proposer: addr, proposed: s.proposed, judgedWrong: s.judgedWrong, judgedRight: s.judgedRight }))
      .sort((a, b) => b.proposed - a.proposed)
      .slice(0, 10);
    return {
      running: this.running,
      uptimeSeconds: Math.floor((Date.now() - this.stats.uptime) / 1000),
      scanCount: this.stats.scanCount,
      totalProfit: 0,
      tradeCount: 0,
      stats: this.stats,
      recentLogs: this.logs.slice(0, 30),
      paper: {
        mode: 'PAPER WATCHER ONLY — no disputes, no bonds, no transactions',
        runStartedAt: new Date(this.runStartedAt).toISOString(),
        paperRunEnds: PAPER_RUN_ENDS,
        decisionRule: DECISION_RULE,
        scanCount: this.stats.scanCount,
        marketsTracked: this.markets.size,
        proposedSeen: this.stats.proposedSeen,
        disputedByOthers: this.stats.disputedByOthers,
        resolvedUndisputed: this.stats.resolvedUndisputed,
        judgedTotal: this.stats.judgedTotal,
        judgedWrong: this.stats.judgedWrong,
        judgedRight: this.stats.judgedRight,
        unjudgeable: this.stats.unjudgeable,
        opportunitiesFirstMover: this.stats.opportunitiesFirstMover,
        totalEstValueUSD: Number(this.stats.totalEstValueUSD.toFixed(2)),
        projectedMonthlyOpportunities: projected != null ? Number(projected.toFixed(2)) : null,
        elapsedDays: Number(elapsedDays.toFixed(3)),
        benford: {
          prematureProposals: this.stats.prematureProposals,
          priceChiSq: ben.chiSq,
          flaggedDigits: ben.flaggedDigits,
          sampleSize: ben.n,
          proposerHistory,
        },
        oov2Reachable: this.stats.oov2Reachable,
        gammaErrors: this.stats.gammaErrors,
        espnErrors: this.stats.espnErrors,
        onchainReads: this.stats.onchainReads,
        onchainFailures: this.stats.onchainFailures,
        skippedNegRisk: this.stats.skippedNegRisk,
        skippedNonSports: this.stats.skippedNonSports,
      },
    };
  }
}

module.exports = TruthDisputerPaperWatcher;

if (require.main === module) {
  process.on('unhandledRejection', (err) => {
    console.error('[TruthDisputerPaper] Unhandled rejection (process stays alive):', err && err.message);
  });
  const bot = new TruthDisputerPaperWatcher();
  async function tryStart() {
    try {
      const result = await bot.start();
      if (!result.ok) {
        console.error('[TruthDisputerPaper] Start failed, retrying in 90s:', result.msg);
        setTimeout(tryStart, 90_000);
      }
    } catch (err) {
      console.error('[TruthDisputerPaper] Startup error, retrying in 90s:', err.message);
      setTimeout(tryStart, 90_000);
    }
  }
  tryStart();
  process.on('SIGTERM', () => { bot.stop(); process.exit(0); });
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}
