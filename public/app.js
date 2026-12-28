(() => {
  const $ = (s) => document.querySelector(s);
  const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const STATIC = location.protocol === "file:";
  const inputsEl = $("#inputs");
  let count = 2;
  let data = null;
  const tokenCache = {};

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (t.hidden = true), 1400);
  }
  function status(msg, err) {
    const s = $("#status");
    s.textContent = msg || "";
    s.classList.toggle("err", !!err);
  }
  function short(a) { return a.slice(0, 4) + "…" + a.slice(-4); }
  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (e) {}
    ta.remove();
    return ok;
  }

  // Read an API response safely. An empty body (e.g. a 404 from a host without the scanning backend)
  // or a non-JSON body (e.g. an HTML error page) becomes a readable message instead of
  // "Unexpected end of JSON input".
  async function readJson(r, what) {
    let text = "";
    try { text = await r.text(); } catch (e) { text = ""; }
    let d = null;
    if (text && text.trim()) {
      try { d = JSON.parse(text); } catch (e) { d = null; }
    }
    if (!d || typeof d !== "object") {
      let msg;
      if (r.status === 404) msg = what + " isn't available on this server (the scanning backend isn't running here). If this is useoverlap.xyz, the Cloudflare Worker version still needs to be deployed.";
      else if (r.status === 429) msg = "Too many scans right now. Wait a few seconds and try again.";
      else if (r.status >= 500) msg = what + " failed on the server (HTTP " + r.status + "). Try again in a minute.";
      else if (!text.trim()) msg = what + " got an empty response from the server (HTTP " + r.status + "). Try again in a moment.";
      else msg = what + " got an unexpected response from the server (HTTP " + r.status + "). Try again in a moment.";
      throw new Error(msg);
    }
    return d;
  }

  function renderInputs() {
    const prev = [...inputsEl.querySelectorAll("input")].map((i) => i.value);
    inputsEl.innerHTML = "";
    for (let i = 0; i < count; i++) {
      const row = document.createElement("div");
      row.className = "inp" + (count > 2 ? " can-remove" : "");
      row.innerHTML = '<span class="num">' + (i + 1) + '</span><input spellcheck="false" autocomplete="off" placeholder="Solana token CA #' + (i + 1) + '" value="' + esc(prev[i] || "") + '"><span class="tok" data-tok="' + i + '"></span><button class="rm" title="Remove" aria-label="Remove token"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button>';
      inputsEl.appendChild(row);
    }
    $("#addBtn").disabled = count >= 4;
    inputsEl.querySelectorAll("input").forEach((inp, i) => {
      let timer;
      const go = () => { clearTimeout(timer); timer = setTimeout(() => resolveToken(i), 350); };
      inp.addEventListener("input", go);
      inp.addEventListener("paste", () => setTimeout(go, 0));
      if (inp.value) resolveToken(i);
    });
    inputsEl.querySelectorAll(".rm").forEach((b, i) => b.addEventListener("click", () => {
      const vals = [...inputsEl.querySelectorAll("input")].map((x) => x.value);
      vals.splice(i, 1);
      count = Math.max(2, count - 1);
      renderInputs();
      inputsEl.querySelectorAll("input").forEach((x, j) => { x.value = vals[j] || ""; if (x.value) resolveToken(j); });
    }));
  }

  function values() { return [...inputsEl.querySelectorAll("input")].map((i) => i.value.trim()); }

  function setPill(i, html, bad) {
    const el = inputsEl.querySelector('[data-tok="' + i + '"]');
    if (!el) return;
    el.innerHTML = html;
    el.classList.toggle("bad", !!bad);
  }

  async function fetchToken(ca) {
    if (tokenCache[ca]) return tokenCache[ca];
    let tok = null;
    if (!STATIC) {
      try {
        const r = await fetch("/api/token?ca=" + encodeURIComponent(ca));
        const d = await r.json();
        if (d.token) tok = d.token;
      } catch (e) {}
    }
    if (!tok) {
      const r = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + ca);
      const d = await r.json();
      const pairs = (d.pairs || []).filter((p) => p.chainId === "solana").sort((a, b) => ((b.liquidity || {}).usd || 0) - ((a.liquidity || {}).usd || 0));
      if (pairs[0]) {
        const p = pairs[0];
        const mc = p.marketCap || p.fdv;
        tok = { ca, symbol: (p.baseToken || {}).symbol, name: (p.baseToken || {}).name, logo: (p.info || {}).imageUrl, marketCap: mc, marketCapLabel: fmtUsd(mc), found: true };
      } else tok = { ca, found: false };
    }
    tokenCache[ca] = tok;
    return tok;
  }
  function fmtUsd(n) {
    n = Number(n);
    if (!isFinite(n) || !n) return "";
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
    return "$" + n.toFixed(0);
  }

  async function resolveToken(i) {
    const ca = values()[i];
    if (!ca) return setPill(i, "");
    if (!B58.test(ca)) return setPill(i, "invalid address", true);
    setPill(i, "looking up…");
    try {
      const t = await fetchToken(ca);
      if (values()[i] !== ca) return;
      if (!t || !t.found) return setPill(i, "no Solana pair found", true);
      setPill(i, (t.logo ? '<img src="' + esc(t.logo) + '" alt="">' : "") + "<b>$" + esc(t.symbol || "?") + "</b>" + (t.marketCapLabel ? "<span>" + esc(t.marketCapLabel) + "</span>" : ""));
    } catch (e) {
      setPill(i, "lookup failed", true);
    }
  }


  // ---- Top 24h Performers ----
  let top24 = [];
  let picked = [];
  const SKIP = new Set(["SOL","WSOL","USDC","USDT","JUP","JTO","PYTH","BONK","WIF","RAY","JITOSOL","MSOL","BSOL","USD1","USDS","CBBTC","WBTC","ETH","WETH"]);
  async function top24Fallback() {
    const cas = [], seen = new Set();
    const add = (ca) => { if (B58.test(ca || "") && !seen.has(ca)) { seen.add(ca); cas.push(ca); } };
    const g = await Promise.all([
      "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1",
      "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=6h&page=1",
    ].map((u) => fetch(u).then((r) => r.json()).catch(() => ({}))));
    for (const d of g) for (const p of d.data || []) {
      const id = ((((p.relationships || {}).base_token || {}).data || {}).id) || "";
      if (id.startsWith("solana_")) add(id.slice(7));
    }
    const dx = await Promise.all(["https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"].map((u) => fetch(u).then((r) => r.json()).catch(() => [])));
    for (const it of dx.flat()) if (it && it.chainId === "solana") add(it.tokenAddress);
    const best = {};
    for (let i = 0; i < Math.min(cas.length, 90); i += 30) {
      const d = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + cas.slice(i, i + 30).join(",")).then((r) => r.json()).catch(() => ({}));
      for (const p of d.pairs || []) {
        if (p.chainId !== "solana") continue;
        const base = p.baseToken || {}, ca = base.address;
        const liq = +((p.liquidity || {}).usd || 0), vol = +((p.volume || {}).h24 || 0), ch = (p.priceChange || {}).h24;
        if (!seen.has(ca) || ch == null || liq < 10000 || vol < 20000 || SKIP.has((base.symbol || "").toUpperCase())) continue;
        if (best[ca] && best[ca].liquidity >= liq) continue;
        const mc = p.marketCap || p.fdv;
        best[ca] = { address: ca, symbol: base.symbol, name: base.name, logo: (p.info || {}).imageUrl, priceChange24h: +ch, marketCap: mc, marketCapLabel: fmtUsd(mc), volume24h: vol, liquidity: liq };
      }
    }
    return Object.values(best).sort((a, b) => b.priceChange24h - a.priceChange24h).slice(0, 10);
  }
  function gainLabel(n) {
    n = Number(n) || 0;
    const a = Math.abs(n);
    const t = a >= 1000 ? (a / 1000).toFixed(1) + "K" : a >= 100 ? a.toFixed(0) : a.toFixed(1);
    return (n >= 0 ? "+" : "-") + t + "%";
  }
  function renderTop24() {
    const grid = $("#top24Grid");
    if (!top24.length) { grid.innerHTML = '<span class="muted">Couldn\'t load top 24h performers right now. Try Refresh 24h.</span>'; return; }
    const sel = new Set(picked);
    grid.innerHTML = top24.map((t, ti) => '<button class="coin' + (sel.has(t.address) ? " on" : "") + '" data-ca="' + esc(t.address) + '" title="' + esc(t.name || "") + '">' +
      '<span class="rank">' + String(ti + 1).padStart(2, "0") + '</span>' +
      (t.logo ? '<img src="' + esc(t.logo) + '" alt="" loading="lazy">' : '<span class="ph"></span>') +
      '<span class="meta"><span class="sym">$' + esc(t.symbol || "?") + '</span><span class="mc">' + esc(t.marketCapLabel || fmtUsd(t.marketCap) || "") + '</span></span>' +
      '<span class="gain' + (t.priceChange24h < 0 ? " neg" : "") + '"><svg viewBox="0 0 10 10" aria-hidden="true"><path d="' + (t.priceChange24h < 0 ? "M2 3.5 5 6.5 8 3.5" : "M2 6.5 5 3.5 8 6.5") + '"/></svg>' + gainLabel(t.priceChange24h) + '</span><span class="check" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2.8 6.2 5 8.4 9.2 3.8"/></svg></span></button>').join("");
  }
  async function loadTop24() {
    $("#top24Grid").innerHTML = '<span class="muted">Loading top 24h performers…</span>';
    top24 = [];
    if (!STATIC) {
      try { const d = await (await fetch("/api/top-24h")).json(); top24 = d.tokens || []; } catch (e) {}
    }
    if (!top24.length) { try { top24 = await top24Fallback(); } catch (e) {} }
    renderTop24();
    updateTopBtn();
  }
  function setValues(list) {
    count = Math.min(4, Math.max(2, list.length));
    renderInputs();
    inputsEl.querySelectorAll("input").forEach((x, j) => { x.value = list[j] || ""; if (x.value) resolveToken(j); });
    renderTop24();
  }
  function updateTopBtn() {
    const b = $("#top3Btn");
    ($("#top3Label") || b).textContent = picked.length >= 2 ? "Scan selected (" + picked.length + ")" : "Scan top 3";
    $("#pickedNote").textContent = picked.length + " coin" + (picked.length === 1 ? "" : "s") + " selected" + (picked.length === 1 ? " · pick at least one more" : "");
  }
  function toggleCoin(ca) {
    const cur = picked.slice();
    if (cur.includes(ca)) picked = cur.filter((c) => c !== ca);
    else if (cur.length >= 4) return status("You can compare up to 4 coins. Deselect one first.", true);
    else picked = cur.concat([ca]);
    renderTop24();
    updateTopBtn();
    status(picked.length < 2 ? "Pick at least " + (2 - picked.length) + " more coin" + (picked.length === 1 ? "" : "s") + "." : picked.length + " coins selected. Hit Scan selected (" + picked.length + ").");
  }
  async function scanTop() {
    if (picked.length >= 2) {
      return scan(picked.slice());
    }
    if (top24.length < 3) await loadTop24();
    if (top24.length < 2) return status("Top 24h performers aren't available right now.", true);
    picked = top24.slice(0, 3).map((t) => t.address);
    renderTop24();
    updateTopBtn();
    return scan(picked.slice());
  }
  function switchTab(which) {
    for (const [name, pane, tab] of [["manual", "#paneManual", "#tabManual"], ["top", "#paneTop", "#tabTop"], ["auto", "#paneAuto", "#tabAuto"]]) {
      const on = which === name;
      $(pane).hidden = !on;
      $(tab).classList.toggle("on", on);
      $(tab).setAttribute("aria-selected", String(on));
    }
  }

  let autoCount = 8;
  async function runAuto() {
    if (STATIC) return status("Auto Scan needs the local server. Double-click Start Overlap.command.", true);
    const btn = $("#autoBtn");
    btn.disabled = true;
    $("#progress").hidden = false;
    const t0 = Date.now();
    const tick = setInterval(() => status("Auto scanning " + autoCount + " live Solana runners… " + ((Date.now() - t0) / 1000).toFixed(1) + "s"), 200);
    try {
      const r = await fetch("/api/auto-scan", { method: "POST", headers: apiHeaders(), body: JSON.stringify({ count: autoCount }) });
      const d = await readJson(r, "Auto scan");
      if (!d.ok) throw new Error(d.error || "Auto scan failed");
      show(d);
      status("Auto scan done in " + ((d.elapsedMs || Date.now() - t0) / 1000).toFixed(1) + "s · swept " + d.tokens.length + " coins · " + d.results.length + " repeat wallet" + (d.results.length === 1 ? "" : "s") + ".");
    } catch (e) {
      status(e instanceof TypeError ? "Couldn't reach the scan server. Check your connection and try again." : (e.message || "Auto scan failed"), true);
    } finally {
      clearInterval(tick);
      btn.disabled = false;
      $("#progress").hidden = true;
    }
  }

  function fill(tokens) {
    count = Math.min(4, Math.max(2, tokens.length));
    renderInputs();
    const ins = inputsEl.querySelectorAll("input");
    tokens.slice(0, 4).forEach((t, i) => { ins[i].value = typeof t === "string" ? t : t.ca; resolveToken(i); });
  }

  async function loadRunners() {
    status("Loading live Solana runners…");
    let tokens = [];
    if (!STATIC) {
      try { const d = await (await fetch("/api/runners")).json(); tokens = d.tokens || []; } catch (e) {}
    }
    if (tokens.length < 2) {
      try {
        const lists = await Promise.all(["https://api.dexscreener.com/token-boosts/top/v1", "https://api.dexscreener.com/token-profiles/latest/v1"].map((u) => fetch(u).then((r) => r.json()).catch(() => [])));
        const seen = new Set();
        for (const it of lists.flat()) {
          if (it && it.chainId === "solana" && B58.test(it.tokenAddress || "") && !seen.has(it.tokenAddress)) { seen.add(it.tokenAddress); tokens.push(it.tokenAddress); }
        }
        tokens = tokens.slice(0, 3);
      } catch (e) {}
    }
    if (tokens.length < 2) return status("Couldn't load live runners right now. Paste CAs instead.", true);
    fill(tokens);
    status("Loaded " + Math.min(tokens.length, 4) + " live runners. Hit Scan overlap.");
  }

  async function scan(explicitAddrs) {
    const addrs = (Array.isArray(explicitAddrs) ? explicitAddrs : values()).filter(Boolean);
    const uniq = [...new Set(addrs)];
    if (uniq.length < 2) return status("Paste at least 2 token CAs.", true);
    if (uniq.length > 4) return status("Max 4 token CAs.", true);
    const bad = uniq.find((a) => !B58.test(a));
    if (bad) return status("Not a valid Solana address: " + bad.slice(0, 20), true);
    if (STATIC) return status("Live scans need the local server. Double-click Start Overlap.command.", true);
    const btn = $("#scanBtn");
    btn.disabled = true;
    $("#progress").hidden = false;
    const t0 = Date.now();
    const tick = setInterval(() => status("Scanning recent buyers and top holders… " + ((Date.now() - t0) / 1000).toFixed(1) + "s"), 200);
    status("Scanning recent buyers and top holders…");
    try {
      const r = await fetch("/api/overlap", { method: "POST", headers: apiHeaders(), body: JSON.stringify({ addresses: uniq }) });
      const d = await readJson(r, "Scan");
      if (!d.ok) throw new Error(d.error || "Scan failed");
      show(d);
      status("Done in " + ((d.elapsedMs || Date.now() - t0) / 1000).toFixed(1) + "s · " + d.results.length + " overlapping wallet" + (d.results.length === 1 ? "" : "s") + ".");
    } catch (e) {
      status(e instanceof TypeError ? "Couldn't reach the scan server. Check your connection and try again." : (e.message || "Scan failed"), true);
    } finally {
      clearInterval(tick);
      btn.disabled = false;
      $("#progress").hidden = true;
    }
  }

  const COLS = ["#4cc38a", "#e4e4e7", "#8e95a3", "#2f9e6c"];
  function vennSvg(tokens, counts, n) {
    const cols = COLS;
    const R = 64;
    const pos = n === 2 ? [[128, 110], [192, 110]] : n === 3 ? [[128, 96], [192, 96], [160, 150]] : [[126, 88], [194, 88], [126, 146], [194, 146]];
    let s = '<svg viewBox="0 0 320 236" role="img" aria-label="Overlap diagram"><defs>';
    pos.forEach((p, i) => {
      s += '<radialGradient id="vg' + i + '" cx="50%" cy="38%" r="70%"><stop offset="0" stop-color="' + cols[i] + '" stop-opacity=".22"/><stop offset="1" stop-color="' + cols[i] + '" stop-opacity=".04"/></radialGradient>';
      s += '<clipPath id="vc' + i + '"><circle cx="' + p[0] + '" cy="' + p[1] + '" r="' + R + '"/></clipPath>';
    });
    s += '<radialGradient id="vcore" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#4cc38a" stop-opacity=".55"/><stop offset="1" stop-color="#4cc38a" stop-opacity=".12"/></radialGradient>';
    s += '<pattern id="vdots" width="10" height="10" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".7" fill="rgba(255,255,255,.09)"/></pattern></defs>';
    s += '<rect x="0" y="0" width="320" height="236" fill="url(#vdots)"/>';
    s += '<g stroke="rgba(255,255,255,.07)" fill="none"><circle cx="160" cy="118" r="108" stroke-dasharray="2 5"/></g>';
    pos.forEach(([x, y], i) => {
      s += '<circle cx="' + x + '" cy="' + y + '" r="' + R + '" fill="url(#vg' + i + ')"/>';
    });
    // shared core: intersection of all circles
    let core = '<rect x="0" y="0" width="320" height="236" fill="url(#vcore)"/>';
    for (let i = pos.length - 1; i >= 0; i--) core = '<g clip-path="url(#vc' + i + ')">' + core + "</g>";
    s += core;
    pos.forEach(([x, y], i) => {
      s += '<circle cx="' + x + '" cy="' + y + '" r="' + R + '" fill="none" stroke="' + cols[i] + '" stroke-opacity=".85" stroke-width="1.4"/>';
      s += '<circle cx="' + x + '" cy="' + y + '" r="' + (R - 5) + '" fill="none" stroke="' + cols[i] + '" stroke-opacity=".16" stroke-width="1" stroke-dasharray="1.5 3.5"/>';
    });
    const cx = pos.reduce((a, p) => a + p[0], 0) / pos.length, cy = pos.reduce((a, p) => a + p[1], 0) / pos.length;
    s += '<circle cx="' + cx + '" cy="' + cy + '" r="9" fill="none" stroke="#4cc38a" stroke-opacity=".5"/><circle cx="' + cx + '" cy="' + cy + '" r="3.2" fill="#e9fff4"/>';
    const lab = n === 2 ? [[70, 22], [250, 22]] : n === 3 ? [[62, 20], [258, 20], [160, 228]] : [[56, 16], [264, 16], [56, 226], [264, 226]];
    tokens.forEach((t, i) => {
      const [x, y] = lab[i] || [160, 20];
      const txt = "$" + String(t.symbol || "?").replace(/^\$+/, "").slice(0, 10);
      const w = Math.max(40, txt.length * 7.4 + 22);
      s += '<g transform="translate(' + (x - w / 2) + "," + (y - 11) + ')"><rect width="' + w + '" height="20" rx="10" fill="#111214" stroke="' + cols[i] + '" stroke-opacity=".45"/><circle cx="10" cy="10" r="3" fill="' + cols[i] + '"/>';
      s += '<text x="' + (w / 2 + 5) + '" y="14" fill="#e8e8ec" font-size="11" font-weight="500" font-family="Geist Mono,ui-monospace,Menlo,monospace" text-anchor="middle">' + esc(txt) + "</text></g>";
    });
    return s + "</svg>";
  }

  function identicon(addr) {
    let h = 2166136261;
    for (let i = 0; i < addr.length; i++) { h ^= addr.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    let s = '<svg class="idc" viewBox="0 0 10 10" aria-hidden="true">';
    for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
      const bit = (h >>> ((y * 3 + x) % 31)) & 1;
      if (!bit) continue;
      const o = ((h >>> ((y + x) % 29)) & 3) === 0 ? 1 : 0.55;
      for (const xx of x === 2 ? [2] : [x, 4 - x]) s += '<rect x="' + (xx * 2) + '" y="' + (y * 2) + '" width="2" height="2" fill="' + (o === 1 ? "#4cc38a" : "#a7aab3") + '" fill-opacity="' + (o === 1 ? ".95" : ".55") + '"/>';
    }
    return s + "</svg>";
  }
  function meter(k, n) {
    let s = '<span class="meter" aria-hidden="true">';
    for (let i = 0; i < Math.min(n, 10); i++) s += '<i' + (i < k ? ' class="f"' : "") + "></i>";
    return s + "</span>";
  }
  const ICON_COPY = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8"/><path d="M10.5 3.2V3a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.3"/></svg>';
  const ICON_EXT = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3h4.5v4.5M9 3 3.5 8.5"/></svg>';

  function show(d) {
    data = d;
    $("#results").hidden = false;
    const n = d.tokens.length;
    const syms = d.tokens.map((t) => t.symbol);
    const isAuto = !!d.auto || n > 4;
    $("#venn").hidden = isAuto;
    $(".summary").classList.toggle("no-venn", isAuto);
    if (!isAuto) $("#venn").innerHTML = vennSvg(d.tokens, d.counts || {}, n);
    const res = d.results || [];
    const total = res.length;
    const counts = d.counts || {};
    let stats;
    if (isAuto) {
      stats = '<div class="headline' + (total ? "" : " zero") + '">' + (total ? "<b>" + total + "</b><span>repeat wallet" + (total === 1 ? "" : "s") + " found across&nbsp;" + n + "&nbsp;coins</span>" : "<span>No wallets bought 2+ of the " + n + " coins swept</span>") + "</div>";
      stats += '<div class="swept"><span class="muted">Coins swept:</span>' + d.tokens.map((t) => '<span class="tpill">$' + esc(t.symbol || "?") + "</span>").join("") + "</div>";
      stats += '<ul class="breakdown">';
      const atLeast = (k) => res.filter((r) => r.overlap >= k).length;
      if (n > 4) {
        const c = atLeast(4);
        stats += "<li><span class=\"dot full\"></span><b>" + c + "</b> wallet" + (c === 1 ? "" : "s") + " hit 4+ coins</li>";
      }
      for (const k of [3, 2]) {
        if (k > n) continue;
        const c = counts[k + "/" + n] || 0;
        stats += "<li><span class=\"dot" + (k === n ? " full" : "") + "\"></span><b>" + c + "</b> wallet" + (c === 1 ? "" : "s") + " hit " + k + " coins</li>";
      }
      stats += "</ul>";
    } else {
    stats = '<div class="headline' + (total ? "" : " zero") + '">' + (total ? "<b>" + total + "</b><span>overlapping wallet" + (total === 1 ? "" : "s") + " found</span>" : "<span>No wallets bought 2+ of these coins</span>") + "</div>";
    stats += '<ul class="breakdown">';
    for (let k = n; k >= 2; k--) {
      const c = counts[k + "/" + n] || 0;
      stats += "<li><span class=\"dot " + (k === n ? "full" : "") + "\"></span><b>" + c + "</b> wallet" + (c === 1 ? "" : "s") + " bought " + (k === n ? "all " + n : k + " of " + n) + " tokens</li>";
    }
    stats += "</ul>";
    }
    $("#stats").innerHTML = stats;
    const lis = [...document.querySelectorAll("#stats .breakdown li")];
    const vals = lis.map((li) => +((li.querySelector("b") || {}).textContent || 0));
    const mx = Math.max(1, ...vals);
    lis.forEach((li, i) => { const bar = document.createElement("span"); bar.className = "bar"; bar.innerHTML = "<i style=\"width:" + (vals[i] ? Math.max(4, (vals[i] / mx) * 100) : 0) + "%\"></i>"; li.appendChild(bar); });
    const tb = $("#tbody");
    tb.innerHTML = (d.results || []).map((r, i) => {
      const act = [];
      if (r.buys) act.push(r.buys + " buys");
      if (r.sells) act.push(r.sells + " sells");
      if (r.holderOn) act.push("top holder on " + r.holderOn);
      if (r.usd) act.push("$" + Math.round(r.usd).toLocaleString());
      const tags = (r.earlyOn > 0 ? '<span class="tag early">Early' + (r.earlyOn > 1 ? " (" + r.earlyOn + ")" : "") + "</span>" : "") + (r.holderOn > 0 ? '<span class="tag">Holder</span>' : "");
      return "<tr>" +
        '<td class="mono idx">' + String(i + 1).padStart(2, "0") + "</td>" +
        '<td><div class="w">' + identicon(r.wallet) + '<span class="mono" title="' + esc(r.wallet) + '">' + short(r.wallet) + '</span><button class="copy" data-copy="' + esc(r.wallet) + '" title="Copy wallet" aria-label="Copy wallet">' + ICON_COPY + '</button></div></td>' +
        '<td><div class="ov"><span class="badge' + (r.full ? " full" : "") + '">' + r.overlap + " of " + r.total + "</span>" + meter(r.overlap, r.total) + "</div></td>" +
        '<td><div class="chips">' + r.tokens.map((t) => { const i = syms.indexOf(t); return '<span class="tpill" style="--c:' + COLS[(i < 0 ? 0 : i) % COLS.length] + '">$' + esc(t) + "</span>"; }).join("") + "</div></td>" +
        '<td class="mono"><div class="act">' + tags + "<span>" + esc(act.join(" · ") || "seen") + "</span></div></td>" +
        '<td class="links"><a target="_blank" rel="noopener" href="https://solscan.io/account/' + esc(r.wallet) + '">Solscan' + ICON_EXT + '</a><a target="_blank" rel="noopener" href="https://gmgn.ai/sol/address/' + esc(r.wallet) + '">GMGN' + ICON_EXT + '</a></td>' +
        "</tr>";
    }).join("");
    $("#empty").hidden = (d.results || []).length > 0;
    $("#sourceNote").textContent = "Source: " + (d.source || "") + ". Public APIs only show recent trades and top holders, so overlap is a strong signal, not a full history.";
    $("#results").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  $("#tbody").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-copy]");
    if (b && (await copyText(b.dataset.copy))) toast("Wallet copied");
  });
  function apiHeaders() { return { "Content-Type": "application/json" }; }
  try { localStorage.removeItem("overlap_helius_key"); } catch (e) {}

  $("#caPill").addEventListener("click", async () => { if (await copyText("CA: Coming soon")) toast("Copied!"); });
  $("#addBtn").addEventListener("click", () => { if (count < 4) { count++; renderInputs(); } });
  $("#runnersBtn").addEventListener("click", loadRunners);
  $("#refresh24Btn").addEventListener("click", loadTop24);
  $("#top3Btn").addEventListener("click", scanTop);
  $("#tabManual").addEventListener("click", () => switchTab("manual"));
  $("#tabTop").addEventListener("click", () => switchTab("top"));
  $("#tabAuto").addEventListener("click", () => switchTab("auto"));
  $("#autoBtn").addEventListener("click", runAuto);
  $("#autoCount").addEventListener("click", (e) => {
    const b = e.target.closest(".seg-btn");
    if (!b) return;
    autoCount = +b.dataset.count;
    document.querySelectorAll("#autoCount .seg-btn").forEach((x) => x.classList.toggle("on", x === b));
  });
  $("#top24Grid").addEventListener("click", (e) => { const b = e.target.closest(".coin"); if (b) toggleCoin(b.dataset.ca); });
  loadTop24();
  $("#scanBtn").addEventListener("click", scan);
  renderInputs();

  // ---- Hero visual: overlapping circles + wallet network (decorative) ----
  function heroArt() {
    const el = document.getElementById("heroArt");
    if (!el) return;
    const C = [300, 320], R = 122, D = 64;
    const ang = [-90, 150, 30].map((a) => a * Math.PI / 180);
    const cs = ang.map((a) => [C[0] + Math.cos(a) * D, C[1] + Math.sin(a) * D]);
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const f = (n) => Math.round(n * 10) / 10;
    let s = '<svg viewBox="0 0 600 640" xmlns="http://www.w3.org/2000/svg"><defs>' +
      '<radialGradient id="hGlow" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#4cc38a" stop-opacity=".16"/><stop offset=".45" stop-color="#4cc38a" stop-opacity=".05"/><stop offset="1" stop-color="#4cc38a" stop-opacity="0"/></radialGradient>' +
      '<radialGradient id="hCore" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#6fe0a8" stop-opacity=".5"/><stop offset="1" stop-color="#4cc38a" stop-opacity=".14"/></radialGradient>' +
      '<radialGradient id="hFill0" cx="50%" cy="30%" r="75%"><stop offset="0" stop-color="#ffffff" stop-opacity=".05"/><stop offset="1" stop-color="#ffffff" stop-opacity=".01"/></radialGradient>' +
      '<radialGradient id="hFill2" cx="50%" cy="30%" r="75%"><stop offset="0" stop-color="#4cc38a" stop-opacity=".09"/><stop offset="1" stop-color="#4cc38a" stop-opacity=".015"/></radialGradient>' +
      '<linearGradient id="hS0" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".7"/><stop offset="1" stop-color="#fff" stop-opacity=".12"/></linearGradient>' +
      '<linearGradient id="hS1" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity=".45"/><stop offset="1" stop-color="#fff" stop-opacity=".08"/></linearGradient>' +
      '<linearGradient id="hS2" x1="1" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4cc38a" stop-opacity=".95"/><stop offset="1" stop-color="#4cc38a" stop-opacity=".15"/></linearGradient>' +
      '<radialGradient id="hFade" gradientUnits="userSpaceOnUse" cx="300" cy="320" r="330"><stop offset=".72" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient>' +
      '<mask id="hMask"><rect width="600" height="640" fill="url(#hFade)"/></mask>' +
      '<filter id="hBlur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter>';
    cs.forEach((c, i) => { s += '<clipPath id="hc' + i + '"><circle cx="' + f(c[0]) + '" cy="' + f(c[1]) + '" r="' + R + '"/></clipPath>'; });
    s += '</defs>';
    s += '<circle cx="300" cy="320" r="300" fill="url(#hGlow)"/>';
    // instrument rings + ticks
    s += '<g mask="url(#hMask)"><g class="ha-spin">';
    s += '<circle cx="300" cy="320" r="292" fill="none" stroke="rgba(255,255,255,.07)"/>';
    s += '<circle cx="300" cy="320" r="258" fill="none" stroke="rgba(255,255,255,.06)" stroke-dasharray="1 7"/>';
    s += '<circle cx="300" cy="320" r="214" fill="none" stroke="rgba(255,255,255,.05)"/>';
    let ticks = "";
    for (let i = 0; i < 144; i++) {
      const a = i / 144 * Math.PI * 2, big = i % 12 === 0, mid = i % 4 === 0;
      const r1 = 292, r2 = 292 - (big ? 12 : mid ? 6 : 3);
      ticks += "M" + f(300 + Math.cos(a) * r1) + " " + f(320 + Math.sin(a) * r1) + "L" + f(300 + Math.cos(a) * r2) + " " + f(320 + Math.sin(a) * r2);
    }
    s += '<path d="' + ticks + '" stroke="rgba(255,255,255,.16)" stroke-width="1"/>';
    s += '<path d="M300 20 v14 M300 606 v14 M0 320 h14 M586 320 h14" stroke="rgba(76,195,138,.55)" stroke-width="1.2"/>';
    s += '<circle cx="' + f(300 + Math.cos(-0.6) * 258) + '" cy="' + f(320 + Math.sin(-0.6) * 258) + '" r="2.4" fill="#4cc38a"/>';
    s += '</g>';
    s += '<path d="M0 320H600M300 0V640" stroke="rgba(255,255,255,.045)" stroke-dasharray="2 6"/>';
    s += '</g>';
    // network nodes
    const nodes = [];
    for (let i = 0; i < 70; i++) {
      const a = rnd() * Math.PI * 2, r = 40 + Math.pow(rnd(), 0.8) * 230;
      const p = [C[0] + Math.cos(a) * r, C[1] + Math.sin(a) * r];
      const inside = cs.filter((c) => Math.hypot(p[0] - c[0], p[1] - c[1]) < R - 4).length;
      nodes.push({ p, inside, sz: 0.9 + rnd() * 1.6, tw: rnd() });
    }
    let links = "";
    nodes.forEach((n, i) => {
      const near = nodes.map((m, j) => [j, Math.hypot(m.p[0] - n.p[0], m.p[1] - n.p[1])]).filter((x) => x[0] !== i).sort((a, b) => a[1] - b[1]).slice(0, 2);
      for (const [j, d] of near) if (j > i && d < 80) links += "M" + f(n.p[0]) + " " + f(n.p[1]) + "L" + f(nodes[j].p[0]) + " " + f(nodes[j].p[1]);
    });
    s += '<path d="' + links + '" stroke="rgba(255,255,255,.07)" stroke-width=".8" fill="none"/>';
    let spokes = "";
    nodes.forEach((n) => { if (n.inside >= 2) spokes += "M" + f(n.p[0]) + " " + f(n.p[1]) + "L300 320"; });
    s += '<path d="' + spokes + '" stroke="rgba(76,195,138,.16)" stroke-width=".8" fill="none"/>';
    // circles
    const fills = ["url(#hFill0)", "url(#hFill0)", "url(#hFill2)"];
    cs.forEach((c, i) => { s += '<circle cx="' + f(c[0]) + '" cy="' + f(c[1]) + '" r="' + R + '" fill="' + fills[i] + '"/>'; });
    // pairwise lens tint
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]]) s += '<g clip-path="url(#hc' + a + ')"><circle cx="' + f(cs[b][0]) + '" cy="' + f(cs[b][1]) + '" r="' + R + '" fill="rgba(255,255,255,.035)"/></g>';
    // triple core + glow
    s += '<g clip-path="url(#hc0)"><g clip-path="url(#hc1)"><g clip-path="url(#hc2)"><rect width="600" height="640" fill="url(#hCore)"/></g></g></g>';
    s += '<circle cx="300" cy="320" r="40" fill="#4cc38a" opacity=".22" filter="url(#hBlur)"/>';
    ["url(#hS0)", "url(#hS1)", "url(#hS2)"].forEach((st, i) => {
      const c = cs[i];
      s += '<circle cx="' + f(c[0]) + '" cy="' + f(c[1]) + '" r="' + R + '" fill="none" stroke="' + st + '" stroke-width="1.4"/>';
      s += '<circle cx="' + f(c[0]) + '" cy="' + f(c[1]) + '" r="' + (R - 9) + '" fill="none" stroke="rgba(255,255,255,.07)" stroke-dasharray="1.5 4.5"/>';
    });
    // token anchors on the outer edge of each circle
    cs.forEach((c, i) => {
      const a = ang[i], ax = C[0] + Math.cos(a) * (D + R), ay = C[1] + Math.sin(a) * (D + R);
      const col = i === 2 ? "#4cc38a" : "#e4e4e7";
      s += '<path id="hp' + i + '" d="M' + f(ax) + " " + f(ay) + 'L300 320" stroke="rgba(255,255,255,.08)" stroke-dasharray="2 4" fill="none"/>';
      s += '<circle cx="' + f(ax) + '" cy="' + f(ay) + '" r="9" fill="#0b0c0e" stroke="' + col + '" stroke-opacity=".55"/><circle cx="' + f(ax) + '" cy="' + f(ay) + '" r="2.6" fill="' + col + '"/>';
      s += '<circle r="1.8" fill="#9ff0c6" class="ha-pulse"><animateMotion dur="' + (4.6 + i * 1.3) + 's" begin="' + (i * 1.1) + 's" repeatCount="indefinite"><mpath href="#hp' + i + '"/></animateMotion></circle>';
    });
    // nodes
    nodes.forEach((n) => {
      const hot = n.inside >= 3, warm = n.inside === 2;
      const col = hot ? "#7ee2b0" : warm ? "#4cc38a" : "#c9ccd3";
      const op = hot ? 1 : warm ? 0.8 : 0.28 + n.tw * 0.3;
      s += '<circle cx="' + f(n.p[0]) + '" cy="' + f(n.p[1]) + '" r="' + f(hot ? n.sz + 0.8 : n.sz) + '" fill="' + col + '" fill-opacity="' + f(op) + '"' + (n.tw > 0.82 ? ' class="ha-tw" style="animation-delay:' + f(n.tw * 6) + 's"' : "") + "/>";
    });
    // hub with wallet glyph
    s += '<circle cx="300" cy="320" r="44" fill="none" stroke="rgba(76,195,138,.35)" stroke-dasharray="1 4" class="ha-ring"/>';
    s += '<circle cx="300" cy="320" r="27" fill="#0b0d0c" stroke="rgba(126,226,176,.7)" stroke-width="1.2"/>';
    s += '<circle cx="300" cy="320" r="27" fill="none" stroke="#4cc38a" stroke-opacity=".5" class="ha-ping"/>';
    s += '<g transform="translate(288 309)" fill="none" stroke="#dff7ea" stroke-width="1.5" stroke-linejoin="round"><path d="M2 6.5h17a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/><path d="M3 6.5 15 2.5l1.4 4"/><path d="M15 12h6v4.5h-6a2.25 2.25 0 0 1 0-4.5z"/></g>';
    s += '</svg>';
    el.innerHTML = s;
  }
  heroArt();
})();
