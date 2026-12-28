#!/usr/bin/env python3
"""Overlap (useoverlap.xyz) - zero-dependency local server + live Solana overlap API."""
import hashlib, json, os, sys, time, threading, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public") if os.path.isdir(os.path.join(ROOT, "public")) else ROOT
PORT = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else int(os.environ.get("OVERLAP_PORT", "8787"))
HOST = "127.0.0.1"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Overlap/1"
RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"]
HOLDER_RPCS = ["https://solana-mainnet.gateway.tatum.io", "https://api.mainnet-beta.solana.com"]
B58 = set("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz")
CACHE = {}
CLOCK = threading.Lock()

def cached(key, ttl, fn):
    now = time.time()
    with CLOCK:
        hit = CACHE.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    val = fn()
    with CLOCK:
        CACHE[key] = (now, val)
    return val

def http_json(url, payload=None, timeout=6):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Accept": "application/json", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))

def is_ca(s):
    return isinstance(s, str) and 32 <= len(s) <= 44 and all(c in B58 for c in s)

def resolve_helius_key(header_key=None):
    """Optional server-side key only: env HELIUS_API_KEY > optional helius_key.txt. Visitors never supply a key."""
    k = (os.environ.get("HELIUS_API_KEY") or "").strip()
    if not k:
        try:
            with open(os.path.join(ROOT, "helius_key.txt")) as f:
                k = f.read().strip()
        except Exception:
            k = ""
    if k and (len(k) > 200 or any(c.isspace() for c in k)):
        return None
    return k or None

def key_tag(k):
    return hashlib.sha256(k.encode()).hexdigest()[:10] if k else "none"

def rpc(method, params, timeout=6, helius_key=None):
    last = None
    urls = (["https://mainnet.helius-rpc.com/?api-key=" + helius_key] if helius_key else []) + RPCS
    for url in urls:
        try:
            out = http_json(url, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, timeout)
            if "result" in out:
                return out["result"]
            last = out.get("error")
        except Exception as e:
            last = e
    raise RuntimeError(str(last))

def fmt_usd(n):
    try:
        n = float(n)
    except Exception:
        return None
    if n >= 1e9: return "$%.2fB" % (n / 1e9)
    if n >= 1e6: return "$%.2fM" % (n / 1e6)
    if n >= 1e3: return "$%.1fK" % (n / 1e3)
    return "$%.0f" % n

def token_info(ca):
    def load():
        pairs = []
        try:
            d = http_json("https://api.dexscreener.com/latest/dex/tokens/" + ca, timeout=6)
            pairs = [p for p in (d.get("pairs") or []) if (p.get("chainId") == "solana")]
        except Exception:
            pairs = []
        pairs.sort(key=lambda p: float((p.get("liquidity") or {}).get("usd") or 0), reverse=True)
        if not pairs:
            return {"ca": ca, "symbol": ca[:4], "name": "Unknown token", "logo": None, "marketCap": None, "marketCapLabel": None, "pair": None, "found": False}
        p = pairs[0]
        base = p.get("baseToken") or {}
        if base.get("address") != ca and (p.get("quoteToken") or {}).get("address") == ca:
            base = p.get("quoteToken") or base
        mc = p.get("marketCap") or p.get("fdv")
        return {
            "ca": ca,
            "symbol": base.get("symbol") or ca[:4],
            "name": base.get("name") or "",
            "logo": (p.get("info") or {}).get("imageUrl"),
            "marketCap": mc,
            "marketCapLabel": fmt_usd(mc),
            "priceUsd": p.get("priceUsd"),
            "pair": p.get("pairAddress"),
            "createdAt": (float(p["pairCreatedAt"]) / 1000.0) if p.get("pairCreatedAt") else None,
            "_pairs": [x.get("pairAddress") for x in pairs if x.get("pairAddress")],
            "dex": p.get("dexId"),
            "liquidity": (p.get("liquidity") or {}).get("usd"),
            "found": True,
        }
    return cached("tok:" + ca, 120, load)

def runners():
    def load():
        items = []
        for url in ("https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"):
            try:
                d = http_json(url, timeout=6)
                if isinstance(d, list):
                    items += d
            except Exception:
                pass
        seen, cas = set(), []
        for it in items:
            if it.get("chainId") != "solana":
                continue
            ca = it.get("tokenAddress")
            if is_ca(ca) and ca not in seen:
                seen.add(ca); cas.append(ca)
        out = []
        with ThreadPoolExecutor(max_workers=6) as ex:
            for info in ex.map(token_info, cas[:9]):
                if info.get("found"):
                    out.append(info)
        out.sort(key=lambda t: float(t.get("liquidity") or 0), reverse=True)
        return out[:3]
    return cached("runners", 90, load)

SKIP_SYMBOLS = {"SOL", "WSOL", "USDC", "USDT", "JUP", "JTO", "PYTH", "BONK", "WIF", "RAY", "JITOSOL", "MSOL", "BSOL", "USD1", "USDS", "CBBTC", "WBTC", "ETH", "WETH"}

def top_24h():
    """Top Solana gainers over the past 24h from trending/boosted pools."""
    def load():
        cas, seen = [], set()
        def add(ca):
            if is_ca(ca) and ca not in seen:
                seen.add(ca); cas.append(ca)
        for url in ("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1",
                    "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=6h&page=1",
                    "https://api.geckoterminal.com/api/v2/networks/solana/pools?page=1&sort=h24_volume_usd_desc"):
            try:
                d = http_json(url, timeout=6)
                for p in d.get("data") or []:
                    tid = (((p.get("relationships") or {}).get("base_token") or {}).get("data") or {}).get("id") or ""
                    if tid.startswith("solana_"):
                        add(tid[7:])
            except Exception:
                pass
        for url in ("https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"):
            try:
                d = http_json(url, timeout=6)
                for it in d if isinstance(d, list) else []:
                    if it.get("chainId") == "solana":
                        add(it.get("tokenAddress"))
            except Exception:
                pass
        cas = cas[:90]
        best = {}
        for i in range(0, len(cas), 30):
            batch = cas[i:i + 30]
            try:
                d = http_json("https://api.dexscreener.com/latest/dex/tokens/" + ",".join(batch), timeout=8)
            except Exception:
                continue
            for p in d.get("pairs") or []:
                if p.get("chainId") != "solana":
                    continue
                base = p.get("baseToken") or {}
                ca = base.get("address")
                if ca not in seen:
                    continue
                liq = float((p.get("liquidity") or {}).get("usd") or 0)
                vol = float((p.get("volume") or {}).get("h24") or 0)
                ch = (p.get("priceChange") or {}).get("h24")
                if ch is None or liq < 10000 or vol < 20000:
                    continue
                mc_chk = p.get("marketCap") or p.get("fdv") or 0
                try:
                    if float(mc_chk) > 1_000_000_000 and liq < 500_000:
                        continue
                except Exception:
                    pass
                if (base.get("symbol") or "").upper() in SKIP_SYMBOLS:
                    continue
                if ca in best and best[ca]["_liq"] >= liq:
                    continue
                mc = p.get("marketCap") or p.get("fdv")
                best[ca] = {
                    "address": ca, "symbol": base.get("symbol"), "name": base.get("name"),
                    "logo": (p.get("info") or {}).get("imageUrl"),
                    "priceChange24h": float(ch), "marketCap": mc, "marketCapLabel": fmt_usd(mc),
                    "volume24h": vol, "liquidity": liq, "_liq": liq,
                }
        out = sorted(best.values(), key=lambda t: t["priceChange24h"], reverse=True)[:10]
        for t in out:
            t.pop("_liq", None)
        return out
    return cached("top24h", 120, load)

def gecko_buyers(info, deadline):
    """Recent trades from GeckoTerminal for the token's top pool. Returns list of (wallet, kind, ts, usd)."""
    pool = info.get("pair")
    if not pool:
        try:
            d = http_json("https://api.geckoterminal.com/api/v2/networks/solana/tokens/%s/pools?page=1" % info["ca"], timeout=5)
            pool = ((d.get("data") or [{}])[0].get("attributes") or {}).get("address")
        except Exception:
            pool = None
    if not pool or time.time() > deadline:
        return [], None
    rows, seen, errors = [], set(), 0
    urls = ["https://api.geckoterminal.com/api/v2/networks/solana/pools/%s/trades" % pool,
            "https://api.geckoterminal.com/api/v2/networks/solana/pools/%s/trades?trade_volume_in_usd_greater_than=250" % pool]
    def fetch(u):
        try:
            return http_json(u, timeout=6)
        except Exception:
            return None
    with ThreadPoolExecutor(max_workers=2) as ex:
        pages = list(ex.map(fetch, urls))
    for d in pages:
        if d is None:
            errors += 1
            continue
        for t in d.get("data") or []:
            a = t.get("attributes") or {}
            w = a.get("tx_from_address")
            if not w:
                continue
            k = (a.get("tx_hash"), w)
            if k in seen:
                continue
            seen.add(k)
            rows.append({"wallet": w, "kind": a.get("kind"), "ts": a.get("block_timestamp"), "usd": a.get("volume_in_usd"), "tx": a.get("tx_hash"), "src": "trades"})
    if errors == len(urls):
        raise RuntimeError("trades unavailable")
    return rows, pool

def rpc_buyers(info, deadline, max_sigs=12):
    """Fallback / supplement: recent transactions touching the pool or mint, signer = buyer/seller."""
    target = info.get("pair") or info["ca"]
    sigs = rpc("getSignaturesForAddress", [target, {"limit": max_sigs}], timeout=5) or []
    rows = []
    def one(s):
        if time.time() > deadline or s.get("err"):
            return None
        try:
            tx = rpc("getTransaction", [s["signature"], {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0}], timeout=5)
        except Exception:
            return None
        if not tx:
            return None
        keys = (((tx.get("transaction") or {}).get("message") or {}).get("accountKeys") or [])
        signer = None
        for k in keys:
            if isinstance(k, dict) and k.get("signer"):
                signer = k.get("pubkey"); break
        if not signer:
            return None
        return {"wallet": signer, "kind": "tx", "ts": tx.get("blockTime"), "usd": None, "tx": s["signature"], "src": "rpc"}
    with ThreadPoolExecutor(max_workers=4) as ex:
        for r in ex.map(one, sigs[:max_sigs]):
            if r:
                rows.append(r)
    return rows

def helius_early_buyers(info, deadline, helius_key):
    """Earliest transactions on the pool/token via Helius, parsed into early buyers."""
    if not helius_key:
        return []
    target = info.get("pair") or info["ca"]
    sigs, before = [], None
    for _ in range(4):
        if time.time() > deadline:
            break
        opts = {"limit": 1000}
        if before:
            opts["before"] = before
        try:
            page = rpc("getSignaturesForAddress", [target, opts], timeout=8, helius_key=helius_key) or []
        except Exception:
            break
        if not page:
            break
        sigs.extend(page)
        before = page[-1].get("signature")
        if len(page) < 1000:
            break
    good = [x for x in sigs if not x.get("err") and x.get("signature")]
    earliest = list(reversed(good))[:80]  # oldest first
    if not earliest or time.time() > deadline:
        return []
    batch = [x["signature"] for x in earliest]
    try:
        parsed = http_json("https://api.helius.xyz/v0/transactions/?api-key=" + helius_key, {"transactions": batch}, timeout=10)
    except Exception:
        parsed = None
    rows, found = [], set()
    mint = info["ca"]
    if isinstance(parsed, list):
        order = {sig: i for i, sig in enumerate(batch)}
        for tx in parsed:
            if not isinstance(tx, dict):
                continue
            buyers = set()
            for tt in tx.get("tokenTransfers") or []:
                if tt.get("mint") == mint and tt.get("toUserAccount"):
                    buyers.add(tt["toUserAccount"])
            if not buyers and tx.get("feePayer") and tx.get("type") in (None, "SWAP", "UNKNOWN"):
                buyers.add(tx["feePayer"])
            for w in buyers:
                rows.append({"wallet": w, "kind": "buy", "ts": tx.get("timestamp"), "usd": None, "tx": tx.get("signature"), "src": "helius-early", "early": True})
                found.add(tx.get("signature"))
    if not rows:
        # Fallback: fetch the earliest transactions individually and use the fee payer.
        def one(sig):
            if time.time() > deadline:
                return None
            try:
                tx = rpc("getTransaction", [sig, {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0}], timeout=6, helius_key=helius_key)
            except Exception:
                return None
            keys = (((tx or {}).get("transaction") or {}).get("message") or {}).get("accountKeys") or []
            for k in keys:
                if isinstance(k, dict) and k.get("signer"):
                    return k.get("pubkey")
            return None
        with ThreadPoolExecutor(max_workers=6) as ex:
            for sig, w in zip(batch[:40], ex.map(one, batch[:40])):
                if w:
                    rows.append({"wallet": w, "kind": "buy", "ts": None, "usd": None, "tx": sig, "src": "helius-early", "early": True})
    return rows

def rugcheck_holders(info):
    """Top holders from the public RugCheck report (no key). Pool, AMM and locker accounts are skipped."""
    d = http_json("https://api.rugcheck.xyz/v1/tokens/%s/report" % info["ca"], timeout=7)
    if not isinstance(d, dict) or not isinstance(d.get("topHolders"), list):
        raise RuntimeError("rugcheck unavailable")
    known = d.get("knownAccounts") or {}
    pools = {info.get("pair")} | set(info.get("_pairs") or [])
    for m in d.get("markets") or []:
        if isinstance(m, dict) and m.get("pubkey"):
            pools.add(m["pubkey"])
    out = []
    for h in d["topHolders"]:
        o = (h or {}).get("owner")
        if not o or o in pools or o == info["ca"] or any(x["wallet"] == o for x in out):
            continue
        k = known.get(o) or known.get(h.get("address")) or {}
        label = (str(k.get("type") or "") + " " + str(k.get("name") or "")).upper()
        if any(t in label for t in ("AMM", "LOCKER", "POOL")):
            continue
        out.append({"wallet": o, "kind": "holder", "ts": None, "usd": None, "tx": None, "src": "holders"})
    return out[:20]

def top_holders(info, deadline, helius_key=None):
    if time.time() > deadline:
        return []
    if not helius_key:
        try:
            return rugcheck_holders(info)
        except Exception:
            pass
    saved = None
    if not helius_key:
        saved = list(RPCS)
        RPCS[:] = HOLDER_RPCS
    try:
        return _rpc_top_holders(info, helius_key)
    finally:
        if saved is not None:
            RPCS[:] = saved

def _rpc_top_holders(info, helius_key=None):
    res = rpc("getTokenLargestAccounts", [info["ca"]], timeout=5, helius_key=helius_key) or {}
    accts = [x.get("address") for x in (res.get("value") or [])[:20] if x.get("address")]
    if not accts:
        return []
    multi = rpc("getMultipleAccounts", [accts, {"encoding": "jsonParsed"}], timeout=6, helius_key=helius_key) or {}
    owners = []
    for acc in multi.get("value") or []:
        try:
            o = (((acc or {}).get("data") or {}).get("parsed") or {}).get("info", {}).get("owner")
        except Exception:
            o = None
        if o:
            owners.append({"wallet": o, "kind": "holder", "ts": None, "usd": None, "tx": None, "src": "holders"})
    return owners


def _receivers(tx, mint):
    meta = (tx or {}).get("meta") or {}
    if not meta or meta.get("err"):
        return []
    pre, post = {}, {}
    for x in meta.get("preTokenBalances") or []:
        if x.get("mint") == mint and x.get("owner"):
            pre[x["owner"]] = pre.get(x["owner"], 0) + float((x.get("uiTokenAmount") or {}).get("uiAmount") or 0)
    for x in meta.get("postTokenBalances") or []:
        if x.get("mint") == mint and x.get("owner"):
            post[x["owner"]] = post.get(x["owner"], 0) + float((x.get("uiTokenAmount") or {}).get("uiAmount") or 0)
    return [{"owner": o, "amount": post[o] - pre.get(o, 0)} for o in post if post[o] - pre.get(o, 0) > 0]

def public_early_buyers(info, trades, deadline):
    """Earliest buyers without any API key, from public Solana RPC history of the mint.
    Only used when the mint's retained history reaches back to launch."""
    ca = info["ca"]
    hit = CACHE.get("pearly:" + ca)
    if hit and time.time() - hit[0] < 6 * 3600:
        return hit[1]
    created = info.get("createdAt")
    sigs, before, complete = [], None, False
    for _ in range(3):
        if time.time() > deadline:
            break
        opts = {"limit": 1000}
        if before:
            opts["before"] = before
        try:
            part = rpc("getSignaturesForAddress", [ca, opts], timeout=8) or []
        except Exception:
            part = None
        if part is None:
            break
        sigs.extend(part)
        if len(part) < 1000:
            complete = True
            break
        before = part[-1].get("signature")
    out = None
    if complete and sigs:
        oldest = [x for x in sigs if not x.get("err")][::-1]
        oldest_t = oldest[0].get("blockTime") if oldest else None
        if oldest and (not created or not oldest_t or oldest_t <= created + 900):
            take = oldest[:14]
            def one(x):
                try:
                    return rpc("getTransaction", [x["signature"], {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 1}], timeout=8)
                except Exception:
                    return None
            with ThreadPoolExecutor(max_workers=6) as ex:
                txs = list(ex.map(one, take))
            parsed = []
            for x, tx in zip(take, txs):
                if tx:
                    parsed.append({"t": tx.get("blockTime") or x.get("blockTime"), "recv": _receivers(tx, ca)})
            if len(parsed) >= min(3, len(take)):
                exclude = {ca, info.get("pair")} | set(info.get("_pairs") or [])
                buys = []
                for tx in parsed:
                    recv = [r for r in tx["recv"] if r["owner"] and r["owner"] not in exclude]
                    total = sum(r["amount"] for r in recv)
                    recv = [r for r in recv if not (r["amount"] >= 0.5e9 or (len(recv) > 1 and r["amount"] >= 0.9 * total and r["amount"] > 1e8))]
                    if recv:
                        buys.append({"t": tx["t"], "recv": recv})
                early = []
                if buys:
                    t0 = buys[0]["t"]
                    for buy in buys[:50]:
                        if t0 and buy["t"] and buy["t"] - t0 > 600:
                            break
                        for r in buy["recv"]:
                            if r["owner"] not in early:
                                early.append(r["owner"])
                out = early
    if out is None:
        out = _early_from_trades(trades, info)
    if out is None:
        return []
    with CLOCK:
        CACHE["pearly:" + ca] = (time.time(), out)
    return out

def _early_from_trades(trades, info):
    rows = [r for r in trades or [] if r.get("src") == "trades"]
    if not rows or len(rows) >= 300:
        return None
    buys = []
    for r in rows:
        if r.get("kind") != "buy" or not r.get("wallet") or not r.get("ts"):
            continue
        try:
            t = calendar_time(r["ts"])
        except Exception:
            continue
        buys.append((t, r["wallet"]))
    if not buys:
        return None
    buys.sort()
    created = info.get("createdAt")
    if created and buys[0][0] > created + 180:
        return None
    t0 = buys[0][0]
    early = []
    for t, w in buys[:50]:
        if t - t0 > 600:
            break
        if w not in early:
            early.append(w)
    return early

def calendar_time(ts):
    import datetime
    return datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()

def scan_token(ca, deadline, helius_key=None):
    info = token_info(ca)
    notes, rows = [], []
    got_early = False
    if helius_key and time.time() < deadline:
        try:
            eb = helius_early_buyers(info, deadline - 5.0, helius_key)
            rows += eb
            got_early = bool(eb)
            notes.append("early:%d" % len(eb))
        except Exception:
            notes.append("early unavailable")
    try:
        tr, pool = gecko_buyers(info, deadline)
        rows += tr
        if pool and not info.get("pair"):
            info["pair"] = pool
        notes.append("trades:%d" % len(tr))
    except Exception as e:
        notes.append("trades unavailable")
    if len(rows) < 15 and time.time() < deadline:
        try:
            rb = rpc_buyers(info, deadline)
            rows += rb
            notes.append("rpc:%d" % len(rb))
        except Exception:
            notes.append("rpc throttled")
    if time.time() < deadline:
        try:
            hb = top_holders(info, deadline, helius_key)
            rows += hb
            notes.append("holders:%d" % len(hb))
        except Exception:
            notes.append("holders unavailable")
    if not got_early and time.time() < deadline:
        try:
            eb = public_early_buyers(info, rows, deadline)
            rows += [{"wallet": w, "kind": "buy", "ts": None, "usd": None, "tx": None, "src": "early", "early": True} for w in eb]
            notes.append("early:%d" % len(eb))
        except Exception:
            notes.append("early unavailable")
    wallets = {}
    for r in rows:
        w = r["wallet"]
        e = wallets.setdefault(w, {"buys": 0, "sells": 0, "holder": False, "early": False, "usd": 0.0, "first": None, "sources": set()})
        if r.get("early"):
            e["early"] = True
        e["sources"].add(r["src"])
        if r["kind"] == "buy":
            e["buys"] += 1
        elif r["kind"] == "sell":
            e["sells"] += 1
        if r["kind"] == "holder":
            e["holder"] = True
        try:
            e["usd"] += float(r["usd"] or 0)
        except Exception:
            pass
        ts = r.get("ts")
        if ts and (e["first"] is None or str(ts) < str(e["first"])):
            e["first"] = ts
    return info, wallets, notes, len(rows)

def overlap(addresses, helius_key=None):
    key = "ov:" + ",".join(sorted(addresses)) + ":h=" + key_tag(helius_key)
    def load():
        start = time.time()
        deadline = start + (12.0 if helius_key else 9.0)
        results = [None] * len(addresses)
        with ThreadPoolExecutor(max_workers=4) as ex:
            futs = {ex.submit(scan_token, ca, deadline, helius_key): i for i, ca in enumerate(addresses)}
            for f in as_completed(futs):
                i = futs[f]
                try:
                    results[i] = f.result()
                except Exception as e:
                    results[i] = ({"ca": addresses[i], "symbol": addresses[i][:4], "found": False}, {}, ["scan failed"], 0)
        tokens, per = [], []
        for info, wallets, notes, nrows in results:
            tokens.append({k: info.get(k) for k in ("ca", "symbol", "name", "logo", "marketCap", "marketCapLabel", "pair", "found")})
            per.append({"ca": info["ca"], "symbol": info.get("symbol"), "wallets": len(wallets), "events": nrows, "notes": notes})
        n = len(addresses)
        agg = {}
        for i, (_, wallets, _, _) in enumerate(results):
            for w, e in wallets.items():
                a = agg.setdefault(w, {"wallet": w, "hits": []})
                a["hits"].append({"i": i, "symbol": tokens[i].get("symbol"), "buys": e["buys"], "sells": e["sells"], "holder": e["holder"], "early": e.get("early", False), "usd": round(e["usd"], 2), "first": e["first"]})
        out = []
        for w, a in agg.items():
            k = len(a["hits"])
            if k < 2:
                continue
            buys = sum(h["buys"] for h in a["hits"])
            usd = sum(h["usd"] for h in a["hits"])
            held = sum(1 for h in a["hits"] if h["holder"])
            early = sum(1 for h in a["hits"] if h.get("early"))
            score = k * 100 + (50 if k == n else 0) + min(buys, 10) * 3 + held * 8 + early * 25 + min(usd / 1000.0, 20)
            out.append({
                "wallet": w, "overlap": k, "total": n, "full": k == n,
                "tokens": [h["symbol"] for h in a["hits"]],
                "buys": buys, "sells": sum(h["sells"] for h in a["hits"]), "holderOn": held, "earlyOn": early,
                "usd": round(usd, 2), "score": round(score, 1),
                "hits": a["hits"],
            })
        out.sort(key=lambda x: (-x["overlap"], -x["score"]))
        counts = {}
        for k in range(2, n + 1):
            counts["%d/%d" % (k, n)] = sum(1 for x in out if x["overlap"] == k)
        return {
            "ok": True, "sample": False, "tokens": tokens, "perToken": per,
            "counts": counts, "fullCount": sum(1 for x in out if x["full"]),
            "walletsScanned": len(agg), "results": out[:200],
            "elapsedMs": int((time.time() - start) * 1000),
            "heliusActive": bool(helius_key),
            "source": "DexScreener + GeckoTerminal trades + " + ("Helius (early launch buyers + top holders)" if helius_key else "public Solana RPC"),
        }
    return cached(key, 60, load)

def auto_candidates(count):
    """Live active Solana runners: top 24h gainers first, then trending / high-volume pools."""
    out, seen = [], set()
    def ok_mc(mc):
        try:
            return float(mc or 0) <= 1_000_000_000
        except Exception:
            return True
    for t in top_24h():
        if t["address"] in seen or not ok_mc(t.get("marketCap")):
            continue
        if (t.get("symbol") or "").upper() in SKIP_SYMBOLS:
            continue
        seen.add(t["address"]); out.append(t)
    if len(out) < count:
        cas, cseen = [], set()
        for url in ("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1",
                    "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=2",
                    "https://api.geckoterminal.com/api/v2/networks/solana/pools?page=1&sort=h24_volume_usd_desc",
                    "https://api.geckoterminal.com/api/v2/networks/solana/pools?page=2&sort=h24_volume_usd_desc"):
            try:
                d = http_json(url, timeout=6)
                for p in d.get("data") or []:
                    tid = (((p.get("relationships") or {}).get("base_token") or {}).get("data") or {}).get("id") or ""
                    if tid.startswith("solana_") and is_ca(tid[7:]) and tid[7:] not in cseen:
                        cseen.add(tid[7:]); cas.append(tid[7:])
            except Exception:
                pass
        extra = {}
        cas = [c for c in cas if c not in seen][:90]
        for i in range(0, len(cas), 30):
            try:
                d = http_json("https://api.dexscreener.com/latest/dex/tokens/" + ",".join(cas[i:i + 30]), timeout=8)
            except Exception:
                continue
            for p in d.get("pairs") or []:
                if p.get("chainId") != "solana":
                    continue
                base = p.get("baseToken") or {}
                ca = base.get("address")
                if ca not in cseen:
                    continue
                liq = float((p.get("liquidity") or {}).get("usd") or 0)
                vol = float((p.get("volume") or {}).get("h24") or 0)
                mc = p.get("marketCap") or p.get("fdv")
                if liq < 10000 or vol < 20000 or not ok_mc(mc):
                    continue
                if (base.get("symbol") or "").upper() in SKIP_SYMBOLS:
                    continue
                if ca in extra and extra[ca]["volume24h"] >= vol:
                    continue
                extra[ca] = {"address": ca, "symbol": base.get("symbol"), "name": base.get("name"),
                             "logo": (p.get("info") or {}).get("imageUrl"),
                             "priceChange24h": (p.get("priceChange") or {}).get("h24"),
                             "marketCap": mc, "marketCapLabel": fmt_usd(mc), "volume24h": vol, "liquidity": liq}
        for t in sorted(extra.values(), key=lambda t: t["volume24h"], reverse=True):
            if len(out) >= count:
                break
            if t["address"] not in seen:
                seen.add(t["address"]); out.append(t)
    return out[:count]

def auto_scan(count, helius_key=None):
    key = "auto:%d" % count + ":h=" + key_tag(helius_key)
    def load():
        start = time.time()
        cands = auto_candidates(count)
        if len(cands) < 2:
            return {"ok": False, "error": "Couldn't load enough live Solana runners right now. Try again in a minute.", "results": []}
        deadline = time.time() + (16.0 if helius_key else 14.0)
        addresses = [c["address"] for c in cands]
        results = [None] * len(addresses)
        with ThreadPoolExecutor(max_workers=6) as ex:
            futs = {ex.submit(scan_token, ca, deadline, helius_key): i for i, ca in enumerate(addresses)}
            for f in as_completed(futs):
                i = futs[f]
                try:
                    results[i] = f.result()
                except Exception:
                    results[i] = ({"ca": addresses[i], "symbol": addresses[i][:4], "found": False}, {}, ["scan failed"], 0)
        n = len(addresses)
        tokens, per = [], []
        for i, (info, wallets, notes, nrows) in enumerate(results):
            c = cands[i]
            tokens.append({"ca": addresses[i], "symbol": info.get("symbol") or c.get("symbol"), "name": info.get("name") or c.get("name"),
                           "logo": info.get("logo") or c.get("logo"), "marketCapLabel": info.get("marketCapLabel") or c.get("marketCapLabel"),
                           "priceChange24h": c.get("priceChange24h")})
            per.append({"ca": addresses[i], "symbol": tokens[-1]["symbol"], "wallets": len(wallets), "events": nrows, "notes": notes})
        agg = {}
        for i, (_, wallets, _, _) in enumerate(results):
            for w, e in wallets.items():
                agg.setdefault(w, []).append({"i": i, "symbol": tokens[i].get("symbol"), "buys": e["buys"], "sells": e["sells"], "holder": e["holder"], "early": e.get("early", False), "usd": round(e["usd"], 2), "first": e["first"]})
        out = []
        for w, hits in agg.items():
            k = len(hits)
            if k < 2:
                continue
            buys = sum(h["buys"] for h in hits)
            usd = sum(h["usd"] for h in hits)
            held = sum(1 for h in hits if h["holder"])
            early = sum(1 for h in hits if h.get("early"))
            score = k * 100 + min(buys, 10) * 3 + held * 8 + early * 25 + min(usd / 1000.0, 20)
            out.append({"wallet": w, "overlap": k, "total": n, "full": k == n, "tokens": [h["symbol"] for h in hits],
                        "buys": buys, "sells": sum(h["sells"] for h in hits), "holderOn": held, "earlyOn": early,
                        "usd": round(usd, 2), "score": round(score, 1), "hits": hits})
        out.sort(key=lambda x: (-x["overlap"], -x["score"]))
        counts = {"%d/%d" % (k, n): sum(1 for x in out if x["overlap"] == k) for k in range(2, n + 1)}
        return {"ok": True, "auto": True, "tokens": tokens, "perToken": per, "counts": counts,
                "fullCount": sum(1 for x in out if x["full"]), "walletsScanned": len(agg),
                "results": out[:100], "elapsedMs": int((time.time() - start) * 1000),
                "heliusActive": bool(helius_key),
                "source": "DexScreener + GeckoTerminal trades + " + ("Helius (early launch buyers + top holders)" if helius_key else "public Solana RPC")}
    return cached(key, 90, load)

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=PUBLIC, **kw)

    def log_message(self, fmt, *args):
        sys.stderr.write("[overlap] " + (fmt % args) + "\n")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Helius-Key")
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/api/runners":
            try:
                return self.send_json({"ok": True, "tokens": runners()})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e), "tokens": []}, 200)
        if u.path == "/api/top-24h":
            try:
                return self.send_json({"ok": True, "tokens": top_24h()})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e), "tokens": []}, 200)
        if u.path == "/api/token":
            ca = (parse_qs(u.query).get("ca") or [""])[0].strip()
            if not is_ca(ca):
                return self.send_json({"ok": False, "error": "Invalid Solana address"}, 400)
            try:
                return self.send_json({"ok": True, "token": token_info(ca)})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)}, 200)
        if u.path.startswith("/api/"):
            return self.send_json({"ok": False, "error": "Not found"}, 404)
        if u.path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/api/auto-scan":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode() or "{}") if n else {}
            except Exception:
                body = {}
            try:
                count = int(body.get("count", 8))
            except Exception:
                count = 8
            count = max(4, min(10, count))
            try:
                return self.send_json(auto_scan(count, resolve_helius_key(self.headers.get("X-Helius-Key"))))
            except Exception as e:
                return self.send_json({"ok": False, "error": "Auto scan failed: " + str(e), "results": []}, 200)
        if u.path != "/api/overlap":
            return self.send_json({"ok": False, "error": "Not found"}, 404)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n).decode() or "{}")
        except Exception:
            return self.send_json({"ok": False, "error": "Bad JSON"}, 400)
        addrs, seen = [], set()
        for a in body.get("addresses") or []:
            a = str(a).strip()
            if a and a not in seen:
                seen.add(a); addrs.append(a)
        bad = [a for a in addrs if not is_ca(a)]
        if bad:
            return self.send_json({"ok": False, "error": "Not a valid Solana address: " + bad[0][:60]}, 400)
        if not 2 <= len(addrs) <= 4:
            return self.send_json({"ok": False, "error": "Paste 2 to 4 different token addresses"}, 400)
        try:
            return self.send_json(overlap(addrs, resolve_helius_key(self.headers.get("X-Helius-Key"))))
        except Exception as e:
            return self.send_json({"ok": False, "error": "Scan failed: " + str(e), "results": []}, 200)

def main():
    os.chdir(ROOT)
    try:
        srv = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError:
        print(f"Port {PORT} is already in use. Overlap may already be running: open http://localhost:{PORT}")
        print("Or start it on another port:  python3 server.py 8788")
        sys.exit(1)
    srv.daemon_threads = True
    print(f"Overlap is running at http://localhost:{PORT}")
    print("Leave this window open while you use Overlap. Press Ctrl+C or close it to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")

if __name__ == "__main__":
    main()
