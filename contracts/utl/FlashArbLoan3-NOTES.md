# FlashArbLoan3 — notes (Dec 16, 2026)

Local only. **Not deployed.** No funds, no keys touched.

## What changed vs FlashArbLoan2 (`0x24428f4c0A1FCEd87e84241F103f4aa4FFaD51Be`)
- `UTL_FEE_COLLECTOR` corrected: `0xfE537c43…662f` (unverified) →
  `0xb9489B33Bd9bB835139369b1dD282fB44B2273d8` (live-verified FeeCollector;
  code presence re-checked read-only Dec 16, 2026).
- Owner = deployer (unchanged logic) — **Nickeo deploys from his own wallet**
  so owner is his (FAL2's owner `0x074c…` is not).
- Added WBNB/USDC: USDC `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d`
  (verified on BSC Dec 16: symbol USDC, 18 decimals, code present) and
  PancakeSwap v2 pair `0xd99c7F6C65857AC913a8f880A4cb84032AB2FC5b`
  (verified via factory `getPair`; token0=USDC, token1=WBNB; reserves at
  check ≈156,748 USDC / ≈374.6 WBNB). Note: the address
  `0x8AC76a51cc950d9822D58b2aFddca38d8f1E3B0e` sometimes quoted for BSC USDC
  has **no code** on BSC — do not use it.
- `executeFlashArb(..., minProfit)`: callback reverts unless profit ≥
  minProfit (borrowToken units) — gas-aware floor set off-chain per trade.
- `quoteBest(testAmountBNB, minGrossBNB)`: only reports `profitable` when
  gross ≥ minGrossBNB; scan now includes USDC (5 pairs × 4 routers).
- `_getSellToken` explicit for all supported borrow tokens; unsupported
  token reverts (FAL2 silently routed WETH/BTCB borrows to USDT).
- Unchanged: 10% UTL FeeCollector / 90% owner split, onlyOwner, paused,
  emergency withdraw, FAL2's verified router/pair addresses.
- Guardrail: arb/backrun only; never sandwich/frontrun the KENO/BNB pool
  (enforced off-chain by pair selection, as before).

## Pancake pair-lock fix (Dec 16, 2026)
Found by the local mock test (`~/workspace/proactivity/fal3-fork-test-2026-12-16.md`):
`quoteBest` ties `repayPair` to the traded pair and scanned all 4 routers,
including Pancake — but a PancakeSwap v2 pair holds its reentrancy lock
during `pancakeCall`, so a sell/buy leg routed through the Pancake router
on that same pair reverts `Pancake: LOCKED` mid-callback on mainnet. The
old `quoteBest` could (and in test 2b did) return exactly that locked
route, hiding the best usable route behind it.

Fix, leg-specific rather than a blanket Pancake ban:
- `_scanPair` skips any combo with a Pancake-router leg. In the scan the
  traded pair IS the borrow pair, so a Pancake leg there is exactly the
  locked leg. Sacrifice: `quoteBest` never surfaces Pancake as a sell/buy
  leg, even though a Pancake leg could execute profitably if WBNB were
  borrowed from a *different* pair — decoupling the borrow pair from the
  traded pair in `quoteBest` (with a reserve-depth check on the alternate
  borrow pair) is a possible follow-up, not done here.
- `executeFlashArb` checks the specific route up front: if either router
  is Pancake and the borrow pair's `token0/token1` are exactly the
  borrow/sell combo, it reverts `FAL3: route uses locked borrow pair`
  before borrowing (cheap, clear) instead of mid-callback. A Pancake leg
  against a different borrow pair remains allowed and tested.
- Everything else unchanged: arb/backrun-only guardrail, 10/90 split,
  `minProfit`, `minGrossBNB`, addresses, access control.

Local mock test extended (mock pair now models the reentrancy lock;
Pancake-router mock checks it): **24/24 checks pass** — the original 18
plus 6 new: `quoteBest` returns the best non-locked route when a Pancake
leg on the borrow pair would quote best, that route executes under the
lock, manual locked sell/buy legs revert up front, a Pancake leg on
another borrow pair still executes, and a reentrant callee swapping via
Pancake on the borrow pair inside the callback reverts `Pancake: LOCKED`
(proving the old route's mainnet failure mode).
Run: `cd ~/workspace/proactivity/fal3-fork-test && node test-fal3-local.js`

## Compile
solc 0.8.39 (repo devDependency), optimizer 200 runs: clean, one pre-existing
deprecation warning (`transfer` in `withdrawBNB`, inherited from FAL2).
Deployed bytecode 8,536 bytes (default EVM target; 8,558 Shanghai for the
local ganache test) — up from 8,100 before the lock fix.
Local mock gas (indicative only): deploy 1,926,489 (was 1,832,165);
first execute 479,235 (was 470,069 — includes mock-lock overhead, so the
real FAL3 delta on a non-Pancake route is smaller; a manual Pancake-leg
route adds one `token1()` call for the up-front check).

## Deploy steps (Nickeo — his signature, when he chooses)
1. Open the contract in Remix (or BscScan deploy), compiler 0.8.24+,
   optimizer on, 200 runs.
2. Deploy from his own BSC wallet (MetaMask, BSC network) — that wallet
   becomes `owner`. Est. gas: ~1.93M gas deploy ≈ 0.002–0.006 BNB
   (roughly $1–3 at recent BSC gas prices; confirm in wallet before signing).
3. Verify on BscScan (optional but recommended), then read back
   `owner()`, `paused()`, `UTL_FEE_COLLECTOR()` before any trade.
4. First live test stays Tier-1 ($50) with minProfit set above gas cost.

## Still unverified
- **No true BSC fork test yet.** The Dec 16 proactivity session's egress
  policy denied all POST requests, so BSC JSON-RPC fork state was
  unreachable there; the 24/24 result is a local EVM with mocks at FAL3's
  hardcoded addresses, not real router/pair/FeeCollector bytecode. A
  ready-to-run fork script is saved at
  `~/workspace/proactivity/fal3-fork-test/test-fal3-fork.js` (written,
  unrun) for a session with POST egress.
- **`receiveFee` semantics vs the real collector — decision needed.**
  FAL3 approves the FeeCollector and calls
  `receiveFee(token, utlFee, feeType)`, never transferring first. That
  matches every other UTL caller in the repo (UTLHook, UTLGuard,
  UTL1inchRouter, UTLLayerZeroOApp, UTLVenusWrapper, UTLdeBridgeRouter —
  all approve-then-call, all still pointing at the old collector
  `0xfE537c43…662f`). But code inspection Dec 16 found **no `receiveFee`
  implementation in any repo FeeCollector source**
  (`utl/contracts/UTLFeeCollector.sol`, `utl/contracts/v1.1/…`,
  `public/UTLFeeCollector.sol`): those expose `collectTokenFee(token,
  amount)`, which pulls only `feeRate` (10 bps = 0.1%) of `amount` via
  `transferFrom` and requires the token be in `supportedTokens`. The
  interface doc (`contracts/interfaces/IUTLFeeCollector.sol`) meanwhile
  says the amount is "(already transferred to this contract)" and still
  lists the old collector address. So either the deployed collector at
  `0xb948…` implements `receiveFee` pull-semantics from source not in
  this repo (FAL3 works as coded), or it is the v1.1 source, in which
  case `receiveFee` reverts into FAL3's try/catch and the owner silently
  keeps 100% (no fee booked, nothing stranded). **No code change made**
  pending evidence from the deployed bytecode / verified source or the
  fork test asserting the collector's balance actually increases by the
  fee. Do not deploy claiming "10% to stakers" until that check passes.
  Candidate fixes once evidence lands: point FAL3 at the collector's
  real entry point with correct amount semantics, add `receiveFee` to
  the collector, or transfer the fee directly — Nickeo's call.
- Router liquidity on BiSwap/ApeSwap/BabySwap for the USDC leg not measured;
  `quoteBest` skips zero quotes, so a dead route reads unprofitable, not wrong.
- Win rate vs professional searchers remains unproven until an executor runs.
  Paper winnable ≠ earnings.
