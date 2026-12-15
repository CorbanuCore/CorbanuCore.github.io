(function () {
  "use strict";

  const page = document.body;
  const slug = page.dataset.marketSlug;
  const marketVersion = page.dataset.marketVersion || "";
  const state = { data: null, range: "6M", rows: [], focusIndex: -1, ratioRows: [], ratioFocusIndex: -1, selectedStructureIndex: 0, distributionCenter: "spot", livePeerRow: null };
  const liveFeed = {
    rawSymbol: "", socket: null, status: "", retry: 0, lastMessageAt: 0,
    reconnectTimer: null, heartbeatTimer: null, staleTimer: null,
    connectTimer: null, snapshotTimer: null, chartTimer: null, destroyed: false,
  };
  const livePeerFeed = { timer: null, stopped: false };
  const NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);

  function text(id, value) {
    const node = $(id);
    if (node) node.textContent = value == null ? "—" : String(value);
  }

  function number(value, digits) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed.toFixed(digits == null ? 2 : digits) : "—";
  }

  function percent(value, digits) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return "—";
    return `${parsed >= 0 ? "+" : ""}${parsed.toFixed(digits == null ? 2 : digits)}%`;
  }

  function candleWidthForRows(rows, x, plotWidth) {
    const countWidth = plotWidth / Math.max(rows.length, 1) * .72;
    const centers = [...new Set(rows.map((row) => Number(x(row.d))).filter(Number.isFinite))].sort((left, right) => left - right);
    let nearestGap = Infinity;
    for (let index = 1; index < centers.length; index += 1) {
      const gap = centers[index] - centers[index - 1];
      if (gap > 0) nearestGap = Math.min(nearestGap, gap);
    }
    const spacingWidth = Number.isFinite(nearestGap) ? nearestGap * .82 : countWidth;
    return Math.max(2.4, Math.min(10, countWidth, spacingWidth));
  }

  function priceDomainForValues(values) {
    const finite = values.map(Number).filter(Number.isFinite);
    if (!finite.length) return { low: 0, high: 1 };
    const observedLow = Math.min(...finite);
    const observedHigh = Math.max(...finite);
    const observedRange = Math.max(observedHigh - observedLow, 0);
    const priceMagnitude = Math.max(Math.abs(observedLow), Math.abs(observedHigh), 1e-8);
    const pad = Math.max(observedRange * .09, priceMagnitude * .015, 1e-8);
    return {
      low: Math.max(0, observedLow - pad),
      high: observedHigh + pad,
    };
  }

  function structureImpliedVolPct(play) {
    const optionLegs = [play && play.put, play && play.call].filter(Boolean);
    const impliedVols = optionLegs.map((leg) => Number(leg.impliedVolPct)).filter(Number.isFinite);
    return impliedVols.length
      ? impliedVols.reduce((total, value) => total + value, 0) / impliedVols.length
      : NaN;
  }

  function livePriceLabel(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return "—";
    const digits = parsed < 1 ? 4 : 2;
    return `$${parsed.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function liveClockLabel(value) {
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hour12: false, timeZone: "UTC",
    }).format(value);
  }

  function setLiveFeedState(status) {
    const labels = {
      connecting: "Connecting", live: "Live", reconnecting: "Reconnecting",
      snapshot: "Snapshot", stale: "Stale", offline: "Offline",
    };
    const module = $("live-perp-module");
    const stateNode = $("live-perp-state");
    const label = labels[status] || labels.offline;
    if (module) module.className = `live-perp is-${status}`;
    if (stateNode) stateNode.textContent = label;
    if (liveFeed.status !== status) {
      const announcer = $("live-perp-announcer");
      if (announcer) announcer.textContent = `Hyperliquid perpetual price feed ${label.toLowerCase()}.`;
    }
    liveFeed.status = status;
  }

  function clearLiveFeedTimer(name) {
    if (!liveFeed[name]) return;
    clearTimeout(liveFeed[name]);
    clearInterval(liveFeed[name]);
    liveFeed[name] = null;
  }

  function clearLiveConnectionTimers() {
    ["heartbeatTimer", "staleTimer", "connectTimer", "snapshotTimer"].forEach(clearLiveFeedTimer);
  }

  function closeLiveSocket() {
    const socket = liveFeed.socket;
    liveFeed.socket = null;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try { socket.close(); } catch (_) { /* Connection is already closed. */ }
  }

  function armLiveFeedStaleTimer() {
    clearLiveFeedTimer("staleTimer");
    liveFeed.staleTimer = setTimeout(() => {
      if (Date.now() - liveFeed.lastMessageAt >= 15000) setLiveFeedState("stale");
    }, 15500);
  }

  function upsertLiveSpotPoint(data, price, now) {
    const rows = data && Array.isArray(data.spot) ? data.spot : [];
    const currentPrice = Number(price);
    const observedAt = now instanceof Date ? now : new Date();
    if (!rows.length || !(currentPrice > 0) || Number.isNaN(observedAt.getTime())) return false;
    const today = observedAt.toISOString().slice(0, 10);
    const last = rows[rows.length - 1];
    if (!last || String(last.d || "") > today) return false;
    const anchorPrice = Number(last.live ? last.liveBasePrice : last.c);
    if (!(anchorPrice > 0) || Math.abs(currentPrice / anchorPrice - 1) > 0.25) return false;
    if (String(last.d) === today) {
      if (!last.live) return false;
      if (Number(last.c) === currentPrice) return false;
      last.c = currentPrice;
      last.r = Number(last.liveBaseReturn) * currentPrice / Number(last.liveBasePrice);
      last.t = observedAt.toISOString();
      return true;
    }
    const baseReturn = Number(last.r);
    if (!(baseReturn > 0)) return false;
    rows.push({
      d: today,
      c: currentPrice,
      r: baseReturn * currentPrice / anchorPrice,
      t: observedAt.toISOString(),
      s: "live_oracle",
      live: true,
      liveBasePrice: anchorPrice,
      liveBaseReturn: baseReturn,
    });
    return true;
  }

  function upsertLivePerpCandle(data, price, now) {
    const rows = data && Array.isArray(data.perp) ? data.perp : [];
    const observedAt = now instanceof Date ? now : new Date();
    const currentPrice = Number(price);
    if (!rows.length || !(currentPrice > 0) || Number.isNaN(observedAt.getTime())) return false;
    const today = observedAt.toISOString().slice(0, 10);
    const last = rows[rows.length - 1];
    if (!last || String(last.d || "") > today) return false;

    let row = last;
    if (String(last.d || "") < today) {
      const basePrice = Number(last.c);
      const baseReturn = Number(last.r);
      if (!(basePrice > 0) || !(baseReturn > 0)) return false;
      row = {
        d: today,
        o: currentPrice,
        h: currentPrice,
        l: currentPrice,
        c: currentPrice,
        r: baseReturn * currentPrice / basePrice,
        f: 0,
        p: "partial",
        s: "live_partial",
        t: observedAt.toISOString(),
        live: true,
        liveBasePrice: basePrice,
        liveBaseReturn: baseReturn,
      };
      rows.push(row);
      data.endDate = today;
      return true;
    }

    if (row.p !== "partial" && !row.live) return false;
    const basePrice = Number(row.liveBasePrice || row.c);
    const baseReturn = Number(row.liveBaseReturn || row.r);
    if (!(basePrice > 0) || !(baseReturn > 0)) return false;
    row.liveBasePrice = basePrice;
    row.liveBaseReturn = baseReturn;
    row.h = Math.max(Number(row.h) || currentPrice, currentPrice);
    row.l = Math.min(Number(row.l) || currentPrice, currentPrice);
    row.c = currentPrice;
    row.r = baseReturn * currentPrice / basePrice;
    row.p = "partial";
    row.s = "live_partial";
    row.t = observedAt.toISOString();
    row.live = true;
    data.endDate = today;
    return true;
  }

  function scheduleLiveChartRender() {
    if (liveFeed.chartTimer) return;
    liveFeed.chartTimer = setTimeout(() => {
      liveFeed.chartTimer = null;
      renderAllCharts();
    }, 750);
  }

  function renderLivePerpContext(context, status) {
    const price = Number(context && (context.midPx || context.markPx));
    if (!Number.isFinite(price) || price <= 0) return false;
    const previous = Number(context && context.prevDayPx);
    const change = Number.isFinite(previous) && previous > 0 ? (price / previous - 1) * 100 : NaN;
    const now = new Date();
    const priceNode = $("live-perp-price");
    const changeNode = $("live-perp-change");
    const timeNode = $("live-perp-time");
    if (priceNode) {
      priceNode.value = String(price);
      priceNode.textContent = livePriceLabel(price);
    }
    if (changeNode) {
      changeNode.textContent = Number.isFinite(change) ? percent(change, 2) : "—";
      changeNode.className = `live-perp-change${Number.isFinite(change) ? (change >= 0 ? " positive" : " negative") : ""}`;
    }
    if (timeNode) {
      timeNode.dateTime = now.toISOString();
      timeNode.textContent = `${liveClockLabel(now)} UTC`;
    }
    liveFeed.lastMessageAt = now.getTime();
    let chartChanged = false;
    if (state.data && upsertLivePerpCandle(state.data, price, now)) chartChanged = true;
    const oraclePrice = Number(context && context.oraclePx);
    if (state.data && oraclePrice > 0 && upsertLiveSpotPoint(state.data, oraclePrice, now)) chartChanged = true;
    if (chartChanged) scheduleLiveChartRender();
    setLiveFeedState(status);
    if (status === "live") armLiveFeedStaleTimer();
    return true;
  }

  async function refreshLivePerpSnapshot() {
    if (!liveFeed.rawSymbol || !navigator.onLine) return false;
    const dex = liveFeed.rawSymbol.includes(":") ? liveFeed.rawSymbol.split(":", 1)[0] : "";
    try {
      const response = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "allMids", ...(dex ? { dex } : {}) }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const mids = await response.json();
      if (liveFeed.status === "live") return true;
      return renderLivePerpContext({ midPx: mids[liveFeed.rawSymbol] }, "snapshot");
    } catch (_) {
      if (liveFeed.status !== "live" && liveFeed.status !== "reconnecting") setLiveFeedState("offline");
      return false;
    }
  }

  function scheduleLivePerpReconnect() {
    if (liveFeed.destroyed || liveFeed.reconnectTimer) return;
    if (!navigator.onLine) {
      setLiveFeedState("offline");
      return;
    }
    const base = Math.min(30000, 1000 * (2 ** Math.min(liveFeed.retry, 5)));
    const delay = Math.round(base * (0.85 + Math.random() * 0.3));
    liveFeed.retry += 1;
    setLiveFeedState("reconnecting");
    liveFeed.reconnectTimer = setTimeout(() => {
      liveFeed.reconnectTimer = null;
      connectLivePerpFeed();
    }, delay);
  }

  function connectLivePerpFeed() {
    if (liveFeed.destroyed || !liveFeed.rawSymbol) return;
    clearLiveFeedTimer("reconnectTimer");
    clearLiveConnectionTimers();
    closeLiveSocket();
    if (!navigator.onLine || !("WebSocket" in window)) {
      setLiveFeedState("offline");
      void refreshLivePerpSnapshot();
      return;
    }
    setLiveFeedState("connecting");
    const socket = new WebSocket("wss://api.hyperliquid.xyz/ws");
    liveFeed.socket = socket;
    liveFeed.connectTimer = setTimeout(() => {
      if (liveFeed.socket === socket) socket.close();
    }, 10000);
    liveFeed.snapshotTimer = setTimeout(() => {
      if (liveFeed.status !== "live") void refreshLivePerpSnapshot();
    }, 3000);
    socket.onopen = () => {
      socket.send(JSON.stringify({
        method: "subscribe",
        subscription: { type: "activeAssetCtx", coin: liveFeed.rawSymbol },
      }));
      liveFeed.heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ method: "ping" }));
      }, 30000);
    };
    socket.onmessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      if (
        message.channel !== "activeAssetCtx"
        || !message.data
        || message.data.coin !== liveFeed.rawSymbol
      ) return;
      clearLiveFeedTimer("connectTimer");
      clearLiveFeedTimer("snapshotTimer");
      if (renderLivePerpContext(message.data.ctx, "live")) liveFeed.retry = 0;
    };
    socket.onerror = () => {
      if (liveFeed.socket === socket) socket.close();
    };
    socket.onclose = () => {
      if (liveFeed.socket !== socket) return;
      liveFeed.socket = null;
      clearLiveConnectionTimers();
      void refreshLivePerpSnapshot();
      scheduleLivePerpReconnect();
    };
  }

  function startLivePerpPrice(data) {
    const rawSymbol = String(data && data.rawSymbol || "").trim();
    if (!/^[A-Za-z0-9._:-]+$/.test(rawSymbol)) {
      setLiveFeedState("offline");
      return;
    }
    liveFeed.rawSymbol = rawSymbol;
    liveFeed.destroyed = false;
    connectLivePerpFeed();
    window.addEventListener("online", () => {
      if (!liveFeed.socket) connectLivePerpFeed();
    });
    window.addEventListener("offline", () => {
      clearLiveFeedTimer("reconnectTimer");
      clearLiveConnectionTimers();
      closeLiveSocket();
      setLiveFeedState("offline");
    });
    window.addEventListener("pagehide", () => {
      liveFeed.destroyed = true;
      clearLiveFeedTimer("reconnectTimer");
      clearLiveFeedTimer("chartTimer");
      clearLiveConnectionTimers();
      closeLiveSocket();
    }, { once: true });
  }

  function renderWeightedPeerAverages() {
    document.querySelectorAll("[data-peer-average-row]").forEach((averageRow) => {
      const table = averageRow.closest("table");
      if (!table) return;
      ["24h", "7d"].forEach((horizon) => {
        let weightedChange = 0;
        let availableWeight = 0;
        table.querySelectorAll("[data-peer-raw-symbol][data-peer-weight]").forEach((peerRow) => {
          const weight = Number(peerRow.dataset.peerWeight);
          const source = peerRow.querySelector(`[data-peer-change="${horizon}"]`);
          const change = Number(source && source.dataset.peerChangeValue);
          if (!(weight > 0) || !Number.isFinite(change)) return;
          weightedChange += weight * change;
          availableWeight += weight;
        });
        const cell = averageRow.querySelector(`[data-peer-change="${horizon}"]`);
        if (!cell || !(availableWeight > 0)) return;
        const change = weightedChange / availableWeight;
        cell.dataset.peerChangeValue = String(change);
        cell.textContent = percent(change, 2);
        cell.className = `peer-change ${change >= 0 ? "positive" : "negative"}`;
      });
    });
  }

  function contextMid(context) {
    const mid = Number(context && typeof context === "object" ? (context.midPx || context.markPx) : context);
    return mid > 0 ? mid : NaN;
  }

  function renderPeerPerformance(contexts, now) {
    if (!contexts) return;
    let updatedRows = 0;
    document.querySelectorAll("[data-peer-raw-symbol]").forEach((row) => {
      const rawSymbol = String(row.dataset.peerRawSymbol || "");
      const context = contexts[rawSymbol];
      const mid = contextMid(context);
      const previous = Number(context && context.prevDayPx);
      const cell = row.querySelector('[data-peer-change="24h"]');
      if (!cell || !(mid > 0) || !(previous > 0)) return;
      const change = (mid / previous - 1) * 100;
      cell.dataset.peerChangeValue = String(change);
      cell.textContent = percent(change, 2);
      cell.className = `peer-change ${change >= 0 ? "positive" : "negative"}`;
      updatedRows += 1;
    });
    if (!updatedRows) return;
    renderWeightedPeerAverages();
    const observedAt = now instanceof Date ? now : new Date();
    document.querySelectorAll("[data-peer-live-stamp]").forEach((stamp) => {
      stamp.textContent = `24h perp changes live from Hyperliquid (updated ${liveClockLabel(observedAt)} UTC)`;
    });
  }

  function computeLivePeerRow(data, contexts, now) {
    const splice = data && data.peerMapping && data.peerMapping.liveSplice;
    const inputs = splice && Array.isArray(splice.inputs) ? splice.inputs : [];
    const baseLevel = Number(splice && splice.baseLevel);
    if (!contexts || !Number.isFinite(baseLevel) || baseLevel <= 0 || inputs.length < 3) return null;
    let activeWeight = 0;
    let weightedReturn = 0;
    let peerCount = 0;
    inputs.forEach((input) => {
      const weight = Number(input.weight);
      const perpReference = Number(input.perp_reference_price);
      const perpMid = contextMid(contexts[input.raw_symbol]);
      if (!(weight > 0) || !(perpReference > 0) || !(perpMid > 0)) return;
      activeWeight += weight;
      weightedReturn += weight * (perpMid / perpReference - 1);
      peerCount += 1;
    });
    if (peerCount < 3 || !(activeWeight > 0)) return null;
    const level = baseLevel * (1 + weightedReturn / activeWeight);
    if (!Number.isFinite(level) || level <= 0) return null;
    const observedAt = now instanceof Date ? now : new Date();
    return {
      d: observedAt.toISOString().slice(0, 10),
      c: level,
      n: peerCount,
      live: true,
      t: observedAt.toISOString(),
    };
  }

  async function fetchLivePeerContexts(splice) {
    const configured = Array.isArray(splice && splice.dexes) && splice.dexes.length
      ? splice.dexes
      : [splice && typeof splice.dex === "string" ? splice.dex : "xyz"];
    const dexes = [...new Set(configured.map((dex) => String(dex || "")))];
    const snapshots = await Promise.all(dexes.map(async (dex) => {
      const payload = { type: "metaAndAssetCtxs" };
      if (dex) payload.dex = dex;
      const response = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const responsePayload = await response.json();
      const universe = responsePayload[0] && Array.isArray(responsePayload[0].universe)
        ? responsePayload[0].universe
        : [];
      const contexts = Array.isArray(responsePayload[1]) ? responsePayload[1] : [];
      return Object.fromEntries(universe.map((asset, index) => [asset.name, contexts[index]]));
    }));
    return Object.assign({}, ...snapshots);
  }

  async function refreshLivePeerBasket() {
    const data = state.data;
    const splice = data && data.peerMapping && data.peerMapping.liveSplice;
    if (!splice || !navigator.onLine) return false;
    try {
      const contexts = await fetchLivePeerContexts(splice);
      const now = new Date();
      renderPeerPerformance(contexts, now);
      const row = computeLivePeerRow(data, contexts, now);
      if (!row) return false;
      const previous = state.livePeerRow;
      state.livePeerRow = row;
      if (!previous || previous.d !== row.d || Math.abs(previous.c - row.c) > 1e-8) renderChart();
      return true;
    } catch (_) {
      return false;
    }
  }

  function startLivePeerBasket(data) {
    if (!(data && data.peerMapping && data.peerMapping.liveSplice)) return;
    livePeerFeed.stopped = false;
    void refreshLivePeerBasket();
    livePeerFeed.timer = setInterval(() => {
      if (!livePeerFeed.stopped) void refreshLivePeerBasket();
    }, 5000);
    window.addEventListener("pagehide", () => {
      livePeerFeed.stopped = true;
      if (livePeerFeed.timer) clearInterval(livePeerFeed.timer);
      livePeerFeed.timer = null;
    }, { once: true });
  }

  function dateLabel(value, long) {
    if (!value) return "—";
    const date = new Date(`${value}T12:00:00Z`);
    return new Intl.DateTimeFormat("en-US", long
      ? { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }
      : { year: "2-digit", month: "short", day: "numeric", timeZone: "UTC" }
    ).format(date);
  }

  function timestampLabel(value) {
    if (!value) return "unknown cutoff";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return "unknown cutoff";
    return new Intl.DateTimeFormat("en-US", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      hour12: false, timeZone: "UTC",
    }).format(parsed);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]);
  }

  function compactMoney(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return "—";
    if (parsed < 1000) return `$${parsed.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
    return `$${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(parsed)}`;
  }

  function explorerUrl(network, address) {
    const encoded = encodeURIComponent(address);
    const routes = {
      "Robinhood Chain": `https://robinhoodchain.blockscout.com/token/${encoded}`,
      Ethereum: `https://etherscan.io/token/${encoded}`,
      Solana: `https://solscan.io/token/${encoded}`,
      HyperEVM: `https://hyperevmscan.io/token/${encoded}`,
      Arbitrum: `https://arbiscan.io/token/${encoded}`,
      "BNB Chain": `https://bscscan.com/token/${encoded}`,
      Base: `https://basescan.org/token/${encoded}`,
      Optimism: `https://optimistic.etherscan.io/token/${encoded}`,
      Mantle: `https://mantlescan.xyz/token/${encoded}`,
      Ink: `https://explorer.inkonchain.com/token/${encoded}`,
      "X Layer": `https://www.oklink.com/xlayer/address/${encoded}`,
      Polygon: `https://polygonscan.com/token/${encoded}`,
      Avalanche: `https://snowtrace.io/token/${encoded}`,
      Gnosis: `https://gnosisscan.io/token/${encoded}`,
      Sonic: `https://sonicscan.org/token/${encoded}`,
      TON: `https://tonviewer.com/${encoded}`,
      Tron: `https://tronscan.org/#/token20/${encoded}`,
    };
    return routes[network] || "";
  }

  function marketAssetUrl(url) {
    if (!marketVersion) return url;
    return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(marketVersion)}`;
  }

  async function json(url) {
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  function populateUniverse(universe) {
    const picker = $("instrument-select");
    if (!picker) return;
    const categoryOrder = Array.isArray(universe.categoryOrder)
      ? universe.categoryOrder
      : ["Stocks", "Commodities", "Crypto"];
    const allowedCategories = new Set(categoryOrder);
    const rows = Array.isArray(universe.instruments) ? universe.instruments : [];
    const unknown = rows.filter((item) => !allowedCategories.has(String(item.category || "")));
    if (unknown.length) {
      throw new Error(`Unknown Market Lens category: ${unknown.map((item) => item.symbol).join(", ")}`);
    }

    picker.replaceChildren();
    categoryOrder.forEach((category) => {
      const items = rows
        .filter((item) => item.category === category)
        .sort((left, right) => String(left.symbol).localeCompare(String(right.symbol)));
      if (!items.length) throw new Error(`Empty Market Lens category: ${category}`);
      const group = document.createElement("optgroup");
      group.label = category;
      items.forEach((item) => {
        const option = document.createElement("option");
        option.value = item.slug;
        option.textContent = `${item.symbol} - ${item.name}`;
        option.selected = item.slug === slug;
        group.appendChild(option);
      });
      picker.appendChild(group);
    });
    picker.addEventListener("change", () => {
      window.location.href = `https://goodalexander.com/markets/${picker.value}/`;
    });
  }

  function setupMarketSearch(universe) {
    if (!window.CorbanuMarketSearch) return;
    window.CorbanuMarketSearch.wire(window.CorbanuMarketSearch.normalize(universe));
  }

  function updateCopy(data) {
    data.earningsOptions = optionsForDisplay(data.earningsOptions);
    document.title = `${data.symbol} Spot and Swap Total Return — Corbanu`;
    text("spot-start", dateLabel(data.spotStart, true));
    text("perp-start", dateLabel(data.perpStart, true));
    text("anchor-date", dateLabel(data.anchorDate, true));
    text("exact-start", dateLabel(data.exactStart, true));
    renderFundingForecast(data.fundingForecast);
    renderEarningsOptions(data.earningsOptions);
  }

  function renderFundingForecast(forecast) {
    const asOf = forecast && forecast.asOf;
    text("funding-forecast-asof", asOf ? `As of ${timestampLabel(asOf)} UTC` : "Forecast unavailable");
    [
      ["1d", forecast && forecast.oneDayFundingAprPct],
      ["7d", forecast && forecast.sevenDayFundingAprPct],
    ].forEach(([horizon, value]) => {
      const valueNode = $(`funding-forecast-${horizon}`);
      const directionNode = $(`funding-forecast-${horizon}-direction`);
      const parsed = value == null ? NaN : Number(value);
      if (!Number.isFinite(parsed)) {
        if (valueNode) valueNode.textContent = "—";
        if (directionNode) directionNode.textContent = "Unavailable";
        return;
      }
      const longsPay = parsed > 0;
      const shortsPay = parsed < 0;
      const className = longsPay ? "positive" : shortsPay ? "negative" : "";
      if (valueNode) {
        valueNode.textContent = percent(parsed, 2);
        valueNode.className = className;
      }
      if (directionNode) {
        directionNode.textContent = longsPay ? "Longs pay shorts" : shortsPay ? "Shorts pay longs" : "Flat";
        directionNode.className = className;
      }
    });
  }

  function optionsForDisplay(options, today = new Date()) {
    if (!options || !options.chain) return null;
    const day = Date.parse(today.toISOString().slice(0, 10));
    const days = (expiration) => Math.round((Date.parse(expiration) - day) / 86400000);
    const active = (structures) => (structures || []).filter((play) => days(play.expiration || options.chain.expiration) >= 0)
      .map((play) => ({ ...play, daysToExpiration: days(play.expiration || options.chain.expiration) }));
    if (options.mode === "term_straddles") {
      const structures = active(options.structures);
      return structures.length ? { ...options, structures } : null;
    }
    if (days(options.chain.expiration) < 0) return null;
    return { ...options, chain: { ...options.chain, daysToExpiration: days(options.chain.expiration) },
      historicalAnalysis: options.historicalAnalysis ? { ...options.historicalAnalysis, structures: active(options.historicalAnalysis.structures) } : null };
  }

  function renderEarningsOptions(options) {
    const panel = document.querySelector(".earnings-options-panel");
    if (!panel) return;
    if (!options) {
      panel.hidden = true;
      return;
    }
    const termMode = options.mode === "term_straddles";
    const underlier = options.underlierSymbol || options.symbol;
    const history = termMode ? null : options.historicalAnalysis;
    const structures = termMode ? options.structures || [] : history ? history.structures || [] : [];
    const retained = options.refreshStatus?.state === "retained_last_good";
    text("earnings-options-asof", `${retained ? "Retained quote" : "Chain quote"} · ${timestampLabel(options.chain.quoteAt)} UTC${retained ? " · latest refresh unavailable" : ""}`);

    if (termMode) {
      const oneMonth = structures.find((play) => Number(play.targetDays) === 30);
      const threeMonth = structures.find((play) => Number(play.targetDays) === 90);
      text("options-underlier", underlier);
      text("options-term-one", oneMonth ? dateLabel(oneMonth.expiration, true) : "—");
      text("options-term-one-days", oneMonth ? `${oneMonth.daysToExpiration} listed days` : "No qualifying expiry");
      text("options-term-three", threeMonth ? dateLabel(threeMonth.expiration, true) : "—");
      text("options-term-three-days", threeMonth ? `${threeMonth.daysToExpiration} listed days` : "No qualifying expiry");
      text("options-chain-quote-date", options.chain.quoteAt ? dateLabel(options.chain.quoteAt.slice(0, 10), true) : "—");
    } else {
      const timing = String(options.earnings.timing || "").toUpperCase();
      text("options-earnings-date", dateLabel(options.earnings.date, true));
      text("options-earnings-timing", `${timing || "Timing unknown"} · current calendar estimate`);
      text("options-implied-move", `±${number(options.summary.impliedEarningsMovePct, 2)}%`);
      text("options-event-range", `${priceMoney(options.summary.event68Low)} to ${priceMoney(options.summary.event68High)}`);
      text("options-chain-expiry", dateLabel(options.chain.expiration, true));
      text("options-history-count", history ? `${history.primaryWindowEvents} of ${history.availableEvents} events` : "—");
      text("options-history-window", history ? `${history.entryLeadCalendarDays}d before · ${history.postEarningsCalendarDays}d after` : "—");
    }

    const rows = $("historical-structure-rows");
    if (rows && structures.length) {
      const defaultIndex = structures.findIndex((play) => play.structure === "long straddle");
      state.selectedStructureIndex = defaultIndex >= 0 ? defaultIndex : 0;
      rows.innerHTML = structures.map((play, index) => {
        const expiration = play.expiration || options.chain.expiration;
        const expirationLabel = dateLabel(expiration, true);
        const contractLines = play.structure === "long straddle"
          ? [`Buy ${underlier} ${expirationLabel} ${priceMoney(play.call.strike)} call`, `Buy ${underlier} ${expirationLabel} ${priceMoney(play.put.strike)} put`]
          : play.structure === "long put"
          ? [`Buy ${underlier} ${expirationLabel} ${priceMoney(play.put.strike)} put`]
          : [`Buy ${underlier} ${expirationLabel} ${priceMoney(play.call.strike)} call`];
        const quoteLines = [play.call, play.put].filter(Boolean).map((leg) =>
          `${leg.putCall === "PUT" ? "Put" : "Call"}: bid ${priceMoney(leg.bid)} · ask ${priceMoney(leg.ask)} · ${number(leg.spreadPct, 1)}% spread · ${Number(leg.openInterest).toLocaleString("en-US")} open interest · ${Number(leg.volume).toLocaleString("en-US")} volume`);
        const impliedVolPct = structureImpliedVolPct(play);
        const metricCells = termMode
          ? `<td><strong>${Number(play.combinedOpenInterest).toLocaleString("en-US")}</strong></td>
             <td><strong>±${number(play.impliedMovePct, 2)}%</strong></td>
             <td><strong>${priceMoney(play.lowerBreakeven)}</strong></td>
             <td><strong>${priceMoney(play.upperBreakeven)}</strong></td>
             <td><strong>${play.daysToExpiration}</strong></td>`
          : `<td><strong>${number(play.trailing12.averageGrossPayoutMultiple, 2)}×</strong></td>
             <td><strong>${number(impliedVolPct, 1)}%</strong></td>`;
        return `<tr data-structure-index="${index}" tabindex="0" aria-selected="${index === state.selectedStructureIndex}">
          <td><input type="radio" name="earnings-structure" tabindex="-1" aria-label="Display ${escapeHtml(play.name)} payout"${index === state.selectedStructureIndex ? " checked" : ""}><strong>${escapeHtml(play.name)}</strong></td>
          <td>${[...contractLines, ...quoteLines].map((line) => `<span>${escapeHtml(line)}</span>`).join("")}</td>
          <td><strong>${priceMoney(play.debitAsk)}</strong></td>
          <td><strong>${Number(play.combinedVolume).toLocaleString("en-US")}</strong></td>
          ${metricCells}
        </tr>`;
      }).join("");

      const selectStructure = (index) => {
        state.selectedStructureIndex = Math.max(0, Math.min(index, structures.length - 1));
        const selected = structures[state.selectedStructureIndex];
        rows.querySelectorAll("tr").forEach((row, rowIndex) => {
          const active = rowIndex === state.selectedStructureIndex;
          row.setAttribute("aria-selected", String(active));
          const radio = row.querySelector('input[type="radio"]');
          if (radio) radio.checked = active;
        });
        text("selected-structure-label", `${selected.name} · payout and breakevens`);
        renderChart();
      };
      rows.querySelectorAll("tr").forEach((row) => {
        const index = Number(row.dataset.structureIndex);
        row.addEventListener("click", () => selectStructure(index));
        row.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          selectStructure(index);
        });
      });
      selectStructure(state.selectedStructureIndex);
    }
    const note = $("options-method-note");
    if (note && termMode) {
      note.textContent = "The nearest paired quoted ATM call and put define each straddle. The combined ask determines its breakevens and option-implied expiration distribution. Spread, volume, and open interest are shown for each leg.";
    } else if (note && history) {
      note.textContent = "Payout equals expiration value divided by the total ask. Calls and puts are ranked by average gross payout across the recent replay; hit rate and volume break ties. Spread, volume, and open interest are shown for each leg. Wide spreads imply uncertainty in midpoint-based estimates. Historical option prices are not reconstructed.";
    }
  }

  function cutoffForRange(data) {
    if (state.range === "MAX") {
      const first = [data.spotStart, data.perpStart].filter(Boolean).sort()[0];
      return new Date(`${first}T00:00:00Z`);
    }
    const last = new Date(`${data.endDate}T00:00:00Z`);
    if (state.range === "YTD") return new Date(Date.UTC(last.getUTCFullYear(), 0, 1));
    const months = state.range === "3M" ? 3 : 6;
    last.setUTCMonth(last.getUTCMonth() - months);
    return last;
  }

  function visibleSeries(data, key) {
    const cutoff = cutoffForRange(data).getTime();
    return data[key].filter((row) => new Date(`${row.d}T00:00:00Z`).getTime() >= cutoff);
  }

  function rebasePeerSeriesToSpot(peerRows, spotRows) {
    // Anchor the peer basket to spot at the FIRST shared date of the visible
    // range: both lines start at the same level and relative performance
    // accumulates left to right, instead of only converging at the newest bar.
    if (!peerRows.length || !spotRows.length) return peerRows;
    const spotByDate = new Map(spotRows.map((row) => [row.d, row]));
    const anchorPeer = peerRows.find((row) => spotByDate.has(row.d));
    if (!anchorPeer) return peerRows;
    const anchorSpot = spotByDate.get(anchorPeer.d);
    const peerLevel = Number(anchorPeer.c);
    const spotLevel = Number(anchorSpot.c);
    if (!(peerLevel > 0) || !(spotLevel > 0)) return peerRows;
    const scale = spotLevel / peerLevel;
    return peerRows.map((row) => ({ ...row, c: Number(row.c) * scale, viewScale: scale, viewAnchor: anchorPeer.d }));
  }

  function svgNode(name, attributes) {
    const node = document.createElementNS(NS, name);
    Object.entries(attributes || {}).forEach(([key, value]) => node.setAttribute(key, value));
    return node;
  }

  function renderChart() {
    const data = state.data;
    const spotDisplay = data && data.spotDisplay || {};
    const isReturnProxy = spotDisplay.mode === "return_proxy_on_matching_perp_scale";
    const spotCloseLabel = isReturnProxy
      ? `${data.spotReferenceSymbol} return proxy · ${data.symbol} points`
      : "Spot total-return close";
    const peerCloseLabel = isReturnProxy
      ? `Peer return basket · ${data.symbol} points`
      : "Peer spot-return basket";
    const stage = $("market-chart-stage");
    if (!data || !stage) return;
    const options = data.earningsOptions || null;
    const termMode = Boolean(options && options.mode === "term_straddles");
    const structures = options
      ? termMode
        ? options.structures || []
        : options.historicalAnalysis
          ? options.historicalAnalysis.structures || []
          : []
      : [];
    const selectedStructure = structures[state.selectedStructureIndex] || structures[0] || null;
    const activeFan = options
      ? termMode
        ? selectedStructure ? selectedStructure.fan || [] : []
        : options.fan || []
      : [];
    const expirationDate = options
      ? termMode
        ? selectedStructure && selectedStructure.expiration
        : options.chain.expiration
      : null;
    const earningsDate = options && !termMode ? options.earnings.date : null;
    const spotRows = visibleSeries(data, "spot");
    const perpRows = visibleSeries(data, "perp");
    let peerRows = Array.isArray(data.peer) ? visibleSeries(data, "peer") : [];
    if (state.livePeerRow) {
      const cutoff = cutoffForRange(data).getTime();
      const liveTime = new Date(`${state.livePeerRow.d}T00:00:00Z`).getTime();
      if (liveTime >= cutoff) {
        peerRows = peerRows.filter((row) => row.d !== state.livePeerRow.d);
        peerRows.push(state.livePeerRow);
        peerRows.sort((left, right) => left.d.localeCompare(right.d));
      }
    }
    peerRows = rebasePeerSeriesToSpot(peerRows, spotRows);
    const spotByDate = new Map(spotRows.map((row) => [row.d, row]));
    const perpByDate = new Map(perpRows.map((row) => [row.d, row]));
    const peerByDate = new Map(peerRows.map((row) => [row.d, row]));
    const dates = [...new Set([...spotByDate.keys(), ...perpByDate.keys(), ...peerByDate.keys()])].sort();
    const timelineRows = dates.map((date) => ({ d: date, spot: spotByDate.get(date), perp: perpByDate.get(date), peer: peerByDate.get(date) }));
    state.rows = timelineRows;
    state.focusIndex = timelineRows.length - 1;

    if (!timelineRows.length) {
      stage.innerHTML = '<div class="chart-error">No observations in this window.</div>';
      return;
    }

    const width = 1280;
    const height = 590;
    const margin = { top: 40, right: options ? 190 : 76, bottom: 50, left: 72 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const startMs = new Date(`${dates[0]}T00:00:00Z`).getTime();
    const historicalEndMs = new Date(`${dates[dates.length - 1]}T00:00:00Z`).getTime();
    const optionsEndMs = expirationDate ? new Date(`${expirationDate}T00:00:00Z`).getTime() : historicalEndMs;
    const endMs = Math.max(historicalEndMs, optionsEndMs);
    const span = Math.max(endMs - startMs, 86400000);
    const x = (date) => margin.left + (new Date(`${date}T00:00:00Z`).getTime() - startMs) / span * plotWidth;
    const values = spotRows.map((row) => row.c);
    perpRows.forEach((row) => values.push(row.l, row.h));
    peerRows.forEach((row) => values.push(row.c));
    const lastSpotLevel = Number(spotRows[spotRows.length - 1].c);
    const lastPerpLevel = Number(perpRows[perpRows.length - 1].c);
    const distributionCenterLevel = state.distributionCenter === "perp" ? lastPerpLevel : lastSpotLevel;
    const optionUnderlying = options ? Number(options.chain.underlyingPrice) : NaN;
    const optionLevel = (price) => distributionCenterLevel * Number(price) / optionUnderlying;
    if (options && Number.isFinite(optionUnderlying) && optionUnderlying > 0) {
      activeFan.forEach((row) => {
        if (row.earningsPrice != null) values.push(optionLevel(row.earningsPrice));
        values.push(optionLevel(row.expirationPrice));
      });
      if (selectedStructure) {
        if (selectedStructure.call) values.push(optionLevel(selectedStructure.call.strike));
        if (selectedStructure.put) values.push(optionLevel(selectedStructure.put.strike));
        if (selectedStructure.upperBreakeven != null) values.push(optionLevel(selectedStructure.upperBreakeven));
        if (selectedStructure.lowerBreakeven != null) values.push(optionLevel(selectedStructure.lowerBreakeven));
      }
    }
    const { low, high } = priceDomainForValues(values);
    const y = (value) => margin.top + (high - Number(value)) / (high - low) * plotHeight;

    stage.innerHTML = "";
    const svg = svgNode("svg", {
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": `${data.symbol} ${isReturnProxy ? data.spotReferenceSymbol + " total-return proxy expressed on the " + data.symbol + " perp price scale" : "terminal-anchored spot total-return price line"} and funding-inclusive perpetual total-return price candlesticks${peerRows.length ? ", plus the weighted peer spot-return history anchored to the target at the latest shared observation and extended by live Hyperliquid perp mids" : ""}${expirationDate ? ", plus a listed-options implied probability fan centered on " + state.distributionCenter + " through " + expirationDate : ""}${selectedStructure ? ", with " + selectedStructure.name + " payout zones and breakevens" : ""}`,
    });

    for (let index = 0; index < 6; index += 1) {
      const value = high - (high - low) * index / 5;
      const py = y(value);
      svg.appendChild(svgNode("line", { x1: margin.left, y1: py, x2: width - margin.right, y2: py, class: "market-grid" }));
      const label = svgNode("text", { x: margin.left - 10, y: py + 4, class: "market-axis", "text-anchor": "end" });
      label.textContent = priceMoney(value);
      svg.appendChild(label);
    }

    if (options && Number.isFinite(optionUnderlying) && optionUnderlying > 0) {
      const fanByProbability = new Map(activeFan.map((row) => [Number(row.probability), row]));
      const lower = fanByProbability.get(.16);
      const upper = fanByProbability.get(.84);
      const fanStartDate = dates[dates.length - 1];
      const fanStartX = x(fanStartDate);
      const eventX = earningsDate ? x(earningsDate) : fanStartX;
      const expiryX = x(expirationDate);

      if (selectedStructure) {
        const futureWidth = Math.max(expiryX - eventX, 0);
        const hasUpper = selectedStructure.upperBreakeven != null;
        const hasLower = selectedStructure.lowerBreakeven != null;
        const upperBreakevenY = hasUpper ? y(optionLevel(selectedStructure.upperBreakeven)) : null;
        const lowerBreakevenY = hasLower ? y(optionLevel(selectedStructure.lowerBreakeven)) : null;
        if (hasUpper) {
          svg.appendChild(svgNode("rect", { x: eventX, y: margin.top, width: futureWidth, height: Math.max(upperBreakevenY - margin.top, 0), class: "options-profit-zone" }));
        }
        if (hasUpper && hasLower) {
          svg.appendChild(svgNode("rect", { x: eventX, y: upperBreakevenY, width: futureWidth, height: Math.max(lowerBreakevenY - upperBreakevenY, 0), class: "options-loss-zone" }));
          svg.appendChild(svgNode("rect", { x: eventX, y: lowerBreakevenY, width: futureWidth, height: Math.max(height - margin.bottom - lowerBreakevenY, 0), class: "options-profit-zone" }));
        } else if (hasUpper) {
          svg.appendChild(svgNode("rect", { x: eventX, y: upperBreakevenY, width: futureWidth, height: Math.max(height - margin.bottom - upperBreakevenY, 0), class: "options-loss-zone" }));
        } else if (hasLower) {
          svg.appendChild(svgNode("rect", { x: eventX, y: margin.top, width: futureWidth, height: Math.max(lowerBreakevenY - margin.top, 0), class: "options-loss-zone" }));
          svg.appendChild(svgNode("rect", { x: eventX, y: lowerBreakevenY, width: futureWidth, height: Math.max(height - margin.bottom - lowerBreakevenY, 0), class: "options-profit-zone" }));
        }
      }

      if (lower && upper) {
        const band = termMode
          ? [
              `M${fanStartX},${y(distributionCenterLevel)}`,
              `L${expiryX},${y(optionLevel(upper.expirationPrice))}`,
              `L${expiryX},${y(optionLevel(lower.expirationPrice))}`,
              "Z",
            ]
          : [
              `M${fanStartX},${y(distributionCenterLevel)}`,
              `L${eventX},${y(optionLevel(upper.earningsPrice))}`,
              `L${expiryX},${y(optionLevel(upper.expirationPrice))}`,
              `L${expiryX},${y(optionLevel(lower.expirationPrice))}`,
              `L${eventX},${y(optionLevel(lower.earningsPrice))}`,
              "Z",
            ];
        svg.appendChild(svgNode("path", { d: band.join(" "), class: "options-fan-band" }));
      }
      [.10, .25, .50, .75, .90].forEach((probability) => {
        const row = fanByProbability.get(probability);
        if (!row) return;
        const path = termMode
          ? [
              `M${fanStartX},${y(distributionCenterLevel)}`,
              `L${expiryX},${y(optionLevel(row.expirationPrice))}`,
            ]
          : [
              `M${fanStartX},${y(distributionCenterLevel)}`,
              `L${eventX},${y(optionLevel(row.earningsPrice))}`,
              `L${expiryX},${y(optionLevel(row.expirationPrice))}`,
            ];
        svg.appendChild(svgNode("path", { d: path.join(" "), class: probability === .5 ? "options-fan-line median" : "options-fan-line" }));
      });

      if (selectedStructure) {
        [
          selectedStructure.lowerBreakeven == null ? null : [selectedStructure.lowerBreakeven, `LOWER BE · ${priceMoney(optionLevel(selectedStructure.lowerBreakeven))} ${state.distributionCenter.toUpperCase()}`, "options-breakeven-line"],
          selectedStructure.upperBreakeven == null ? null : [selectedStructure.upperBreakeven, `UPPER BE · ${priceMoney(optionLevel(selectedStructure.upperBreakeven))} ${state.distributionCenter.toUpperCase()}`, "options-breakeven-line"],
        ].filter(Boolean).forEach(([price, labelText, className]) => {
          const py = y(optionLevel(price));
          svg.appendChild(svgNode("line", { x1: eventX, y1: py, x2: expiryX, y2: py, class: className }));
          const label = svgNode("text", { x: eventX - 7, y: py - 5, class: "options-level-label", "text-anchor": "end" });
          label.textContent = labelText;
          svg.appendChild(label);
        });
        const strikeLevels = [...new Set([selectedStructure.put ? Number(selectedStructure.put.strike) : null, selectedStructure.call ? Number(selectedStructure.call.strike) : null].filter(Number.isFinite))];
        strikeLevels.forEach((price) => {
          const py = y(optionLevel(price));
          svg.appendChild(svgNode("line", { x1: eventX, y1: py, x2: expiryX, y2: py, class: "options-strike-line" }));
        });
      }

      if (earningsDate) {
        svg.appendChild(svgNode("line", { x1: eventX, y1: margin.top, x2: eventX, y2: height - margin.bottom, class: "options-event-line" }));
        const earningsLabel = svgNode("text", { x: eventX, y: margin.top - 12, class: "options-event-label", "text-anchor": "middle" });
        earningsLabel.textContent = `EARNINGS · ${dateLabel(earningsDate, false).toUpperCase()} · ${String(options.earnings.timing || "").toUpperCase()}`;
        svg.appendChild(earningsLabel);
      }
      svg.appendChild(svgNode("line", { x1: expiryX, y1: margin.top, x2: expiryX, y2: height - margin.bottom, class: "options-expiry-line" }));
      [[.90, "90th"], [.50, "median"], [.10, "10th"]].forEach(([probability, labelText]) => {
        const row = fanByProbability.get(probability);
        if (!row) return;
        const price = Number(row.expirationPrice);
        const payoff = selectedStructure
          ? (selectedStructure.put ? Math.max(Number(selectedStructure.put.strike) - price, 0) : 0) + (selectedStructure.call ? Math.max(price - Number(selectedStructure.call.strike), 0) : 0)
          : 0;
        const grossMultiple = selectedStructure ? payoff / Number(selectedStructure.debitAsk) : NaN;
        const profitable = Number.isFinite(grossMultiple) && grossMultiple > 1;
        const label = svgNode("text", { x: expiryX + 7, y: y(optionLevel(price)) + 4, class: `options-price-label${probability === .5 ? " median" : ""}${profitable ? " profitable" : ""}` });
        const centeredPrice = optionLevel(price);
        label.textContent = selectedStructure
          ? `${labelText} · ${priceMoney(centeredPrice)} ${state.distributionCenter.toUpperCase()} · ${number(grossMultiple, 2)}×`
          : `${priceMoney(centeredPrice)} ${state.distributionCenter.toUpperCase()} · ${labelText}`;
        svg.appendChild(label);
      });
    }

    const line = spotRows.map((row, index) => `${index ? "L" : "M"}${x(row.d).toFixed(2)},${y(row.c).toFixed(2)}`).join(" ");
    if (line) svg.appendChild(svgNode("path", { d: line, class: "market-spot" }));
    const peerLine = peerRows.map((row, index) => `${index ? "L" : "M"}${x(row.d).toFixed(2)},${y(row.c).toFixed(2)}`).join(" ");
    if (peerLine) svg.appendChild(svgNode("path", { d: peerLine, class: "market-peer" }));
    const livePeer = peerRows.length && peerRows[peerRows.length - 1].live ? peerRows[peerRows.length - 1] : null;
    if (livePeer) svg.appendChild(svgNode("circle", { cx: x(livePeer.d), cy: y(livePeer.c), r: 4.2, class: "market-peer-live" }));

    const candleWidth = candleWidthForRows(perpRows, x, plotWidth);
    perpRows.forEach((row) => {
      const px = x(row.d);
      const groupClass = row.p === "partial" ? "market-partial" : row.p === "hourly" ? "market-proxy" : "market-exact";
      const group = svgNode("g", { class: groupClass });
      group.appendChild(svgNode("line", { x1: px, y1: y(row.h), x2: px, y2: y(row.l), class: "market-wick" }));
      const top = Math.min(y(row.o), y(row.c));
      const bodyHeight = Math.max(Math.abs(y(row.o) - y(row.c)), 1.4);
      group.appendChild(svgNode("rect", {
        x: px - candleWidth / 2,
        y: top,
        width: candleWidth,
        height: bodyHeight,
        class: row.c >= row.o ? "market-body-up" : "market-body-down",
      }));
      svg.appendChild(group);
    });

    const labelCount = 5;
    for (let index = 0; index < labelCount; index += 1) {
      const labelMs = startMs + span * index / (labelCount - 1);
      const labelDate = new Date(labelMs).toISOString().slice(0, 10);
      const label = svgNode("text", {
        x: margin.left + plotWidth * index / (labelCount - 1),
        y: height - 18,
        class: "market-axis",
        "text-anchor": index === 0 ? "start" : index === labelCount - 1 ? "end" : "middle",
      });
      label.textContent = dateLabel(labelDate, false);
      svg.appendChild(label);
    }

    const crosshair = svgNode("line", { y1: margin.top, y2: height - margin.bottom, class: "market-crosshair" });
    const focusDot = svgNode("circle", { r: 4.5, class: "market-focus-dot" });
    crosshair.setAttribute("visibility", "hidden");
    focusDot.setAttribute("visibility", "hidden");
    svg.appendChild(crosshair);
    svg.appendChild(focusDot);
    stage.appendChild(svg);
    const tooltip = document.createElement("div");
    tooltip.id = "market-tooltip";
    tooltip.className = "chart-tooltip";
    tooltip.hidden = true;
    stage.appendChild(tooltip);

    function focusAt(index, pointerX, pointerY) {
      const bounded = Math.max(0, Math.min(index, timelineRows.length - 1));
      state.focusIndex = bounded;
      const row = timelineRows[bounded];
      const spot = row.spot;
      const perp = row.perp;
      const peer = row.peer;
      const focusValue = spot ? spot.c : perp ? perp.c : peer.c;
      const px = x(row.d);
      crosshair.setAttribute("x1", px);
      crosshair.setAttribute("x2", px);
      crosshair.setAttribute("visibility", "visible");
      focusDot.setAttribute("class", spot ? "market-focus-dot" : "market-focus-dot perp-only");
      focusDot.setAttribute("cx", px);
      focusDot.setAttribute("cy", y(focusValue));
      focusDot.setAttribute("visibility", "visible");
      const precision = !perp
        ? ""
        : perp.p === "partial"
        ? (perp.live
          ? `Live browser-mid extension through ${timestampLabel(perp.t)} UTC; unfinalized funding excluded`
          : `Live partial session through ${timestampLabel(perp.t)} UTC`)
        : perp.p === "exact"
        ? "Exact 09:30–16:00 from 30-minute bars"
        : "Hourly proxy: 09:00 open; exact 16:00 close";
      const spotPrecision = spot && spot.t
        ? `Spot ${spot.s === "live_partial" ? "live through" : "observed through"} ${timestampLabel(spot.t)} UTC`
        : "";
      tooltip.innerHTML = [
        `<div class="tooltip-date">${dateLabel(row.d, true).toUpperCase()}</div>`,
        spot ? `<div class="tooltip-row spot"><span>${escapeHtml(spotCloseLabel)}</span><strong>${priceMoney(spot.c)}</strong></div>` : '<div class="tooltip-row spot"><span>Spot</span><strong>Cash market closed</strong></div>',
        spotPrecision ? `<p class="tooltip-precision">${spotPrecision}</p>` : "",
        peer ? `<div class="tooltip-row peer"><span>${peer.live ? "Live Hyperliquid peer basket" : escapeHtml(peerCloseLabel)}</span><strong>${priceMoney(peer.c)}</strong></div>` : "",
        peer && peer.viewAnchor ? `<p class="tooltip-precision">Peer basket anchored to ${data.symbol} on ${dateLabel(peer.viewAnchor, true)}</p>` : "",
        perp ? `<div class="tooltip-row"><span>Perp total-return O / C</span><strong>${priceMoney(perp.o)} / ${priceMoney(perp.c)}</strong></div>` : '<div class="tooltip-row"><span>Perp</span><strong>Not listed</strong></div>',
        perp ? `<div class="tooltip-row"><span>Perp total-return H / L</span><strong>${priceMoney(perp.h)} / ${priceMoney(perp.l)}</strong></div>` : "",
        perp ? `<div class="tooltip-row"><span>${perp.p === "partial" ? "Funding observed" : "Funding to close"}</span><strong>${percent(perp.f * 100, 3)}</strong></div>` : "",
        precision ? `<p class="tooltip-precision">${precision}</p>` : "",
      ].join("");
      tooltip.hidden = false;
      const stageRect = stage.getBoundingClientRect();
      const cssX = pointerX == null ? px / width * stageRect.width : pointerX;
      const cssY = pointerY == null ? y(focusValue) / height * stageRect.height : pointerY;
      tooltip.style.left = `${Math.min(Math.max(cssX + 14, 8), stageRect.width - 243)}px`;
      tooltip.style.top = `${Math.min(Math.max(cssY - 78, 8), stageRect.height - tooltip.offsetHeight - 8)}px`;
      text("chart-live", `${row.d}. ${spot ? `${spotCloseLabel} ${priceMoney(spot.c)}.` : "Cash spot closed."}${peer ? ` ${peer.live ? "Live TradeXYZ" : peerCloseLabel} level ${priceMoney(peer.c)}.` : ""}${perp ? ` Perp total-return open ${priceMoney(perp.o)}, high ${priceMoney(perp.h)}, low ${priceMoney(perp.l)}, close ${priceMoney(perp.c)}.` : " Perp not yet available."}`);
    }

    svg.addEventListener("pointermove", (event) => {
      const rect = svg.getBoundingClientRect();
      const svgX = (event.clientX - rect.left) / rect.width * width;
      const timestamp = startMs + (svgX - margin.left) / plotWidth * span;
      let nearest = 0;
      let distance = Infinity;
      timelineRows.forEach((row, index) => {
        const current = Math.abs(new Date(`${row.d}T00:00:00Z`).getTime() - timestamp);
        if (current < distance) { nearest = index; distance = current; }
      });
      focusAt(nearest, event.clientX - rect.left, event.clientY - rect.top);
    });
    svg.addEventListener("pointerleave", () => { tooltip.hidden = true; crosshair.setAttribute("visibility", "hidden"); focusDot.setAttribute("visibility", "hidden"); });
    stage.onkeydown = (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? timelineRows.length - 1 : state.focusIndex + (event.key === "ArrowRight" ? 1 : -1);
      focusAt(next);
    };
    if (window.matchMedia("(max-width: 620px)").matches) {
      window.requestAnimationFrame(() => {
        const scroller = stage.closest(".chart-scroll");
        if (scroller) scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
      });
    }
  }

  function renderRatioChart() {
    const data = state.data;
    const stage = $("ratio-chart-stage");
    if (!data || !stage) return;
    const spotRows = visibleSeries(data, "spot");
    const perpRows = visibleSeries(data, "perp");
    const ratioRows = [];
    let spotCursor = 0;
    let latestSpot = null;
    perpRows.forEach((perp) => {
      while (spotCursor < spotRows.length && spotRows[spotCursor].d <= perp.d) {
        latestSpot = spotRows[spotCursor];
        spotCursor += 1;
      }
      if (!latestSpot) return;
      const ratio = Number(perp.r) / Number(latestSpot.r);
      if (Number.isFinite(ratio)) {
        ratioRows.push({ d: perp.d, ratio, spotDate: latestSpot.d, spotHeld: latestSpot.d !== perp.d });
      }
    });
    state.ratioRows = ratioRows;
    state.ratioFocusIndex = ratioRows.length - 1;

    if (!ratioRows.length) {
      stage.innerHTML = '<div class="chart-error">No anchored spot and swap observations in this window.</div>';
      text("ratio-latest", "—");
      return;
    }

    const width = 1280;
    const height = 250;
    const margin = { top: 18, right: 76, bottom: 40, left: 72 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const startMs = new Date(`${ratioRows[0].d}T00:00:00Z`).getTime();
    const endMs = new Date(`${ratioRows[ratioRows.length - 1].d}T00:00:00Z`).getTime();
    const span = Math.max(endMs - startMs, 86400000);
    const x = (date) => margin.left + (new Date(`${date}T00:00:00Z`).getTime() - startMs) / span * plotWidth;
    const extent = Math.max(...ratioRows.map((row) => Math.abs(row.ratio - 1)), .005) * 1.12;
    const low = 1 - extent;
    const high = 1 + extent;
    const y = (value) => margin.top + (high - Number(value)) / (high - low) * plotHeight;
    const baselineY = y(1);

    stage.innerHTML = "";
    const svg = svgNode("svg", {
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": `${data.symbol} perp long divided by spot long total-return ratio from ${ratioRows[0].d} through ${ratioRows[ratioRows.length - 1].d}`,
    });

    for (let index = 0; index < 5; index += 1) {
      const value = high - (high - low) * index / 4;
      const py = y(value);
      if (index !== 2) svg.appendChild(svgNode("line", { x1: margin.left, y1: py, x2: width - margin.right, y2: py, class: "market-grid" }));
      const label = svgNode("text", { x: width - margin.right + 10, y: py + 4, class: "market-axis" });
      label.textContent = `${number(value, 3)}×`;
      svg.appendChild(label);
    }
    svg.appendChild(svgNode("line", { x1: margin.left, y1: baselineY, x2: width - margin.right, y2: baselineY, class: "ratio-baseline" }));

    const line = ratioRows.map((row, index) => `${index ? "L" : "M"}${x(row.d).toFixed(2)},${y(row.ratio).toFixed(2)}`).join(" ");
    const area = `${line} L${x(ratioRows[ratioRows.length - 1].d).toFixed(2)},${baselineY.toFixed(2)} L${x(ratioRows[0].d).toFixed(2)},${baselineY.toFixed(2)} Z`;
    svg.appendChild(svgNode("path", { d: area, class: "ratio-area" }));
    svg.appendChild(svgNode("path", { d: line, class: "ratio-line" }));

    const labelCount = 5;
    for (let index = 0; index < labelCount; index += 1) {
      const rowIndex = Math.round((ratioRows.length - 1) * index / (labelCount - 1));
      const row = ratioRows[rowIndex];
      const label = svgNode("text", {
        x: x(row.d),
        y: height - 13,
        class: "market-axis",
        "text-anchor": index === 0 ? "start" : index === labelCount - 1 ? "end" : "middle",
      });
      label.textContent = dateLabel(row.d, false);
      svg.appendChild(label);
    }

    const crosshair = svgNode("line", { y1: margin.top, y2: height - margin.bottom, class: "ratio-crosshair", visibility: "hidden" });
    const focusDot = svgNode("circle", { r: 4.5, class: "ratio-focus-dot", visibility: "hidden" });
    svg.appendChild(crosshair);
    svg.appendChild(focusDot);
    stage.appendChild(svg);
    const tooltip = document.createElement("div");
    tooltip.id = "ratio-tooltip";
    tooltip.className = "chart-tooltip ratio-tooltip";
    tooltip.hidden = true;
    stage.appendChild(tooltip);

    const latest = ratioRows[ratioRows.length - 1];
    const latestNode = $("ratio-latest");
    if (latestNode) {
      latestNode.textContent = `${number(latest.ratio, 4)}× · ${percent((latest.ratio - 1) * 100, 2)}${latest.spotHeld ? ` · spot ${dateLabel(latest.spotDate, false)}` : ""}`;
      latestNode.classList.toggle("positive", latest.ratio >= 1);
      latestNode.classList.toggle("negative", latest.ratio < 1);
    }

    function focusAt(index, pointerX, pointerY) {
      const bounded = Math.max(0, Math.min(index, ratioRows.length - 1));
      state.ratioFocusIndex = bounded;
      const row = ratioRows[bounded];
      const px = x(row.d);
      const py = y(row.ratio);
      crosshair.setAttribute("x1", px);
      crosshair.setAttribute("x2", px);
      crosshair.setAttribute("visibility", "visible");
      focusDot.setAttribute("cx", px);
      focusDot.setAttribute("cy", py);
      focusDot.setAttribute("visibility", "visible");
      tooltip.innerHTML = [
        `<div class="tooltip-date">${dateLabel(row.d, true).toUpperCase()}</div>`,
        `<div class="tooltip-row"><span>Perp / spot</span><strong>${number(row.ratio, 4)}×</strong></div>`,
        `<div class="tooltip-row"><span>Perp vs spot</span><strong>${percent((row.ratio - 1) * 100, 2)}</strong></div>`,
        row.spotHeld ? `<p class="tooltip-precision">Spot reference held at ${dateLabel(row.spotDate, true)} cash close</p>` : "",
      ].join("");
      tooltip.hidden = false;
      const stageRect = stage.getBoundingClientRect();
      const cssX = pointerX == null ? px / width * stageRect.width : pointerX;
      const cssY = pointerY == null ? py / height * stageRect.height : pointerY;
      tooltip.style.left = `${Math.min(Math.max(cssX + 14, 8), stageRect.width - 243)}px`;
      tooltip.style.top = `${Math.min(Math.max(cssY - 58, 8), stageRect.height - tooltip.offsetHeight - 8)}px`;
      text("ratio-live", `${row.d}. Perp long divided by spot long is ${number(row.ratio, 4)}. Perp cumulative return versus spot is ${percent((row.ratio - 1) * 100, 2)}.${row.spotHeld ? ` Spot reference is held at the ${row.spotDate} cash close.` : ""}`);
    }

    svg.addEventListener("pointermove", (event) => {
      const rect = svg.getBoundingClientRect();
      const svgX = (event.clientX - rect.left) / rect.width * width;
      const timestamp = startMs + (svgX - margin.left) / plotWidth * span;
      let nearest = 0;
      let distance = Infinity;
      ratioRows.forEach((row, index) => {
        const current = Math.abs(new Date(`${row.d}T00:00:00Z`).getTime() - timestamp);
        if (current < distance) { nearest = index; distance = current; }
      });
      focusAt(nearest, event.clientX - rect.left, event.clientY - rect.top);
    });
    svg.addEventListener("pointerleave", () => {
      tooltip.hidden = true;
      crosshair.setAttribute("visibility", "hidden");
      focusDot.setAttribute("visibility", "hidden");
    });
    stage.onkeydown = (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? ratioRows.length - 1 : state.ratioFocusIndex + (event.key === "ArrowRight" ? 1 : -1);
      focusAt(next);
    };
    if (window.matchMedia("(max-width: 620px)").matches) {
      window.requestAnimationFrame(() => {
        const scroller = stage.closest(".chart-scroll");
        if (scroller) scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
      });
    }
  }

  function renderAllCharts() {
    renderChart();
    renderRatioChart();
  }

  function networkMarkup(deployments) {
    const networks = [...new Set(deployments.map((deployment) => deployment.network))];
    const badges = networks.map((network) => `<span class="network-badge">${escapeHtml(network)}</span>`).join("");
    if (networks.length <= 5) return `<div class="network-list">${badges}</div>`;
    return `<details class="network-details"><summary>${networks.length} networks</summary><div class="network-list">${badges}</div></details>`;
  }

  function contractLink(deployment, className) {
    const href = explorerUrl(deployment.network, deployment.address);
    const label = escapeHtml(deployment.address);
    if (!href) return `<span class="${className || "contract-link"}">${label}</span>`;
    return `<a class="${className || "contract-link"}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  }

  function contractMarkup(market) {
    const primary = market.primaryDeployment;
    const deployments = market.deployments || [];
    const uniqueAddresses = new Set(deployments.map((deployment) => deployment.address.toLowerCase())).size;
    const details = deployments.map((deployment) => (
      `<div class="contract-deployment"><span>${escapeHtml(deployment.network)}</span>${contractLink(deployment)}</div>`
    )).join("");
    return [
      `<div class="contract-primary"><span class="contract-network">${escapeHtml(primary.network)}</span>${contractLink(primary)}</div>`,
      deployments.length > 1 ? `<details class="contract-details"><summary>${deployments.length} deployments · ${uniqueAddresses} contract${uniqueAddresses === 1 ? "" : "s"}</summary><div class="contract-deployment-list">${details}</div></details>` : "",
    ].join("");
  }

  function priceMoney(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return "—";
    const digits = parsed >= 100 ? 2 : parsed >= 1 ? 3 : 5;
    return `$${parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
  }

  function depthMoney(value, complete) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return "—";
    return `${complete === false ? "≥ " : ""}${compactMoney(parsed)}`;
  }

  function directVenueMarkup(venue, marketIndex, venueIndex, isLive) {
    const orderBook = venue.kind === "orderBook";
    const reference = venue.kind === "referenceQuote";
    const quotedPool = venue.kind === "ammQuoteDepth";
    const live = Boolean(isLive || venue.liveObserved);
    const statusLabel = reference ? "Official reference" : live ? "Live direct" : "Direct snapshot";
    const statusClass = reference ? "reference" : live ? "live" : "snapshot";
    const time = timestampLabel(venue.observedAt);
    const spread = orderBook || reference || quotedPool
      ? `${number(venue.spreadBps, 1)} bps`
      : `${number(venue.feePct, 2)}% pool fee`;
    const buyDepth = reference ? priceMoney(venue.bestAsk) : orderBook || quotedPool ? depthMoney(venue.buyDepthUsd, venue.buyDepthComplete) : "Quote required";
    const sellDepth = reference ? priceMoney(venue.bestBid) : orderBook || quotedPool ? depthMoney(venue.sellDepthUsd, venue.sellDepthComplete) : "Quote required";
    const mintBurnVolume = Number(venue.mintBurnUsdVolume24h);
    const turnover = reference
      ? mintBurnVolume > 0 ? compactMoney(mintBurnVolume) : "—"
      : compactMoney(venue.quoteVolume24hUsd);
    const tvl = reference ? "Unmeasured" : venue.poolTvlUsd == null ? "—" : compactMoney(venue.poolTvlUsd);
    const tradeLabel = reference ? "Trade via Uniswap ↗" : `${escapeHtml(venue.pair)} ↗`;
    const sourceLabel = reference ? "Official Robinhood price" : venue.statsUrl ? "Pool contract" : "Source";
    const statsLink = venue.statsUrl
      ? ` · <a href="${escapeHtml(venue.statsUrl)}" target="_blank" rel="noopener noreferrer">24h pool stats ↗</a>`
      : "";
    return `<div id="direct-venue-${marketIndex}-${venueIndex}" class="direct-venue-row${reference ? " reference-row" : ""}" role="row">
      <div class="direct-venue-cell venue" role="cell">
        <div><i class="venue-state ${statusClass}" aria-hidden="true"></i><strong>${escapeHtml(venue.venue)}</strong><span class="venue-status">${statusLabel}</span></div>
        <a href="${escapeHtml(venue.tradeUrl || venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">${tradeLabel}</a>
      </div>
      <div class="direct-venue-cell price" role="cell"><strong>${priceMoney(venue.midPrice || venue.lastPrice)}</strong><small>${reference ? "Token-equivalent mid" : quotedPool ? "Executable quote mid" : orderBook ? "Mid" : "Pool price"}</small></div>
      <div class="direct-venue-cell spread" role="cell"><strong>${spread}</strong><small>${reference ? "Official bid / ask" : quotedPool ? `Quoted · ${number(venue.feePct, 2)}% fee` : orderBook ? "Bid / ask" : "AMM"}</small></div>
      <div class="direct-venue-cell buy-depth" role="cell"><strong>${buyDepth}</strong><small>${reference ? "Reference ask" : quotedPool ? "Quoted to +2%" : orderBook ? "Asks ≤ +2%" : "Pool quote needed"}</small></div>
      <div class="direct-venue-cell sell-depth" role="cell"><strong>${sellDepth}</strong><small>${reference ? "Reference bid" : quotedPool ? "Quoted to −2%" : orderBook ? "Bids ≥ −2%" : "Pool quote needed"}</small></div>
      <div class="direct-venue-cell turnover" role="cell"><strong>${turnover}</strong><small>${reference ? "Mint / burn, not route volume" : "24h turnover"}</small></div>
      <div class="direct-venue-cell pool-tvl" role="cell"><strong>${tvl}</strong><small>${reference ? "Uniswap / Pleiades route" : quotedPool ? "Direct V3 pool" : orderBook ? "Order book" : "Pool TVL"}</small></div>
      <span class="venue-source"><a href="${escapeHtml(venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">${sourceLabel} · ${escapeHtml(time)} UTC ↗</a>${statsLink}</span>
    </div>`;
  }

  function directVenueTableMarkup(market, marketIndex) {
    const venues = Array.isArray(market.directVenues) ? market.directVenues : [];
    if (!venues.length) {
      return '<div class="direct-venue-empty">No public direct venue book or major-quote DEX pool is indexed for this wrapper.</div>';
    }
    return `<div class="direct-venue-table" role="table" aria-label="${escapeHtml(market.tokenSymbol)} direct venue price and liquidity">
      <div class="direct-venue-head" role="row">
        <span role="columnheader">Venue / pair</span><span role="columnheader">Price</span><span role="columnheader">Spread / fee</span><span role="columnheader">Buy liquidity</span><span role="columnheader">Sell liquidity</span><span role="columnheader">24h</span><span role="columnheader">Pool TVL</span>
      </div>
      <div class="direct-venue-rows" role="rowgroup">${venues.map((venue, venueIndex) => directVenueMarkup(venue, marketIndex, venueIndex, false)).join("")}</div>
    </div>`;
  }

  function onchainRowMarkup(market, index) {
    const issuerClass = String(market.issuer || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    const volume = Number(market.directVenueVolumeUsd);
    const venues = Array.isArray(market.directVenues) ? market.directVenues : [];
    const books = venues.filter((venue) => venue.kind === "orderBook").length;
    const pools = venues.filter((venue) => venue.kind === "ammPool" || venue.kind === "ammQuoteDepth").length;
    const references = venues.filter((venue) => venue.kind === "referenceQuote").length;
    const coverage = [books ? `${books} book${books === 1 ? "" : "s"}` : "", pools ? `${pools} pool${pools === 1 ? "" : "s"}` : "", references ? `${references} route · liquidity unmeasured` : ""].filter(Boolean).join(" · ");
    const volumeLabel = Number.isFinite(volume) && volume > 0 ? compactMoney(volume) : references ? "Volume unmeasured" : "No direct feed";
    const volumeTitle = Number.isFinite(volume) && volume > 0
      ? `$${volume.toLocaleString("en-US", { maximumFractionDigits: 2 })}`
      : references ? "Route volume has not been measured" : "No directly observed venue volume";
    const issuerUrl = market.issuerUrl || market.sourceUrl;
    return `<div class="onchain-market-row issuer-${issuerClass}${market.preferred ? " preferred-market" : ""}" role="row">
      <div class="onchain-cell token" role="cell">
        <div class="onchain-token"><i class="issuer-mark" aria-hidden="true"></i><strong>${escapeHtml(market.tokenSymbol)}</strong><a href="${escapeHtml(issuerUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(market.issuer)} ↗</a>${market.preferred ? '<span class="preferred-badge">Preferred</span>' : ""}</div>
        <span class="onchain-structure">${escapeHtml(market.legalStructure || "Issuer-linked token")}</span>
      </div>
      <div class="onchain-cell networks" role="cell">${networkMarkup(market.deployments || [])}</div>
      <div class="onchain-cell contracts" role="cell">${contractMarkup(market)}</div>
      <div class="onchain-cell volume onchain-metric" role="cell"><strong title="${escapeHtml(volumeTitle)}">${volumeLabel}</strong><small>${references && !(volume > 0) ? "Route exists; amount unknown" : "Queried venues only"}</small></div>
      <div class="onchain-cell liquidity onchain-metric" role="cell"><strong>${venues.length || "—"}</strong><small>${coverage || "No public feed"}</small></div>
      ${directVenueTableMarkup(market, index)}
    </div>`;
  }

  function cexMarketRowMarkup(venue, index) {
    const listed = venue.listed !== false && venue.kind !== "unavailable";
    const leader = Boolean(venue.marketLeader);
    const rank = venue.reportedVolumeRank ? `#${venue.reportedVolumeRank}` : "—";
    const trade = venue.tradeUrl || venue.sourceUrl;
    return `<div class="venue-split-row cex-market-row${leader ? " market-leader" : ""}" role="row">
      <div class="split-cell venue" role="cell">
        <span class="venue-class-badge cex">CEX</span>
        <strong>${escapeHtml(venue.venue)}</strong>
        ${leader ? '<span class="leader-badge">Volume leader</span>' : ""}
        ${trade ? `<a href="${escapeHtml(trade)}" target="_blank" rel="noopener noreferrer">${escapeHtml(venue.pair)} ↗</a>` : `<span>${escapeHtml(venue.pair)}</span>`}
      </div>
      <div class="split-cell product" role="cell"><strong>${escapeHtml(venue.product || "—")}</strong><small>${escapeHtml(venue.productDetail || "")}</small></div>
      <div class="split-cell rank" role="cell"><strong>${rank}</strong><small>Among named CEXs</small></div>
      <div class="split-cell price" role="cell"><strong>${listed ? priceMoney(venue.midPrice || venue.lastPrice) : "Unavailable"}</strong><small>${listed ? `${number(venue.spreadBps, 1)} bps spread` : escapeHtml(venue.status || "No direct pair")}</small></div>
      <div class="split-cell buy-depth" role="cell"><strong>${listed ? depthMoney(venue.buyDepthUsd, venue.buyDepthComplete) : "—"}</strong><small>Asks ≤ +2%</small></div>
      <div class="split-cell sell-depth" role="cell"><strong>${listed ? depthMoney(venue.sellDepthUsd, venue.sellDepthComplete) : "—"}</strong><small>Bids ≥ −2%</small></div>
      <div class="split-cell turnover" role="cell"><strong>${listed ? compactMoney(venue.quoteVolume24hUsd) : "—"}</strong><small>Venue-reported 24h</small></div>
      <span class="split-source">${venue.sourceUrl ? `<a href="${escapeHtml(venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">Direct API · ${escapeHtml(timestampLabel(venue.observedAt))} UTC ↗</a>` : `Checked ${escapeHtml(timestampLabel(venue.observedAt))} UTC`}</span>
    </div>`;
  }

  function tokenContractForDex(market, venue) {
    if (venue.assetContract) return { network: venue.network || market.primaryDeployment.network, address: venue.assetContract };
    const deployments = market.deployments || [];
    const matched = deployments.find((deployment) => deployment.network === venue.network);
    return matched || market.primaryDeployment;
  }

  function accountExplorerUrl(network, address) {
    const encoded = encodeURIComponent(address);
    const routes = {
      "Robinhood Chain": `https://robinhoodchain.blockscout.com/address/${encoded}`,
      Ethereum: `https://etherscan.io/address/${encoded}`,
      Solana: `https://solscan.io/account/${encoded}`,
      HyperEVM: `https://hyperevmscan.io/address/${encoded}`,
      Arbitrum: `https://arbiscan.io/address/${encoded}`,
      "BNB Chain": `https://bscscan.com/address/${encoded}`,
      Base: `https://basescan.org/address/${encoded}`,
      Optimism: `https://optimistic.etherscan.io/address/${encoded}`,
      Mantle: `https://mantlescan.xyz/address/${encoded}`,
      "X Layer": `https://www.oklink.com/xlayer/address/${encoded}`,
    };
    return routes[network] || "";
  }

  function dexContractMarkup(market, venue) {
    const token = tokenContractForDex(market, venue);
    const tokenMarkup = token ? contractLink(token, "dex-contract-link") : "—";
    const routeContracts = Array.isArray(venue.routeContracts) ? venue.routeContracts : [];
    const routeMarkup = routeContracts.length
      ? `<details class="dex-route-details"><summary>${routeContracts.length} routed pool contract${routeContracts.length === 1 ? "" : "s"}</summary><div>${routeContracts.map((route) => `<div class="dex-route-contract"><span>${escapeHtml(route.venue)}</span><a href="${escapeHtml(route.explorerUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(route.address)}</a></div>`).join("")}</div></details>`
      : venue.poolAddress
        ? `<div class="dex-route-contract"><span>Pool</span><a href="${escapeHtml(accountExplorerUrl(venue.network || (token && token.network), venue.poolAddress) || venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(venue.poolAddress)}</a></div>`
        : '<span class="contract-missing">No pool contract reported</span>';
    return `<div class="dex-contract-stack">
      <div class="dex-token-contract"><span>Token contract · ${escapeHtml(token ? token.network : venue.network || "Unknown")}</span>${tokenMarkup}</div>
      <div class="dex-pool-contracts"><span>Pool / route contract${routeContracts.length === 1 ? "" : "s"}</span>${routeMarkup}</div>
    </div>`;
  }

  function dexQuoteLadderMarkup(venue) {
    const ladder = Array.isArray(venue.quoteLadder) ? venue.quoteLadder : [];
    if (!ladder.length) return "";
    return `<div class="dex-quote-ladder"><span>Round-trip executable cost</span><div>${ladder.map((row) => `<span><b>${compactMoney(row.notionalUsd)}</b>${number(row.roundTripCostBps, 1)} bps</span>`).join("")}</div></div>`;
  }

  function dexMarketRowMarkup(entry, index) {
    const { market, venue } = entry;
    const aggregator = venue.kind === "aggregatorQuote";
    const quoted = venue.kind === "ammQuoteDepth";
    const execution = aggregator ? `${number(venue.spreadBps, 1)} bps` : quoted ? `${number(venue.spreadBps, 1)} bps` : `${number(venue.feePct, 2)}% fee`;
    const executionLabel = aggregator ? "$1k round trip" : quoted ? "Direct quoted spread" : "Pool fee";
    return `<div class="venue-split-row dex-market-row${aggregator ? " routed-dex" : ""}" role="row">
      <div class="split-cell venue" role="cell">
        <span class="venue-class-badge dex">DEX</span>
        <strong>${escapeHtml(venue.venue)}</strong>
        ${aggregator ? '<span class="route-badge">Aggregated route</span>' : ""}
        <a href="${escapeHtml(venue.tradeUrl || venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(venue.pair)} ↗</a>
        <small>${escapeHtml(market.tokenSymbol)} · ${escapeHtml(market.issuer)}</small>
      </div>
      <div class="split-cell dex-contracts" role="cell">${dexContractMarkup(market, venue)}</div>
      <div class="split-cell price" role="cell"><strong>${priceMoney(venue.midPrice || venue.lastPrice)}</strong><small>${aggregator ? "Executable buy quote" : "Observed route mid"}</small></div>
      <div class="split-cell spread" role="cell"><strong>${execution}</strong><small>${executionLabel}</small></div>
      <div class="split-cell turnover" role="cell"><strong>${Number(venue.quoteVolume24hUsd) > 0 ? compactMoney(venue.quoteVolume24hUsd) : "Not reported"}</strong><small>DEX-only 24h</small></div>
      <div class="split-cell pool-tvl" role="cell"><strong>${venue.poolTvlUsd == null ? "Not reported" : compactMoney(venue.poolTvlUsd)}</strong><small>Direct pool TVL</small></div>
      ${dexQuoteLadderMarkup(venue)}
      <span class="split-source"><a href="${escapeHtml(venue.sourceUrl)}" target="_blank" rel="noopener noreferrer">Direct route source · ${escapeHtml(timestampLabel(venue.observedAt))} UTC ↗</a>${venue.statsUrl ? ` · <a href="${escapeHtml(venue.statsUrl)}" target="_blank" rel="noopener noreferrer">pool stats ↗</a>` : ""}</span>
    </div>`;
  }

  function venueSplitMarkup(cexMarkets, markets, symbol) {
    const cexRows = [...cexMarkets].sort((left, right) => {
      const listedDifference = Number(right.listed !== false) - Number(left.listed !== false);
      return listedDifference || Number(right.quoteVolume24hUsd || 0) - Number(left.quoteVolume24hUsd || 0);
    });
    let listedRank = 0;
    cexRows.forEach((venue) => {
      if (venue.listed !== false && venue.kind === "orderBook") listedRank += 1;
      venue.reportedVolumeRank = venue.listed !== false && venue.kind === "orderBook" ? listedRank : null;
      venue.marketLeader = venue.reportedVolumeRank === 1;
    });
    const dexRows = [];
    markets.forEach((market) => {
      (market.directVenues || []).forEach((venue) => {
        if (["ammPool", "ammQuoteDepth", "aggregatorQuote"].includes(venue.kind)) dexRows.push({ market, venue });
      });
    });
    dexRows.sort((left, right) => {
      if (left.venue.kind === "aggregatorQuote" && right.venue.kind !== "aggregatorQuote") return -1;
      if (right.venue.kind === "aggregatorQuote" && left.venue.kind !== "aggregatorQuote") return 1;
      return Number(right.venue.quoteVolume24hUsd || 0) - Number(left.venue.quoteVolume24hUsd || 0);
    });
    return `<div class="venue-split-shell">
      <section class="venue-class-section cex-section" aria-labelledby="cex-market-title">
        <header><div><span class="venue-class-kicker">Centralized exchanges</span><h3 id="cex-market-title">CEX markets</h3></div><p>Binance · Bitget · Bybit · OKX<br>ranked only by each venue’s reported 24h turnover</p></header>
        <div class="venue-split-table cex-split-table" role="table" aria-label="${escapeHtml(symbol)} centralized exchange markets">
          <div class="venue-split-head" role="row"><span>Venue / pair</span><span>Token product</span><span>Rank</span><span>Price / spread</span><span>Buy depth</span><span>Sell depth</span><span>24h volume</span></div>
          <div role="rowgroup">${cexRows.map(cexMarketRowMarkup).join("")}</div>
        </div>
      </section>
      <section class="venue-class-section dex-section" aria-labelledby="dex-market-title">
        <header><div><span class="venue-class-kicker">On-chain execution</span><h3 id="dex-market-title">DEX markets</h3></div><p>Every route is tied to an exact token contract<br>and pool or routed AMM contract</p></header>
        <div class="venue-split-table dex-split-table" role="table" aria-label="${escapeHtml(symbol)} decentralized exchange markets and contracts">
          <div class="venue-split-head" role="row"><span>Venue / pair</span><span>Token + route contracts</span><span>Price</span><span>Execution</span><span>DEX 24h</span><span>Pool TVL</span></div>
          <div role="rowgroup">${dexRows.length ? dexRows.map(dexMarketRowMarkup).join("") : '<div class="direct-venue-empty">No contract-backed DEX route is currently measured.</div>'}</div>
        </div>
      </section>
    </div>`;
  }

  function liveBookMetrics(snapshot, depth, ticker) {
    const bids = (depth.bids || []).map(([price, quantity]) => [Number(price), Number(quantity)]).sort((a, b) => b[0] - a[0]);
    const asks = (depth.asks || []).map(([price, quantity]) => [Number(price), Number(quantity)]).sort((a, b) => a[0] - b[0]);
    if (!bids.length || !asks.length) throw new Error("empty direct order book");
    const bestBid = bids[0][0];
    const bestAsk = asks[0][0];
    const mid = (bestBid + bestAsk) / 2;
    const band = Number(snapshot.depthBandPct || 2) / 100;
    const lower = mid * (1 - band);
    const upper = mid * (1 + band);
    return {
      ...snapshot,
      lastPrice: Number(ticker.lastPrice),
      bestBid,
      bestAsk,
      midPrice: mid,
      spreadBps: (bestAsk / bestBid - 1) * 10000,
      buyDepthUsd: asks.filter(([price]) => price <= upper).reduce((sum, [price, quantity]) => sum + price * quantity, 0),
      sellDepthUsd: bids.filter(([price]) => price >= lower).reduce((sum, [price, quantity]) => sum + price * quantity, 0),
      buyDepthComplete: asks[asks.length - 1][0] >= upper,
      sellDepthComplete: bids[bids.length - 1][0] <= lower,
      quoteVolume24hUsd: Number(ticker.quoteVolume),
      observedAt: new Date(Number(ticker.closeTime)).toISOString(),
    };
  }

  async function refreshDirectVenue(venue) {
    if (venue.liveAdapter === "binanceSpot") {
      const symbol = `${venue.baseSymbol}USDT`;
      const [depth, ticker] = await Promise.all([
        json(`https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=1000`),
        json(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`),
      ]);
      return { ...liveBookMetrics(venue, depth, ticker), liveObserved: true };
    }
    if (venue.liveAdapter === "bitgetSpot") {
      const symbol = venue.apiSymbol || `${venue.baseSymbol}USDT`;
      const [depthPayload, tickerPayload] = await Promise.all([
        json(`https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${encodeURIComponent(symbol)}&type=step0&limit=150`),
        json(`https://api.bitget.com/api/v2/spot/market/tickers?symbol=${encodeURIComponent(symbol)}`),
      ]);
      const ticker = tickerPayload.data[0];
      return { ...liveBookMetrics(venue, depthPayload.data, {
        lastPrice: ticker.lastPr,
        quoteVolume: ticker.usdtVolume || ticker.quoteVolume,
        closeTime: ticker.ts || tickerPayload.requestTime,
      }), liveObserved: true };
    }
    if (venue.liveAdapter === "bybitSpot") {
      const symbol = venue.apiSymbol || `${venue.baseSymbol}USDT`;
      const [depthPayload, tickerPayload] = await Promise.all([
        json(`https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(symbol)}&limit=200`),
        json(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(symbol)}`),
      ]);
      const ticker = tickerPayload.result.list[0];
      return { ...liveBookMetrics(venue, { bids: depthPayload.result.b, asks: depthPayload.result.a }, {
        lastPrice: ticker.lastPrice,
        quoteVolume: ticker.turnover24h,
        closeTime: tickerPayload.time,
      }), liveObserved: true };
    }
    if (venue.liveAdapter === "okxSpot") {
      const symbol = venue.apiSymbol;
      const [depthPayload, tickerPayload] = await Promise.all([
        json(`https://www.okx.com/api/v5/market/books?instId=${encodeURIComponent(symbol)}&sz=400`),
        json(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(symbol)}`),
      ]);
      const book = depthPayload.data[0];
      const ticker = tickerPayload.data[0];
      return { ...liveBookMetrics(venue, {
        bids: book.bids.map((row) => row.slice(0, 2)),
        asks: book.asks.map((row) => row.slice(0, 2)),
      }, {
        lastPrice: ticker.last,
        quoteVolume: ticker.volCcy24h,
        closeTime: ticker.ts,
      }), liveObserved: true };
    }
    if (venue.liveAdapter === "meteoraDlmm") {
      const pool = await json(venue.sourceUrl);
      const rawPrice = Number(pool.current_price);
      return {
        ...venue,
        lastPrice: venue.targetSide === "y" ? 1 / rawPrice : rawPrice,
        poolTvlUsd: Number(pool.tvl),
        quoteVolume24hUsd: Number(pool.volume && pool.volume["24h"]),
        feePct: Number(pool.dynamic_fee_pct || pool.pool_config && pool.pool_config.base_fee_pct || 0),
        observedAt: new Date().toISOString(),
        liveObserved: true,
      };
    }
    return null;
  }

  async function renderVenueSplit(data, markets, rowsNode, stampNode, preferredNode) {
    const cexMarkets = Array.isArray(data.onchainSpot.cexMarkets) ? data.onchainSpot.cexMarkets : [];
    const table = $("onchain-table");
    const title = $("onchain-title");
    const subtitle = $("onchain-subtitle");
    const note = $("onchain-note");
    if (table) table.classList.add("venue-split-mode");
    if (title) title.textContent = `${data.symbol} Tokenized Spot Markets`;
    if (subtitle) subtitle.textContent = "CEX order books and contract-backed DEX routes shown separately";
    if (note) note.innerHTML = "<strong>CEX volume and DEX liquidity are never combined.</strong> CEX ranks use venue-reported 24-hour quote turnover from Binance, Bitget, Bybit, and OKX. DEX rows identify both the asset token contract and the exact pool or AMM route contracts. Order-book depth is resting dollar notional within 2% of mid. DEX quote costs, pool TVL, and indexed pool-event volume are separate measures and are never treated as CEX turnover.";
    rowsNode.innerHTML = venueSplitMarkup(cexMarkets, markets, data.symbol);
    const leader = [...cexMarkets].filter((venue) => venue.listed !== false).sort((left, right) => Number(right.quoteVolume24hUsd || 0) - Number(left.quoteVolume24hUsd || 0))[0];
    if (preferredNode) preferredNode.textContent = leader ? `CEX volume leader · ${leader.venue} ${leader.pair} · ${compactMoney(leader.quoteVolume24hUsd)}` : "No live CEX leader";
    capVenueTables(rowsNode);

    const refreshes = cexMarkets.map((venue, index) => {
      if (!venue.liveAdapter) return Promise.resolve(null);
      return refreshDirectVenue(venue).then((refreshed) => {
        if (refreshed) cexMarkets[index] = refreshed;
        return refreshed;
      });
    });
    const results = await Promise.allSettled(refreshes);
    const liveCount = results.filter((result) => result.status === "fulfilled" && result.value).length;
    rowsNode.innerHTML = venueSplitMarkup(cexMarkets, markets, data.symbol);
    const refreshedLeader = [...cexMarkets].filter((venue) => venue.listed !== false).sort((left, right) => Number(right.quoteVolume24hUsd || 0) - Number(left.quoteVolume24hUsd || 0))[0];
    if (preferredNode) preferredNode.textContent = refreshedLeader ? `CEX volume leader · ${refreshedLeader.venue} ${refreshedLeader.pair} · ${compactMoney(refreshedLeader.quoteVolume24hUsd)}` : "No live CEX leader";
    capVenueTables(rowsNode);
    const listedCount = cexMarkets.filter((venue) => venue.listed !== false && venue.kind === "orderBook").length;
    if (stampNode) stampNode.textContent = `${listedCount} listed CEX market${listedCount === 1 ? "" : "s"} · ${liveCount} refreshed in browser · DEX contracts verified ${timestampLabel(data.onchainSpot.generatedAt)} UTC`;
  }

  function capVenueTables(scope) {
    if (!window.matchMedia || !window.matchMedia("(max-width: 720px)").matches) return;
    const expanded = new Set((scope.dataset.venuesExpanded || "").split(",").filter(Boolean));
    scope.querySelectorAll(".venue-split-table").forEach((table) => {
      const key = table.classList.contains("cex-split-table") ? "cex" : "dex";
      const rows = table.querySelector('[role="rowgroup"]');
      if (!rows) return;
      const count = rows.children.length;
      if (count <= 3 || expanded.has(key)) return;
      table.classList.add("is-capped");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "venue-rows-toggle";
      button.textContent = `Show all ${count} venues`;
      button.addEventListener("click", () => {
        table.classList.remove("is-capped");
        button.remove();
        const nowExpanded = new Set((scope.dataset.venuesExpanded || "").split(",").filter(Boolean));
        nowExpanded.add(key);
        scope.dataset.venuesExpanded = [...nowExpanded].join(",");
      });
      table.after(button);
    });
  }

  async function renderOnchainMarkets(data) {
    const rowsNode = $("onchain-market-rows");
    const stampNode = $("onchain-live-stamp");
    const preferredNode = $("onchain-preferred");
    if (!rowsNode) return;
    const markets = data.onchainSpot && Array.isArray(data.onchainSpot.markets) ? data.onchainSpot.markets : [];
    const cexMarkets = data.onchainSpot && Array.isArray(data.onchainSpot.cexMarkets) ? data.onchainSpot.cexMarkets : [];
    if (data.onchainSpot && data.onchainSpot.venueSplit && (data.assetClass !== "crypto" || markets.length || cexMarkets.length)) {
      await renderVenueSplit(data, markets, rowsNode, stampNode, preferredNode);
      return;
    }
    if (!markets.length) {
      if (data.assetClass === "crypto") {
        const title = $("onchain-title");
        const subtitle = $("onchain-subtitle");
        if (title) title.textContent = `${data.symbol} Native Spot`;
        if (subtitle) subtitle.textContent = "The native token is the spot asset; no tokenized equity wrapper is required";
        rowsNode.innerHTML = `<div class="onchain-empty">${data.symbol} spot returns use the native ${data.spotReferenceSymbol} USD market directly.</div>`;
        if (preferredNode) preferredNode.textContent = "Native spot asset";
        if (stampNode) stampNode.textContent = "Bitfinex USD reference";
      } else {
        rowsNode.innerHTML = '<div class="onchain-empty">No verified on-chain spot wrapper found in the indexed issuer registries.</div>';
        if (preferredNode) preferredNode.textContent = "No indexed wrapper";
        if (stampNode) stampNode.textContent = "Registries checked";
      }
      return;
    }
    const preferred = markets.find((market) => market.preferred);
    if (preferredNode) {
      preferredNode.textContent = preferred
        ? `Preferred by direct 24h turnover · ${preferred.tokenSymbol} / ${preferred.issuer}`
        : "No direct volume-ranked preference";
    }
    rowsNode.innerHTML = markets.map(onchainRowMarkup).join("");

    const liveRequests = [];
    markets.forEach((market, marketIndex) => {
      (market.directVenues || []).forEach((venue, venueIndex) => {
        if (!venue.liveAdapter) return;
        liveRequests.push(
          refreshDirectVenue(venue).then((refreshed) => {
            const node = $(`direct-venue-${marketIndex}-${venueIndex}`);
            if (node && refreshed) {
              market.directVenues[venueIndex] = refreshed;
              const replacement = document.createElement("div");
              replacement.innerHTML = directVenueMarkup(refreshed, marketIndex, venueIndex, true);
              node.replaceWith(replacement.firstElementChild);
            }
            return refreshed;
          })
        );
      });
    });
    const liveResults = await Promise.allSettled(liveRequests);
    const liveCount = liveResults.filter((result) => result.status === "fulfilled" && result.value).length;
    markets.forEach((market) => {
      market.directVenueVolumeUsd = (market.directVenues || []).reduce(
        (sum, venue) => sum + (Number(venue.quoteVolume24hUsd) || 0),
        0
      );
    });
    markets.sort((left, right) => Number(right.directVenueVolumeUsd || 0) - Number(left.directVenueVolumeUsd || 0));
    let assignedPreferred = false;
    markets.forEach((market, index) => {
      const hasVolume = Number(market.directVenueVolumeUsd || 0) > 0;
      market.volumeRank = hasVolume ? index + 1 : null;
      market.preferred = !assignedPreferred && hasVolume;
      assignedPreferred = assignedPreferred || market.preferred;
    });
    rowsNode.innerHTML = markets.map(onchainRowMarkup).join("");
    const refreshedPreferred = markets.find((market) => market.preferred);
    if (preferredNode) {
      preferredNode.textContent = refreshedPreferred
        ? `Preferred by measured 24h turnover · ${refreshedPreferred.tokenSymbol} / ${refreshedPreferred.issuer}`
        : "No volume-ranked preference";
    }
    if (stampNode) {
      const snapshotTime = data.onchainSpot && data.onchainSpot.generatedAt
        ? timestampLabel(data.onchainSpot.generatedAt)
        : "unknown";
      stampNode.textContent = liveCount
        ? `Direct snapshot ${snapshotTime} UTC · ${liveCount} live venue feed${liveCount === 1 ? "" : "s"}`
        : `Direct venue snapshot ${snapshotTime} UTC`;
    }
  }

  function wireRanges() {
    document.querySelectorAll("[data-range]").forEach((button) => {
      button.addEventListener("click", () => {
        state.range = button.dataset.range;
        document.querySelectorAll("[data-range]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
        renderAllCharts();
      });
    });
  }

  function wireDistributionCenter() {
    document.querySelectorAll("[data-distribution-center]").forEach((button) => {
      button.addEventListener("click", () => {
        const center = button.dataset.distributionCenter;
        if (center !== "spot" && center !== "perp") return;
        state.distributionCenter = center;
        document.querySelectorAll("[data-distribution-center]").forEach((item) => {
          item.setAttribute("aria-pressed", String(item === button));
        });
        renderChart();
      });
    });
  }

  async function initialize() {
    if (!slug) return;
    wireRanges();
    wireDistributionCenter();
    if (window.matchMedia && window.matchMedia("(max-width: 720px)").matches) {
      document.querySelectorAll(".legend-details[open]").forEach((node) => node.removeAttribute("open"));
    }
    try {
      const [universe, data] = await Promise.all([
        json(marketAssetUrl("/assets/market-data/universe.json")),
        json(marketAssetUrl(`/assets/market-data/${slug}.json`)),
      ]);
      state.data = data;
      populateUniverse(universe);
      setupMarketSearch(universe);
      startLivePerpPrice(data);
      updateCopy(data);
      renderAllCharts();
      startLivePeerBasket(data);
      renderOnchainMarkets(data);
    } catch (error) {
      const stage = $("market-chart-stage");
      if (stage) stage.innerHTML = `<div class="chart-error">Market history unavailable.<br>${String(error.message || error)}</div>`;
      const ratioStage = $("ratio-chart-stage");
      if (ratioStage) ratioStage.innerHTML = '<div class="chart-error">Return ratio unavailable.</div>';
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize);
  else initialize();
})();
