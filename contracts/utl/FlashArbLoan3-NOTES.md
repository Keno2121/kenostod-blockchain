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

## Compile
solc 0.8.39 (repo devDependency), optimizer 200 runs: clean, one pre-existing
deprecation warning (`transfer` in `withdrawBNB`, inherited from FAL2).
Bytecode 8,145 bytes.

## Deploy steps (Nickeo — his signature, when he chooses)
1. Open the contract in Remix (or BscScan deploy), compiler 0.8.24+,
   optimizer on, 200 runs.
2. Deploy from his own BSC wallet (MetaMask, BSC network) — that wallet
   becomes `owner`. Est. gas: ~1.7M gas deploy ≈ 0.002–0.005 BNB
   (roughly $1–3 at recent BSC gas prices; confirm in wallet before signing).
3. Verify on BscScan (optional but recommended), then read back
   `owner()`, `paused()`, `UTL_FEE_COLLECTOR()` before any trade.
4. First live test stays Tier-1 ($50) with minProfit set above gas cost.

## Still unverified
- No fork/mainnet execution test of FAL3 yet — quote path and flash callback
  are inherited from FAL2 logic plus the changes above.
- Router liquidity on BiSwap/ApeSwap/BabySwap for the USDC leg not measured;
  `quoteBest` skips zero quotes, so a dead route reads unprofitable, not wrong.
- Win rate vs professional searchers remains unproven until an executor runs.
  Paper winnable ≠ earnings.
