// Overlap (useoverlap.xyz) - Cloudflare Worker backend.
// Serves the static site from the ASSETS binding and implements the /api/* endpoints
// that server.py provides locally. The Helius key is read only from env.HELIUS_API_KEY.

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Overlap/1";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SKIP_SYMBOLS = new Set(["SOL", "WSOL", "USDC", "USDT", "JUP", "JTO", "PYTH", "BONK", "WIF", "RAY", "JITOSOL", "MSOL", "BSOL", "USD1", "USDS", "CBBTC", "WBTC", "ETH", "WETH"]);
const PUBLIC_RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const SIG_RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const HOLDER_RPCS = ["https://solana-mainnet.gateway.tatum.io", "https://api.mainnet-beta.solana.com"];

// Free plan allows 50 external subrequests per request. Stay below it.
const EXTERNAL_BUDGET = 48;
const MAX_PARALLEL = 6;

const MEM = new Map();

class Budget {
  constructor(max = EXTERNAL_BUDGET) {
    this.max = max;
    this.used = 0;
    this.active = 0;
    this.queue = [];
    this.byHost = {};
  }
  left() { return this.max - this.used; }
  async slot() {
    if (this.active < MAX_PARALLEL) { this.active++; return; }
    await new Promise((res) => this.queue.push(res));
    this.active++;
  }
  release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
  async fetch(url, opts = {}, timeoutMs = 7000) {
    if (this.used >= this.max) throw new Error("subrequest budget exhausted");
    this.used++;
    const host = new URL(url).host;
    this.byHost[host] = (this.byHost[host] || 0) + 1;
    await this.slot();
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        return await fetch(url, { ...opts, signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
    } finally {
      this.release();
    }
  }
}

async function httpJson(b, url, payload, timeoutMs = 7000) {
  const opts = {
    headers: { "User-Agent": UA, "Accept": "application/json", "Content-Type": "application/json" },
  };
  if (payload !== undefined) { opts.method = "POST"; opts.body = JSON.stringify(payload); }
  const r = await b.fetch(url, opts, timeoutMs);
  if (!r.ok) { try { await r.body?.cancel(); } catch (e) {} throw new Error("HTTP " + r.status); }
  return r.json();
}

async function cacheGet(key) {
  try {
    const c = await caches.default.match(new Request("https://overlap-cache.internal/" + encodeURIComponent(key)));
    if (c) return await c.json();
  } catch (e) {}
  return undefined;
}
function cachePut(key, v, ttl, ctx) {
  const put = caches.default.put(new Request("https://overlap-cache.internal/" + encodeURIComponent(key)), new Response(JSON.stringify(v), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + ttl } })).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(put);
  return put;
}

async function cached(key, ttl, fn, ctx) {
  const now = Date.now();
  const hit = MEM.get(key);
  if (hit && now - hit.t < ttl * 1000) return hit.v;
  const c = await cacheGet(key);
  if (c !== undefined) { MEM.set(key, { t: now, v: c }); return c; }
  const v = await fn();
  if (v && v.__nocache) { delete v.__nocache; return v; }
  MEM.set(key, { t: now, v });
  if (MEM.size > 500) MEM.clear();
  cachePut(key, v, ttl, ctx);
  return v;
}

const isCa = (s) => typeof s === "string" && B58.test(s);

function fmtUsd(n) {
  n = Number(n);
  if (!isFinite(n)) return null;
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}

function cleanKey(k) {
  k = String(k || "").trim();
  if (!k || k.length > 200 || /\s/.test(k)) return null;
  return k;
}

function pairToInfo(ca, pairs) {
  pairs = (pairs || []).filter((p) => p && p.chainId === "solana");
  const mine = pairs.filter((p) => (p.baseToken || {}).address === ca || (p.quoteToken || {}).address === ca);
  mine.sort((a, b) => Number((b.liquidity || {}).usd || 0) - Number((a.liquidity || {}).usd || 0));
  if (!mine.length) return { ca, symbol: ca.slice(0, 4), name: "Unknown token", logo: null, marketCap: null, marketCapLabel: null, pair: null, found: false, _pairs: [] };
  const p = mine[0];
  let base = p.baseToken || {};
  if (base.address !== ca && (p.quoteToken || {}).address === ca) base = p.quoteToken;
  const mc = p.marketCap || p.fdv;
  return {
    ca, symbol: base.symbol || ca.slice(0, 4), name: base.name || "",
    logo: (p.info || {}).imageUrl || null, marketCap: mc ?? null, marketCapLabel: fmtUsd(mc),
    priceUsd: p.priceUsd, pair: p.pairAddress || null, dex: p.dexId || null,
    createdAt: p.pairCreatedAt ? Math.floor(Number(p.pairCreatedAt) / 1000) : null,
    liquidity: (p.liquidity || {}).usd ?? null,
    found: true,
    _pairs: mine.map((x) => x.pairAddress).filter(Boolean),
  };
}

async function tokenInfos(b, cas) {
  const out = {};
  const missing = [];
  for (const ca of cas) {
    const hit = MEM.get("tok:" + ca);
    if (hit && Date.now() - hit.t < 120000) out[ca] = hit.v; else missing.push(ca);
  }
  for (let i = 0; i < missing.length; i += 30) {
    const batch = missing.slice(i, i + 30);
    let pairs = [];
    try {
      const d = await httpJson(b, "https://api.dexscreener.com/latest/dex/tokens/" + batch.join(","), undefined, 6000);
      pairs = d.pairs || [];
    } catch (e) { pairs = []; }
    for (const ca of batch) {
      const info = pairToInfo(ca, pairs);
      out[ca] = info;
      if (info.found) MEM.set("tok:" + ca, { t: Date.now(), v: info });
    }
  }
  return out;
}

function publicToken(info) {
  const o = {};
  for (const k of ["ca", "symbol", "name", "logo", "marketCap", "marketCapLabel", "priceUsd", "pair", "dex", "liquidity"]) o[k] = info[k] ?? null;
  o.found = !!info.found;
  return o;
}

async function runners(b, ctx) {
  return cached("runners", 90, async () => {
    const lists = await Promise.all(["https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"].map((u) => httpJson(b, u, undefined, 6000).catch(() => [])));
    const seen = new Set(), cas = [];
    for (const it of lists.flat()) {
      if (!it || it.chainId !== "solana") continue;
      if (isCa(it.tokenAddress) && !seen.has(it.tokenAddress)) { seen.add(it.tokenAddress); cas.push(it.tokenAddress); }
    }
    const pick = cas.slice(0, 9);
    const infos = await tokenInfos(b, pick);
    const out = pick.map((c) => infos[c]).filter((t) => t && t.found).map(publicToken);
    out.sort((a, b2) => Number(b2.liquidity || 0) - Number(a.liquidity || 0));
    return out.slice(0, 3);
  }, ctx);
}

function geckoBaseTokens(d, add) {
  for (const p of (d && d.data) || []) {
    const tid = ((((p || {}).relationships || {}).base_token || {}).data || {}).id || "";
    if (tid.startsWith("solana_")) add(tid.slice(7));
  }
}

async function dexPairsFor(b, list) {
  const batches = [];
  for (let i = 0; i < list.length; i += 30) batches.push(list.slice(i, i + 30));
  const res = await Promise.all(batches.map((bt) => httpJson(b, "https://api.dexscreener.com/latest/dex/tokens/" + bt.join(","), undefined, 8000).catch(() => ({}))));
  return res.flatMap((d) => d.pairs || []);
}

async function top24h(b, ctx) {
  return cached("top24h", 120, async () => {
    const cas = [], seen = new Set();
    const add = (ca) => { if (isCa(ca) && !seen.has(ca)) { seen.add(ca); cas.push(ca); } };
    const urls = [
      "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1",
      "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=6h&page=1",
      "https://api.geckoterminal.com/api/v2/networks/solana/pools?page=1&sort=h24_volume_usd_desc",
    ];
    const [g, dx] = await Promise.all([
      Promise.all(urls.map((u) => httpJson(b, u, undefined, 6000).catch(() => null))),
      Promise.all(["https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"].map((u) => httpJson(b, u, undefined, 6000).catch(() => []))),
    ]);
    for (const d of g) geckoBaseTokens(d, add);
    for (const it of dx.flat()) if (it && it.chainId === "solana") add(it.tokenAddress);
    const best = {};
    for (const p of await dexPairsFor(b, cas.slice(0, 90))) {
      if (p.chainId !== "solana") continue;
      const base = p.baseToken || {};
      const ca = base.address;
      if (!seen.has(ca)) continue;
      const liq = Number((p.liquidity || {}).usd || 0);
      const vol = Number((p.volume || {}).h24 || 0);
      const ch = (p.priceChange || {}).h24;
      if (ch === null || ch === undefined || liq < 10000 || vol < 20000) continue;
      const mcChk = Number(p.marketCap || p.fdv || 0);
      if (mcChk > 1e9 && liq < 500000) continue;
      if (SKIP_SYMBOLS.has(String(base.symbol || "").toUpperCase())) continue;
      if (best[ca] && best[ca]._liq >= liq) continue;
      const mc = p.marketCap || p.fdv;
      best[ca] = { address: ca, symbol: base.symbol, name: base.name, logo: (p.info || {}).imageUrl || null,
        priceChange24h: Number(ch), marketCap: mc, marketCapLabel: fmtUsd(mc), volume24h: vol, liquidity: liq, _liq: liq };
    }
    const out = Object.values(best).sort((a, b2) => b2.priceChange24h - a.priceChange24h).slice(0, 10);
    for (const t of out) delete t._liq;
    return out;
  }, ctx);
}

async function autoCandidates(b, count, ctx) {
  const out = [], seen = new Set();
  const okMc = (mc) => { const n = Number(mc || 0); return !isFinite(n) || n <= 1e9; };
  for (const t of await top24h(b, ctx)) {
    if (seen.has(t.address) || !okMc(t.marketCap)) continue;
    if (SKIP_SYMBOLS.has(String(t.symbol || "").toUpperCase())) continue;
    seen.add(t.address); out.push(t);
  }
  if (out.length < count && b.left() > 16) {
    const cas = [], cseen = new Set();
    const urls = [
      "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=2",
      "https://api.geckoterminal.com/api/v2/networks/solana/pools?page=2&sort=h24_volume_usd_desc",
    ];
    const gs = await Promise.all(urls.map((u) => httpJson(b, u, undefined, 6000).catch(() => null)));
    for (const d of gs) geckoBaseTokens(d, (ca) => { if (isCa(ca) && !cseen.has(ca)) { cseen.add(ca); cas.push(ca); } });
    const extra = {};
    for (const p of await dexPairsFor(b, cas.filter((c) => !seen.has(c)).slice(0, 60))) {
      if (p.chainId !== "solana") continue;
      const base = p.baseToken || {};
      const ca = base.address;
      if (!cseen.has(ca)) continue;
      const liq = Number((p.liquidity || {}).usd || 0);
      const vol = Number((p.volume || {}).h24 || 0);
      const mc = p.marketCap || p.fdv;
      if (liq < 10000 || vol < 20000 || !okMc(mc)) continue;
      if (SKIP_SYMBOLS.has(String(base.symbol || "").toUpperCase())) continue;
      if (extra[ca] && extra[ca].volume24h >= vol) continue;
      extra[ca] = { address: ca, symbol: base.symbol, name: base.name, logo: (p.info || {}).imageUrl || null,
        priceChange24h: (p.priceChange || {}).h24, marketCap: mc, marketCapLabel: fmtUsd(mc), volume24h: vol, liquidity: liq };
    }
    for (const t of Object.values(extra).sort((a, b2) => b2.volume24h - a.volume24h)) {
      if (out.length >= count) break;
      if (!seen.has(t.address)) { seen.add(t.address); out.push(t); }
    }
  }
  // Mix in the newest Solana launches (GeckoTerminal new pools) so repeat early wallets across fresh launches are found too.
  const wantNew = Math.max(2, Math.floor(count / 3));
  if (b.left() > 12) {
    try {
      const np = await httpJson(b, "https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1", undefined, 6000);
      const fresh = [];
      const fseen = new Set();
      for (const p of (np && np.data) || []) {
        const tid = ((((p || {}).relationships || {}).base_token || {}).data || {}).id || "";
        if (!tid.startsWith("solana_")) continue;
        const ca = tid.slice(7);
        if (!isCa(ca) || fseen.has(ca) || seen.has(ca)) continue;
        const a = p.attributes || {};
        const reserve = Number(a.reserve_in_usd || 0);
        if (reserve < 3000) continue;
        const name = String(a.name || "");
        const sym = name.split("/")[0].trim();
        if (SKIP_SYMBOLS.has(sym.toUpperCase())) continue;
        fseen.add(ca);
        fresh.push({ address: ca, symbol: sym, name: sym, logo: null, priceChange24h: (a.price_change_percentage || {}).h24 ?? null,
          marketCap: a.market_cap_usd || a.fdv_usd || null, marketCapLabel: fmtUsd(a.market_cap_usd || a.fdv_usd), volume24h: Number((a.volume_usd || {}).h24 || 0), liquidity: reserve, isNew: true });
      }
      const picks = fresh.slice(0, wantNew);
      if (picks.length) {
        const keep = out.slice(0, Math.max(2, count - picks.length));
        const merged = keep.slice();
        for (const f of picks) if (!merged.some((t) => t.address === f.address)) merged.push(f);
        for (const t of out) { if (merged.length >= count) break; if (!merged.some((x) => x.address === t.address)) merged.push(t); }
        return merged.slice(0, count);
      }
    } catch (e) {}
  }
  return out.slice(0, count);
}

async function geckoTrades(b, info, big) {
  const pool = info.pair;
  if (!pool) return { rows: [], ok: false };
  const urls = ["https://api.geckoterminal.com/api/v2/networks/solana/pools/" + pool + "/trades"];
  if (big) urls.push("https://api.geckoterminal.com/api/v2/networks/solana/pools/" + pool + "/trades?trade_volume_in_usd_greater_than=250");
  const pages = await Promise.all(urls.map((u) => httpJson(b, u, undefined, 6000).catch(() => null)));
  const rows = [], seen = new Set();
  let errors = 0;
  for (const d of pages) {
    if (!d) { errors++; continue; }
    for (const t of d.data || []) {
      const a = t.attributes || {};
      const w = a.tx_from_address;
      if (!w) continue;
      const k = a.tx_hash + "|" + w;
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push({ wallet: w, kind: a.kind, ts: a.block_timestamp, usd: a.volume_in_usd });
    }
  }
  return { rows, ok: errors < urls.length };
}

async function rpc(b, method, params, heliusKey, timeoutMs = 6000, publicUrls = PUBLIC_RPCS) {
  const urls = heliusKey ? ["https://mainnet.helius-rpc.com/?api-key=" + heliusKey] : publicUrls;
  let last = null;
  for (const url of urls) {
    try {
      const out = await httpJson(b, url, { jsonrpc: "2.0", id: 1, method, params }, timeoutMs);
      if (out && "result" in out) return out.result;
      last = (out && out.error && out.error.message) || "rpc error";
    } catch (e) { last = e.message; }
  }
  throw new Error(String(last));
}

async function rugcheckHolders(b, info) {
  const d = await httpJson(b, "https://api.rugcheck.xyz/v1/tokens/" + info.ca + "/report", undefined, 7000);
  if (!d || !Array.isArray(d.topHolders)) throw new Error("rugcheck unavailable");
  const known = d.knownAccounts || {};
  const pools = new Set([info.pair, ...(info._pairs || [])].filter(Boolean));
  for (const m of d.markets || []) if (m && m.pubkey) pools.add(m.pubkey);
  const owners = [];
  for (const h of d.topHolders) {
    const o = h && h.owner;
    if (!o || pools.has(o) || o === info.ca) continue;
    const k = known[o] || known[h.address];
    if (k && /AMM|LOCKER|POOL/i.test(String(k.type || "") + " " + String(k.name || ""))) continue;
    if (!owners.includes(o)) owners.push(o);
  }
  return owners.slice(0, 20);
}

async function topHolders(b, info, heliusKey) {
  if (!heliusKey) {
    try { return { owners: await rugcheckHolders(b, info), src: "rugcheck" }; }
    catch (e) { if (b.left() < 2) throw e; }
  }
  const res = await rpc(b, "getTokenLargestAccounts", [info.ca], heliusKey, 5000, HOLDER_RPCS);
  const accts = ((res && res.value) || []).slice(0, 20).map((x) => x.address).filter(Boolean);
  if (!accts.length) return { owners: [], src: "rpc" };
  const multi = await rpc(b, "getMultipleAccounts", [accts, { encoding: "jsonParsed" }], heliusKey, 6000, HOLDER_RPCS);
  const owners = [];
  const pools = new Set([info.pair, ...(info._pairs || [])].filter(Boolean));
  for (const acc of (multi && multi.value) || []) {
    const o = acc && acc.data && acc.data.parsed && acc.data.parsed.info && acc.data.parsed.info.owner;
    if (o && !pools.has(o) && !owners.includes(o)) owners.push(o);
  }
  return { owners, src: heliusKey ? "helius" : "rpc" };
}

function receiversFromRpcTx(tx, mint) {
  const out = [];
  const meta = tx && tx.meta;
  if (!meta || meta.err) return out;
  const pre = {}, post = {};
  for (const x of meta.preTokenBalances || []) if (x.mint === mint && x.owner) pre[x.owner] = (pre[x.owner] || 0) + Number((x.uiTokenAmount || {}).uiAmount || 0);
  for (const x of meta.postTokenBalances || []) if (x.mint === mint && x.owner) post[x.owner] = (post[x.owner] || 0) + Number((x.uiTokenAmount || {}).uiAmount || 0);
  for (const o of Object.keys(post)) {
    const delta = post[o] - (pre[o] || 0);
    if (delta > 0) out.push({ owner: o, amount: delta });
  }
  return out;
}

function receiversFromEnhancedTx(tx, mint) {
  const got = {};
  if (!tx || tx.transactionError) return [];
  for (const tt of tx.tokenTransfers || []) {
    if (tt.mint !== mint || !tt.toUserAccount) continue;
    got[tt.toUserAccount] = (got[tt.toUserAccount] || 0) + Number(tt.tokenAmount || 0);
  }
  return Object.keys(got).filter((o) => got[o] > 0).map((o) => ({ owner: o, amount: got[o] }));
}

// txs oldest-first: [{ t, recv: [{owner, amount}] }]
// Early = wallets that received the token in the first 50 buys, and within 10 minutes of the first buy.
function pickEarly(txs, info) {
  const exclude = new Set([info.ca, info.pair, ...(info._pairs || [])]);
  const buys = [];
  for (const tx of txs) {
    let recv = (tx.recv || []).filter((r) => r.owner && !exclude.has(r.owner));
    // Launch allocation: the create tx moves (almost) the whole supply into the curve / pool vault.
    const total = recv.reduce((s, r) => s + r.amount, 0);
    recv = recv.filter((r) => !(r.amount >= 0.5e9 || (recv.length > 1 && r.amount >= 0.9 * total && r.amount > 1e8)));
    if (recv.length) buys.push({ t: tx.t, recv });
  }
  if (!buys.length) return { wallets: [], firstBuy: null };
  const t0 = buys[0].t;
  const early = new Set();
  let n = 0;
  for (const buy of buys) {
    if (n >= 50) break;
    if (t0 && buy.t && buy.t - t0 > 600) break;
    n++;
    for (const r of buy.recv) early.add(r.owner);
  }
  return { wallets: [...early], firstBuy: t0 || null };
}

async function earlyBuyers(b, info, heliusKey, ctx) {
  if (!heliusKey) return { wallets: [], status: "off" };
  const cacheKey = "early:" + info.ca;
  const hit = MEM.get(cacheKey);
  if (hit && Date.now() - hit.t < 6 * 3600 * 1000) return hit.v;
  const c = await cacheGet(cacheKey);
  if (c !== undefined) { MEM.set(cacheKey, { t: Date.now(), v: c }); return c; }

  let txs = null, method = null;
  // Preferred: Helius getTransactionsForAddress, oldest first, full transactions, queried on the token mint.
  // The mint's history starts at token creation, so this includes pump.fun bonding-curve buys that
  // happen before any DEX pool exists.
  try {
    const out = await httpJson(b, "https://mainnet.helius-rpc.com/?api-key=" + heliusKey, {
      jsonrpc: "2.0", id: 1, method: "getTransactionsForAddress",
      params: [info.ca, { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "jsonParsed", maxSupportedTransactionVersion: 1, filters: { status: "succeeded" } }],
    }, 9000);
    if (out && out.error) throw new Error(out.error.message || "error");
    const data = out && out.result && out.result.data;
    if (Array.isArray(data)) {
      method = "gtfa";
      txs = data.map((tx) => ({ t: tx.blockTime || null, recv: receiversFromRpcTx(tx, info.ca) }));
    }
  } catch (e) { txs = null; }

  // Fallback for keys where that method is unavailable: only trust it when the mint's ENTIRE
  // history fits in one page of 1000 signatures. Otherwise the launch is unknown and nothing is labelled early.
  if (!txs && b.left() >= 3) {
    try {
      const sigs = (await rpc(b, "getSignaturesForAddress", [info.ca, { limit: 1000 }], heliusKey, 8000)) || [];
      if (sigs.length && sigs.length < 1000) {
        const oldest = sigs.filter((s) => !s.err).reverse().slice(0, 100).map((s) => s.signature);
        const parsed = await httpJson(b, "https://api.helius.xyz/v0/transactions/?api-key=" + heliusKey, { transactions: oldest }, 9000);
        if (Array.isArray(parsed)) {
          const order = new Map(oldest.map((s, i) => [s, i]));
          parsed.sort((a, c2) => (order.get(a.signature) ?? 0) - (order.get(c2.signature) ?? 0));
          method = "full-history";
          txs = parsed.map((tx) => ({ t: tx.timestamp || null, recv: receiversFromEnhancedTx(tx, info.ca) }));
        }
      } else {
        method = "history-too-long";
      }
    } catch (e) { method = "unavailable"; }
  }
  let v;
  if (!txs) v = { wallets: [], status: method || "unavailable" };
  else {
    const p = pickEarly(txs, info);
    v = { wallets: p.wallets, status: p.wallets.length ? "ok" : "none", method, firstBuy: p.firstBuy };
  }
  if (txs || method === "history-too-long") {
    MEM.set(cacheKey, { t: Date.now(), v });
    cachePut(cacheKey, v, 21600, ctx);
  }
  return v;
}


// Public (no key) earliest buyers.
// 1) Read the mint's signature list (newest first). If the whole list fits and its oldest entry is at
//    the token's creation, fetch the oldest transactions and read who received the token first.
// 2) Otherwise, if GeckoTerminal's trade list for the pool reaches back to pool creation
//    (fewer than 300 trades, earliest trade close to pool creation), use its earliest buys.
const EARLY_TX_FETCH = 14;

async function publicEarlyBuyers(b, info, tradeRows, ctx, maxTx) {
  const cacheKey = "pearly:" + info.ca;
  const hit = MEM.get(cacheKey);
  if (hit && Date.now() - hit.t < 6 * 3600 * 1000) return hit.v;
  const c = await cacheGet(cacheKey);
  if (c !== undefined) { MEM.set(cacheKey, { t: Date.now(), v: c }); return c; }

  let v = null;
  if (b.left() >= 3) {
    try {
      // Walk back through the mint's signature list (newest first) until its beginning, up to 3 pages.
      let sigs = [];
      let before = null;
      let complete = false;
      for (let page = 0; page < 3; page++) {
        if (b.left() < 2) break;
        const opts = { limit: 1000 };
        if (before) opts.before = before;
        const part = (await rpc(b, "getSignaturesForAddress", [info.ca, opts], null, 8000, SIG_RPCS)) || [];
        sigs = sigs.concat(part);
        if (part.length < 1000) { complete = true; break; }
        before = part[part.length - 1].signature;
      }
      if (complete && sigs.length) {
        const oldestFirst = sigs.filter((x) => !x.err).reverse();
        const oldestT = oldestFirst.length ? oldestFirst[0].blockTime : null;
        // If the oldest retained signature is long after pool creation, history is incomplete.
        const atLaunch = !info.createdAt || !oldestT || oldestT <= info.createdAt + 900;
        if (atLaunch && oldestFirst.length) {
          const take = oldestFirst.slice(0, Math.max(3, Math.min(EARLY_TX_FETCH, maxTx, b.left())));
          const txs = await Promise.all(take.map((x) => rpc(b, "getTransaction", [x.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }], null, 8000, SIG_RPCS).catch(() => null)));
          const parsed = [];
          txs.forEach((tx, i) => { if (tx) parsed.push({ t: tx.blockTime || take[i].blockTime || null, recv: receiversFromRpcTx(tx, info.ca) }); });
          if (parsed.length >= Math.min(3, take.length)) {
            const p = pickEarly(parsed, info);
            v = { wallets: p.wallets, status: p.wallets.length ? "ok" : "none", method: "public-rpc" };
          }
        }
      }
    } catch (e) { v = null; }
  }
  if (!v) {
    const t = earlyFromTrades(tradeRows, info);
    if (t) v = t;
  }
  if (!v) v = { wallets: [], status: "unavailable", method: "none" };
  if (v.status === "ok" || v.status === "none") {
    MEM.set(cacheKey, { t: Date.now(), v });
    cachePut(cacheKey, v, 21600, ctx);
  }
  return v;
}

function earlyFromTrades(rows, info) {
  if (!rows || !rows.length || rows.length >= 300) return null;
  const buys = rows.filter((r) => r.kind === "buy" && r.wallet && r.ts).map((r) => ({ w: r.wallet, t: Math.floor(Date.parse(r.ts) / 1000) })).filter((r) => isFinite(r.t)).sort((a, b) => a.t - b.t);
  if (!buys.length) return null;
  if (info.createdAt && buys[0].t > info.createdAt + 180) return null;
  const t0 = buys[0].t;
  const early = [];
  for (const x of buys.slice(0, 50)) {
    if (x.t - t0 > 600) break;
    if (!early.includes(x.w)) early.push(x.w);
  }
  return { wallets: early, status: early.length ? "ok" : "none", method: "pool-trades" };
}

async function scanToken(b, info, opts, ctx) {
  const key = "scan:" + info.ca + ":" + (opts.big ? "big" : "one") + ":" + (opts.holders ? (opts.heliusKey ? "hh" : "hp") : "nh");
  let base;
  try {
    base = await cached(key, 60, async () => {
      const notes = [];
      const tr = await geckoTrades(b, info, opts.big);
      notes.push(tr.ok ? "trades:" + tr.rows.length : "trades unavailable");
      let holders = [];
      let holderSrc = null;
      if (opts.holders && b.left() >= 1) {
        try { const h = await topHolders(b, info, opts.heliusKey); holders = h.owners; holderSrc = h.src; notes.push("holders:" + holders.length); }
        catch (e) { notes.push("holders unavailable"); }
      }
      const r = { rows: tr.rows, holders, holderSrc, notes };
      if (!tr.ok) r.__nocache = true;
      return r;
    }, ctx);
  } catch (e) {
    base = { rows: [], holders: [], notes: ["trades unavailable"] };
  }
  let early = { wallets: [], status: "off" };
  if (opts.heliusKey) {
    try { early = await earlyBuyers(b, info, opts.heliusKey, ctx); } catch (e) { early = { wallets: [], status: "unavailable" }; }
  }
  if (!opts.heliusKey || early.status === "unavailable") {
    try { early = await publicEarlyBuyers(b, info, base.rows, ctx, opts.earlyTx || EARLY_TX_FETCH); } catch (e) { early = { wallets: [], status: "unavailable" }; }
  }
  const wallets = {};
  const get = (w) => (wallets[w] ||= { buys: 0, sells: 0, holder: false, early: false, usd: 0, first: null });
  for (const r of base.rows) {
    const e = get(r.wallet);
    if (r.kind === "buy") e.buys++;
    else if (r.kind === "sell") e.sells++;
    const u = Number(r.usd || 0);
    if (isFinite(u)) e.usd += u;
    if (r.ts && (e.first === null || String(r.ts) < String(e.first))) e.first = r.ts;
  }
  for (const h of base.holders) get(h).holder = true;
  for (const w of early.wallets) {
    const e = get(w);
    e.early = true;
    e.buys++;
  }
  const notes = base.notes.slice();
  notes.push("early:" + early.wallets.length + (early.status !== "ok" ? " (" + early.status + ")" : ""));
  return { wallets, notes, events: base.rows.length + base.holders.length + early.wallets.length, earlyStatus: early.status, earlyMethod: early.method || null, holderSrc: base.holderSrc || null };
}

function aggregate(results, tokens, n, auto) {
  const agg = {};
  results.forEach((r, i) => {
    for (const [w, e] of Object.entries(r.wallets)) {
      (agg[w] ||= []).push({ i, symbol: tokens[i].symbol, buys: e.buys, sells: e.sells, holder: e.holder, early: e.early, usd: Math.round(e.usd * 100) / 100, first: e.first });
    }
  });
  const out = [];
  for (const [w, hits] of Object.entries(agg)) {
    const k = hits.length;
    if (k < 2) continue;
    const buys = hits.reduce((s, h) => s + h.buys, 0);
    const usd = hits.reduce((s, h) => s + h.usd, 0);
    const held = hits.filter((h) => h.holder).length;
    const early = hits.filter((h) => h.early).length;
    const score = k * 100 + (!auto && k === n ? 50 : 0) + Math.min(buys, 10) * 3 + held * 8 + early * 25 + Math.min(usd / 1000, 20);
    out.push({ wallet: w, overlap: k, total: n, full: k === n, tokens: hits.map((h) => h.symbol), buys,
      sells: hits.reduce((s, h) => s + h.sells, 0), holderOn: held, earlyOn: early, usd: Math.round(usd * 100) / 100, score: Math.round(score * 10) / 10, hits });
  }
  out.sort((a, b) => b.overlap - a.overlap || b.score - a.score);
  const counts = {};
  for (let k = 2; k <= n; k++) counts[k + "/" + n] = out.filter((x) => x.overlap === k).length;
  return { out, counts, scanned: Object.keys(agg).length };
}

function sourceText(heliusKey, results) {
  const parts = ["DexScreener", "GeckoTerminal trades"];
  if (results.some((r) => r.holderSrc === "rugcheck")) parts.push("RugCheck top holders");
  else if (results.some((r) => r.holderSrc)) parts.push(heliusKey ? "Helius top holders" : "Solana RPC top holders");
  const okEarly = results.filter((r) => r.earlyStatus === "ok");
  if (okEarly.some((r) => r.earlyMethod === "gtfa" || r.earlyMethod === "full-history")) parts.push("Helius launch buyers");
  if (okEarly.some((r) => r.earlyMethod === "public-rpc" || r.earlyMethod === "pool-trades")) parts.push("launch buyers from Solana transaction history");
  return parts.join(" + ");
}

async function overlap(b, addrs, heliusKey, ctx) {
  const start = Date.now();
  const infos = await tokenInfos(b, addrs);
  const results = await Promise.all(addrs.map((ca) => scanToken(b, infos[ca], { big: true, holders: true, heliusKey, earlyTx: addrs.length >= 4 ? 6 : addrs.length === 3 ? 9 : 12 }, ctx)));
  const tokens = addrs.map((ca) => { const t = publicToken(infos[ca]); delete t.priceUsd; delete t.dex; delete t.liquidity; return t; });
  const per = addrs.map((ca, i) => ({ ca, symbol: infos[ca].symbol, wallets: Object.keys(results[i].wallets).length, events: results[i].events, notes: results[i].notes }));
  const { out, counts, scanned } = aggregate(results, tokens, addrs.length, false);
  return { ok: true, sample: false, tokens, perToken: per, counts, fullCount: out.filter((x) => x.full).length, walletsScanned: scanned,
    results: out.slice(0, 200), elapsedMs: Date.now() - start, heliusActive: !!heliusKey, source: sourceText(heliusKey, results) };
}

async function autoScan(b, count, heliusKey, ctx) {
  const start = Date.now();
  const cands = await autoCandidates(b, count, ctx);
  if (cands.length < 2) return { ok: false, error: "Couldn't load enough live Solana runners right now. Try again in a minute.", results: [] };
  const addrs = cands.map((c) => c.address);
  const infos = await tokenInfos(b, addrs);
  // Auto scan uses one trades page per coin so a 10-coin sweep stays inside the free-plan subrequest limit.
  const results = await Promise.all(addrs.map((ca) => scanToken(b, infos[ca], { big: false, holders: true, heliusKey, earlyTx: 6 }, ctx)));
  const n = addrs.length;
  const tokens = addrs.map((ca, i) => { const info = infos[ca], c = cands[i]; return { ca, symbol: info.symbol || c.symbol, name: info.name || c.name, logo: info.logo || c.logo || null,
    marketCapLabel: info.marketCapLabel || c.marketCapLabel || null, priceChange24h: c.priceChange24h ?? null }; });
  const per = addrs.map((ca, i) => ({ ca, symbol: tokens[i].symbol, wallets: Object.keys(results[i].wallets).length, events: results[i].events, notes: results[i].notes }));
  const { out, counts, scanned } = aggregate(results, tokens, n, true);
  return { ok: true, auto: true, tokens, perToken: per, counts, fullCount: out.filter((x) => x.full).length, walletsScanned: scanned,
    results: out.slice(0, 100), elapsedMs: Date.now() - start, heliusActive: !!heliusKey, source: sourceText(heliusKey, results) };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

async function handleApi(request, env, ctx, url) {
  const b = new Budget();
  const heliusKey = cleanKey(env.HELIUS_API_KEY);
  const debug = url.searchParams.get("debug") === "subrequests";
  const done = (obj, status = 200) => {
    if (debug && obj && typeof obj === "object") obj.subrequests = { total: b.used, byHost: b.byHost };
    return json(obj, status);
  };
  try {
    if (request.method === "OPTIONS") return new Response(null, { status: 204 });
    if (url.pathname === "/api/config") return done({ ok: true, hosted: true, heliusServerSide: !!heliusKey });
    if (request.method === "GET" && url.pathname === "/api/runners") {
      try { return done({ ok: true, tokens: await runners(b, ctx) }); }
      catch (e) { return done({ ok: false, error: String(e.message || e), tokens: [] }); }
    }
    if (request.method === "GET" && url.pathname === "/api/top-24h") {
      try { return done({ ok: true, tokens: await top24h(b, ctx) }); }
      catch (e) { return done({ ok: false, error: String(e.message || e), tokens: [] }); }
    }
    if (request.method === "GET" && url.pathname === "/api/token") {
      const ca = (url.searchParams.get("ca") || "").trim();
      if (!isCa(ca)) return done({ ok: false, error: "Invalid Solana address" }, 400);
      const infos = await tokenInfos(b, [ca]);
      return done({ ok: true, token: publicToken(infos[ca]) });
    }
    if (request.method === "POST" && url.pathname === "/api/auto-scan") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      let count = parseInt(body && body.count, 10);
      if (!isFinite(count)) count = 8;
      count = Math.max(4, Math.min(10, count));
      const key = "auto:" + count + ":" + (heliusKey ? "h" : "n");
      try {
        const v = await cached(key, 90, async () => {
          const r = await autoScan(b, count, heliusKey, ctx);
          if (!r.ok) r.__nocache = true;
          return r;
        }, ctx);
        return done(structuredClone(v));
      } catch (e) { return done({ ok: false, error: "Auto scan failed: " + (e.message || e), results: [] }); }
    }
    if (request.method === "POST" && url.pathname === "/api/overlap") {
      let body;
      try { body = await request.json(); } catch (e) { return done({ ok: false, error: "Bad JSON" }, 400); }
      const addrs = [], seen = new Set();
      for (let a of (body && body.addresses) || []) {
        a = String(a).trim();
        if (a && !seen.has(a)) { seen.add(a); addrs.push(a); }
      }
      const bad = addrs.find((a) => !isCa(a));
      if (bad) return done({ ok: false, error: "Not a valid Solana address: " + bad.slice(0, 60) }, 400);
      if (addrs.length < 2 || addrs.length > 4) return done({ ok: false, error: "Paste 2 to 4 different token addresses" }, 400);
      const key = "ov:" + addrs.slice().sort().join(",") + ":" + (heliusKey ? "h" : "n");
      try {
        const v = await cached(key, 60, () => overlap(b, addrs, heliusKey, ctx), ctx);
        return done(structuredClone(v));
      } catch (e) { return done({ ok: false, error: "Scan failed: " + (e.message || e), results: [] }); }
    }
    return done({ ok: false, error: "Not found" }, 404);
  } catch (e) {
    return json({ ok: false, error: "Server error" }, 500);
  }
}

const BLOCKED = /^\/(?:server\.py|wrangler\.(?:jsonc?|toml)|package(?:-lock)?\.json|node_modules|\.dev\.vars|\.wrangler|src\/|.*\.command$|helius_key\.txt)/i;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, ctx, url);
    if (BLOCKED.test(url.pathname)) return new Response("Not found", { status: 404 });
    return env.ASSETS.fetch(request);
  },
};
