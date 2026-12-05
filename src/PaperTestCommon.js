'use strict';

/**
 * PaperTestCommon — shared helpers for the three Nov 29, 2026 paper-test
 * scanners (Kaprekar Salvage, Kaprekar Factor, Truth Disputer).
 *
 * READ-ONLY. No keys, no transactions, no wallet, no capital.
 * Data sources: marketplace HTTP APIs + public RPC eth_call reads only.
 * NO QuickNode (BSC_RPC_PRIMARY is deliberately NOT used here).
 *
 * Exports:
 *   - fetchJson(url, { timeoutMs, headers }) — HTTP GET with timeout.
 *   - benfordFirstDigit / benfordChiSq — Benford anomaly scoring.
 *   - CoinGecko pricer (singleton) — batched token USD prices, 10-min cache.
 *   - KNOWN_STABLES / KNOWN_MAJORS — denomination classification sets.
 *   - KENO_V3 / KENO_TARGET_USD — KENO is priced at the $1.00 TARGET
 *     (not a peg) wherever a USD value is needed, and always labelled so.
 *   - fetchListingsForContract(...) — normalized marketplace listings
 *     from Reservoir (no key) then OpenSea (needs OPENSEA_API_KEY).
 *   - race(promise, ms) — wall-clock timeout guard (same as FAL monitor).
 */

const KENO_V3 = '0x95A1F51256b5CCD8F642C821780cdCbc5D0A0009'; // KENO v3, BSC mainnet
const KENO_TARGET_USD = 1.0; // $1.00 TARGET price — not a peg. Labelled everywhere it is used.

// ── HTTP ─────────────────────────────────────────────────────────────────────
async function fetchJson(url, { timeoutMs = 15_000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* non-JSON body */ }
    return { ok: res.ok, status: res.status, data, raw: text.slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: (e && e.message) || 'fetch failed' };
  } finally {
    clearTimeout(timer);
  }
}

function race(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Benford (Law II) ─────────────────────────────────────────────────────────
// Expected first-digit probabilities: P(d) = log10(1 + 1/d).
const BENFORD_P = [0, 0.301, 0.176, 0.125, 0.097, 0.079, 0.067, 0.058, 0.051, 0.046];

function benfordFirstDigit(n) {
  if (!n || !isFinite(n) || n <= 0) return 0;
  const s = String(Math.floor(n));
  return Number(s[0]);
}

// Chi-square of observed first-digit counts (index 1..9) vs Benford.
// Returns { chiSq, n, flaggedDigits } — a digit is flagged when its
// observed share is more than 2x or less than 0.5x the expected share
// (only meaningful once n >= 20).
function benfordChiSq(counts) {
  const n = counts.slice(1).reduce((a, b) => a + b, 0);
  if (n < 20) return { chiSq: null, n, flaggedDigits: [] };
  let chiSq = 0;
  const flaggedDigits = [];
  for (let d = 1; d <= 9; d++) {
    const expected = n * BENFORD_P[d];
    const observed = counts[d] || 0;
    chiSq += ((observed - expected) ** 2) / expected;
    const ratio = expected > 0 ? observed / expected : 0;
    if (ratio > 2 || ratio < 0.5) flaggedDigits.push(d);
  }
  return { chiSq: Number(chiSq.toFixed(2)), n, flaggedDigits };
}

// ── CoinGecko prices (free, no key; batched; 10-min cache) ──────────────────
const COINGECKO_TTL_MS = 10 * 60_000;
const _priceCache = new Map(); // `${platform}:${addrLower}` -> { price, at }
let _cgLastError = null;
let _cgCalls = 0;
let _cgFailures = 0;
let _llamaFallbacks = 0; // prices filled by the DeFiLlama fallback (see below)

// DeFiLlama chain prefix per CoinGecko platform id.
const LLAMA_CHAIN = { ethereum: 'ethereum', base: 'base', 'arbitrum-one': 'arbitrum', 'binance-smart-chain': 'bsc' };

// Free, keyless fallback pricer (no API key): GET
// https://coins.llama.fi/prices/current/{chain}:{addr},{chain}:{addr},...
// Returns Map addrLower -> USD price. Used only when CoinGecko fails for a
// chunk — CoinGecko 429s every call from Render's shared egress IPs
// (verified Nov 30, 2026: 92/92 calls failed), so without this fallback no
// listing can be priced in USD even when listings flow.
async function llamaPrices(platform, addresses) {
  const chain = LLAMA_CHAIN[platform] || platform;
  const keys = addresses.map((a) => `${chain}:${String(a).toLowerCase()}`);
  const url = `https://coins.llama.fi/prices/current/${keys.join(',')}`;
  const r = await fetchJson(url, { timeoutMs: 15_000 });
  const out = new Map();
  if (!r.ok || !r.data || !r.data.coins) return out;
  for (const [k, v] of Object.entries(r.data.coins)) {
    const addr = String(k).split(':')[1];
    if (v && typeof v.price === 'number' && addr) out.set(addr.toLowerCase(), v.price);
  }
  return out;
}

async function coingeckoPrices(platform, addresses) {
  const addrs = [...new Set(addresses.map((a) => String(a).toLowerCase()))];
  const out = new Map();
  const missing = [];
  const now = Date.now();
  for (const a of addrs) {
    // KENO has no pool yet (seeds Dec 3) — value at the $1.00 TARGET, labelled.
    if (a === KENO_V3.toLowerCase()) { out.set(a, KENO_TARGET_USD); continue; }
    const hit = _priceCache.get(`${platform}:${a}`);
    if (hit && now - hit.at < COINGECKO_TTL_MS) out.set(a, hit.price);
    else missing.push(a);
  }
  if (missing.length === 0) return out;
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    _cgCalls++;
    const url = `https://api.coingecko.com/api/v3/simple/token_price/${platform}?contract_addresses=${chunk.join(',')}&vs_currencies=usd`;
    const r = await fetchJson(url, { timeoutMs: 15_000 });
    if (!r.ok || !r.data) {
      _cgFailures++;
      _cgLastError = `CoinGecko ${platform} HTTP ${r.status || 'fail'}: ${(r.error || r.raw || '').slice(0, 80)}`;
      const fell = await llamaPrices(platform, chunk);
      for (const [addr, price] of fell) {
        _llamaFallbacks++;
        _priceCache.set(`${platform}:${addr}`, { price, at: now });
        out.set(addr, price);
      }
      continue;
    }
    for (const [addr, v] of Object.entries(r.data)) {
      const price = v && typeof v.usd === 'number' ? v.usd : null;
      if (price != null) {
        _priceCache.set(`${platform}:${addr.toLowerCase()}`, { price, at: now });
        out.set(addr.toLowerCase(), price);
      }
    }
  }
  return out;
}

function coingeckoHealth() {
  return { calls: _cgCalls, failures: _cgFailures, llamaFallbacks: _llamaFallbacks, lastError: _cgLastError };
}

// ── Denomination classification (Factor: stables / BNB / ETH only) ──────────
// Known token addresses (lowercase) per chain. Anything not in these sets
// is checked by on-chain symbol() and classified by symbol as a fallback.
const KNOWN_STABLES = {
  ethereum: new Set([
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
    '0x4c9edd5852cd905f086c759e8383e09bff1e68b3', // USDe
    '0x853d955acef822db058eb8505911ed77f175b99', // FRAX
    '0x0000000000085d4780b73119b644ae5ecd22b376', // TUSD
  ]),
  base: new Set([
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC
    '0x50c5725949a6f0c72e6c4a641f24049a917', // USDbC
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI (bridged)
    '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca', // USDC.e
  ]),
  arbitrum: new Set([
    '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC
    '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
    '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
    '0xda10009cbd5d07dd0cecc66161fc93d7c9000da', // DAI
    '0x5d3a536e4d6dbd6114cc1ead35777bab948e3643', // USDe
  ]),
  bsc: new Set([
    '0x55d398326f99059ff775485246999027b3197955', // USDT
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC
    '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI
    '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
  ]),
};
const KNOWN_MAJORS = {
  ethereum: new Set(['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2']), // WETH
  base: new Set(['0x4200000000000000000000000000000000000006']), // WETH
  arbitrum: new Set(['0x82af49447d8a07e3bd95bd0d56f35241523fbab1']), // WETH
  bsc: new Set(['0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c']), // WBNB
};

// ── Marketplace listings (normalized) ────────────────────────────────────────
// A listing: { chain, contract, tokenId, priceUSD, paymentSymbol, source, url }
// Sources tried in order: Reservoir (no key) -> OpenSea (needs OPENSEA_API_KEY).
// Every source records its own status — a failed source is reported, never
// silently treated as "no listings".
const OPENSEA_CHAIN = { ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum', bsc: 'bsc' };

// Reservoir (Dec 5, 2026 diagnosis): every Reservoir host (api-bsc / api-base /
// api-arbitrum / api.reservoir.tools) returns an EMPTY reply (HTTP 000, curl 52)
// from cloud egress — the TCP connection itself is reset, with or without a
// browser User-Agent — so it is an egress/IP-level block, not an auth failure.
// A key alone will not restore it from Render's shared egress, but Reservoir's
// API does require an x-api-key now, so the key is sent when configured.
async function fetchReservoirAsks(host, contract, limit = 50, apiKey = null) {
  const url = `${host}/orders/asks/v5?contracts=${contract}&limit=${limit}&sortBy=createdAt&sortDirection=desc`;
  const headers = apiKey ? { 'x-api-key': apiKey } : {};
  const r = await fetchJson(url, { timeoutMs: 15_000, headers });
  if (!r.ok || !r.data || !Array.isArray(r.data.orders)) {
    return { ok: false, status: r.status, error: (r.error || r.raw || `HTTP ${r.status}`).slice(0, 100), listings: [] };
  }
  const listings = [];
  for (const o of r.data.orders) {
    try {
      const tokenId = o?.token?.tokenId;
      const usd = o?.price?.amount?.usd;
      if (tokenId == null || usd == null) continue;
      listings.push({
        contract: (o.token.contract || contract).toLowerCase(),
        tokenId: String(tokenId),
        priceUSD: Number(usd),
        paymentSymbol: o?.price?.currency?.symbol || null,
        source: 'reservoir',
        url: `https://reservoir.tools/`,
      });
    } catch (_) {}
  }
  return { ok: true, status: r.status, listings };
}

// Rarible sell orders by collection (added Dec 5, 2026). Verified from the VM:
// api.rarible.org is REACHABLE from cloud egress (HTTP 403 without a key —
// auth-gated, not connection-blocked, unlike Reservoir) and it indexes these
// exact position-NFT contracts. Free API key at https://api.rarible.org/dashboard
// (RARIBLE_API_KEY env). Response shape (Rarible Order): orders[].make is the
// NFT (assetType { assetClass ERC721, contract, tokenId }, value "1"), take is
// the payment (assetType { assetClass ERC20 + contract | ETH }, value in
// smallest units). Listings are emitted in the same { priceRaw, paymentToken }
// shape as OpenSea's, so the caller converts them the same way.
// Defensive: if orders come back but none parse, report ok:false — never fake
// a "no listings" zero out of a parse failure.
async function fetchRaribleOrders(chainPrefix, contract, apiKey, limit = 50) {
  if (!apiKey) return { ok: false, status: 0, error: 'no RARIBLE_API_KEY configured', listings: [] };
  const url = `https://api.rarible.org/v0.1/orders/sell/byCollection?collection=${chainPrefix}:${contract}&size=${limit}`;
  const r = await fetchJson(url, { timeoutMs: 15_000, headers: { 'X-API-KEY': apiKey } });
  if (!r.ok || !r.data || !Array.isArray(r.data.orders)) {
    return { ok: false, status: r.status, error: (r.error || (r.data && r.data.message) || `HTTP ${r.status}`).slice(0, 120), listings: [] };
  }
  const listings = [];
  let parseFailed = 0;
  for (const o of r.data.orders) {
    try {
      const make = o?.make || {};
      const take = o?.take || {};
      const tokenId = make?.assetType?.tokenId;
      const rawAmount = take?.value;
      if (tokenId == null || rawAmount == null) { parseFailed++; continue; }
      const takeClass = take?.assetType?.assetClass || '';
      const payToken = (takeClass === 'ETH' || !take?.assetType?.contract)
        ? '0x0000000000000000000000000000000000000000'
        : String(take.assetType.contract).toLowerCase();
      listings.push({
        contract: contract.toLowerCase(),
        tokenId: String(BigInt(tokenId)),
        priceRaw: String(BigInt(rawAmount)),
        paymentToken: payToken,
        paymentSymbol: null,
        source: 'rarible',
        url: o?.id ? `https://rarible.com/` : null,
      });
    } catch (_) { parseFailed++; }
  }
  if (r.data.orders.length > 0 && listings.length === 0) {
    return { ok: false, status: r.status, error: `parse failed: 0 of ${r.data.orders.length} orders parsed (${parseFailed} bad)`, listings: [] };
  }
  return { ok: true, status: r.status, listings };
}

// OpenSea collection slug for a contract, cached per chain+contract.
// Resolved via GET /api/v2/chain/{chain}/contract/{contract} (getContract),
// which returns { collection: <slug> } when OpenSea indexes the contract.
// Cached results include null (no collection) so an unindexed contract does
// not cost an API call on every scan cycle.
//
// Dec 5, 2026 diagnosis: getContract RETURNS a slug for the BSC PancakeSwap
// and Base Uniswap position NFTs, but OpenSea's own listings endpoint AND the
// website both 404 that slug ("not found or inactive") — the collections are
// inactive on OpenSea under the slug its API returns, while the Arbitrum slug
// works. No correct slug could be verified from outside OpenSea's keyed API,
// so none is guessed here. OPENSEA_COLLECTION_SLUGS (JSON, e.g.
// {"bsc":"<slug>","base":"<slug>"}) lets a verified slug be injected from the
// Render env without a code change.
const _openseaSlugCache = new Map(); // `${chain}:${contractLower}` -> slug | null

function openseaSlugOverride(chainKey) {
  try {
    const m = JSON.parse(process.env.OPENSEA_COLLECTION_SLUGS || '{}');
    const s = m && typeof m[chainKey] === 'string' ? m[chainKey].trim() : '';
    return s || null;
  } catch (_) { return null; }
}

async function fetchOpenSeaSlug(chain, contract, apiKey) {
  const key = `${chain}:${String(contract).toLowerCase()}`;
  if (_openseaSlugCache.has(key)) return _openseaSlugCache.get(key);
  const url = `https://api.opensea.io/api/v2/chain/${chain}/contract/${contract}`;
  const r = await fetchJson(url, { timeoutMs: 15_000, headers: { 'X-API-KEY': apiKey } });
  const slug = (r.ok && r.data && typeof r.data.collection === 'string' && r.data.collection) || null;
  _openseaSlugCache.set(key, slug);
  return slug;
}

async function fetchOpenSeaListings(chainKey, contract, apiKey, limit = 50) {
  if (!apiKey) return { ok: false, status: 0, error: 'no OPENSEA_API_KEY configured', listings: [] };
  const chain = OPENSEA_CHAIN[chainKey] || chainKey;
  // OpenSea removed the GET read on /api/v2/orders/{chain}/seaport/listings
  // (that path is now POST-only "create a listing" — GET returns 405).
  // The current read is GET /api/v2/listings/collection/{slug}/all, which
  // needs a collection slug, resolved from the contract via getContract
  // above. Response shape: { listings: [...], next } — each listing still
  // carries Seaport protocol_data.parameters, so the parser below is
  // unchanged.
  const slug = openseaSlugOverride(chainKey) || (await fetchOpenSeaSlug(chain, contract, apiKey));
  if (!slug) {
    return { ok: false, status: 0, error: 'no OpenSea collection for contract', listings: [] };
  }
  const url = `https://api.opensea.io/api/v2/listings/collection/${slug}/all?limit=${limit}`;
  const r = await fetchJson(url, { timeoutMs: 15_000, headers: { 'X-API-KEY': apiKey } });
  if (!r.ok || !r.data || !Array.isArray(r.data.listings)) {
    return { ok: false, status: r.status, error: (r.error || (r.data && r.data.errors && r.data.errors[0]) || `HTTP ${r.status}`).slice(0, 120), listings: [] };
  }
  const listings = [];
  for (const o of r.data.listings) {
    try {
      const params = o?.protocol_data?.parameters;
      if (!params) continue;
      const offer = (params.offer || [])[0];
      const consideration = (params.consideration || [])[0];
      if (!offer || !consideration) continue;
      const tokenId = offer.identifierOrCriteria;
      const rawAmount = BigInt(consideration.startAmount || '0');
      const payToken = (consideration.token || '0x0000000000000000000000000000000000000000').toLowerCase();
      // Payment token decimals are resolved by the caller via price lookup;
      // store the raw amount + token so the caller can convert.
      listings.push({
        contract: contract.toLowerCase(),
        tokenId: String(BigInt(tokenId)),
        priceRaw: rawAmount.toString(),
        paymentToken: payToken,
        paymentSymbol: null,
        source: 'opensea',
        url: o?.protocol_data?.parameters ? `https://opensea.io/assets/${chain}/${contract}/${tokenId}` : null,
      });
    } catch (_) {}
  }
  return { ok: true, status: r.status, listings };
}

// One call per contract: Reservoir first, OpenSea second (if a key exists),
// Rarible third (if a key exists). Returns
// { listings, sources: { reservoir: {...}, opensea: {...}, rarible: {...} } }.
async function fetchListingsForContract({ chainKey, contract, reservoirHost, reservoirKey = null, openseaKey, raribleChain = null, raribleKey = null, limit = 50 }) {
  const sources = {};
  let listings = [];
  const res = await fetchReservoirAsks(reservoirHost, contract, limit, reservoirKey);
  sources.reservoir = { ok: res.ok, status: res.status, error: res.error || null, count: res.listings.length };
  if (res.ok) listings = listings.concat(res.listings.map((l) => ({ ...l, chain: chainKey })));
  if (openseaKey) {
    const os = await fetchOpenSeaListings(chainKey, contract, openseaKey, limit);
    sources.opensea = { ok: os.ok, status: os.status, error: os.error || null, count: os.listings.length };
    if (os.ok) {
      // OpenSea listings carry priceRaw in the payment token — the caller
      // converts them with the payment token's price; mark them for that.
      listings = listings.concat(os.listings.map((l) => ({ ...l, chain: chainKey, needsPriceConversion: true })));
    }
  } else {
    sources.opensea = { ok: false, status: 0, error: 'no OPENSEA_API_KEY configured', count: 0 };
  }
  if (raribleChain && raribleKey) {
    const rb = await fetchRaribleOrders(raribleChain, contract, raribleKey, limit);
    sources.rarible = { ok: rb.ok, status: rb.status, error: rb.error || null, count: rb.listings.length };
    if (rb.ok) {
      listings = listings.concat(rb.listings.map((l) => ({ ...l, chain: chainKey, needsPriceConversion: true })));
    }
  } else {
    sources.rarible = { ok: false, status: 0, error: raribleChain ? 'no RARIBLE_API_KEY configured' : 'no Rarible chain configured', count: 0 };
  }
  return { listings, sources };
}

module.exports = {
  KENO_V3,
  KENO_TARGET_USD,
  fetchJson,
  race,
  BENFORD_P,
  benfordFirstDigit,
  benfordChiSq,
  coingeckoPrices,
  coingeckoHealth,
  KNOWN_STABLES,
  KNOWN_MAJORS,
  fetchReservoirAsks,
  fetchRaribleOrders,
  fetchOpenSeaListings,
  fetchListingsForContract,
};
