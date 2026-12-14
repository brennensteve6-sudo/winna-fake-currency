// ==UserScript==
// @name         Winna.com Fake Currency & Live Stats Modifier
// @namespace    http://tampermonkey.net/
// @version      2.13
// @description  Persistent fake USD balance + live stats (profit/wagered/wins/losses/graph) for winna.com. Vertical slice of the Stake "Visual Balance & Live Stats Modifier" adapted to winna's real architecture: parent shell on winna.com (api2.winna.com wallets) + originals games in games-prod.winna.com iframes (originals.winna.com /<game>/play). Bets are sent to the server as 0, real results come back, and amounts/balance are restored locally. Balance goes up on wins, down on losses.
// @author       barcat89 (adapted from XaRTeCK's Stake.com Visual Balance & Live Stats Modifier, with AI assistance from Muse Ember)
// @match        *://winna.com/*
// @match        *://games-prod.winna.com/*
// @grant        none
// @run-at       document-start
// @license      CC-BY-NC-ND-4.0
// ==/UserScript==
// Created by barcat89
// Adapted from XaRTeCK's Stake.com Visual Balance & Live Stats Modifier
// With AI assistance from Muse Ember (OpenCode)

(function() {
    'use strict';

    try { window.__winnaFakeVersion = '2.13'; } catch (e) {}

    const HOST = location.hostname;
    const IS_PARENT = HOST === 'winna.com' || HOST === 'www.winna.com';
    const IS_GAME = HOST === 'games-prod.winna.com';
    if (!IS_PARENT && !IS_GAME) return;

    // === CONFIGURATION ===
    // Fake balance/stats are stored in USD. Coin amounts are derived per-coin
    // using exchange rates cached from /v1/payments/wallets responses.
    const BALANCE_KEY = 'winna_fake_balance_usd_v2';
    const STATS_KEY = 'winna_fake_stats_v2';
    const RATES_KEY = 'winna_fake_rates_v2';
    const DEFAULT_BALANCE_USD = 1000;
    const BASE_UNITS_PER_COIN = 1e8; // winna wallets use 8-decimal base units for every coin
    const MSG_SRC = 'winna-fake-modifier';

    // === STORAGE HELPERS ===
    // In-memory cache first: on some browsers (e.g. Firefox mobile)
    // userscript localStorage reads/writes can be inconsistent, which made
    // the balance snap back to the starting value after every bet and the
    // stats/graph reset. The cache is the in-session source of truth;
    // localStorage persists it across page loads (best-effort).
    const _lsMem = {};
    function lsGet(key) {
        if (Object.prototype.hasOwnProperty.call(_lsMem, key)) return _lsMem[key];
        let v = null;
        try { v = localStorage.getItem(key); } catch (e) {}
        if (v !== null && v !== undefined) _lsMem[key] = v;
        return v;
    }
    function lsSet(key, val) {
        _lsMem[key] = val;
        try { localStorage.setItem(key, val); } catch (e) {}
    }

    function getFakeBalanceUSD() {
        const raw = lsGet(BALANCE_KEY);
        if (raw === null) return DEFAULT_BALANCE_USD;
        const v = parseFloat(raw);
        return isNaN(v) ? DEFAULT_BALANCE_USD : Math.max(0, v);
    }

    function setFakeBalanceUSD(usd) {
        const v = Math.max(0, parseFloat(usd) || 0);
        lsSet(BALANCE_KEY, String(v));
        if (IS_PARENT) {
            updateVisibleBalance(v);
            const input = document.getElementById('fake-balance-input-usd');
            if (input && document.activeElement !== input) input.value = v.toFixed(2);
            postSyncToFrames();
        }
        return v;
    }

    function getRates() {
        try { return JSON.parse(lsGet(RATES_KEY) || '{}'); } catch (e) { return {}; }
    }

    function setRates(rates) {
        lsSet(RATES_KEY, JSON.stringify(rates));
    }

    function getFakeStats() {
        const defaults = { profit: 0, wagered: 0, wins: 0, losses: 0, profitHistory: [0] };
        try {
            const parsed = JSON.parse(lsGet(STATS_KEY) || 'null');
            if (!parsed) return defaults;
            if (!Array.isArray(parsed.profitHistory) || parsed.profitHistory.length === 0) parsed.profitHistory = [0];
            return { ...defaults, ...parsed };
        } catch (e) { return defaults; }
    }

    function saveFakeStats(stats) {
        lsSet(STATS_KEY, JSON.stringify(stats));
    }

    let fakeStats = getFakeStats();

    function resetFakeStats() {
        fakeStats = { profit: 0, wagered: 0, wins: 0, losses: 0, profitHistory: [0] };
        saveFakeStats(fakeStats);
        if (IS_PARENT) renderStatsPanel();
    }

    // === CROSS-FRAME SYNC ===
    // Parent (winna.com) is authoritative for balance/stats. The game iframe
    // (games-prod.winna.com) keeps a localStorage mirror of balance+rates and
    // posts bet results to the parent, which replies with a sync message.
    function postToFrames(msg) {
        try {
            for (let i = 0; i < window.frames.length; i++) {
                try { window.frames[i].postMessage({ src: MSG_SRC, ...msg }, 'https://games-prod.winna.com'); } catch (e) {}
            }
        } catch (e) {}
    }

    function postSyncToFrames() {
        if (!IS_PARENT) return;
        postToFrames({ type: 'sync', balanceUSD: getFakeBalanceUSD(), rates: getRates() });
    }

    function postToParent(msg) {
        try { window.parent.postMessage({ src: MSG_SRC, ...msg }, 'https://winna.com'); } catch (e) {}
    }

    window.addEventListener('message', (event) => {
        try {
            const d = event.data;
            if (!d || d.src !== MSG_SRC) return;
            if (IS_PARENT && event.origin === 'https://games-prod.winna.com') {
                if (d.type === 'ready') postSyncToFrames();
                else if (d.type === 'bet-result') {
                    const betUSD = parseFloat(d.betUSD) || 0;
                    const profitUSD = parseFloat(d.profitUSD) || 0;
                    updateStatsAndHistoryUSD(betUSD, profitUSD, !!d.isWin);
                    setFakeBalanceUSD(getFakeBalanceUSD() + profitUSD);
                }
            } else if (IS_GAME && event.origin === 'https://winna.com') {
                if (d.type === 'sync') {
                    if (typeof d.balanceUSD === 'number') {
                        lsSet(BALANCE_KEY, String(Math.max(0, d.balanceUSD)));
                    }
                    if (d.rates && typeof d.rates === 'object') setRates(d.rates);
                    patchGameStore();
                }
            }
        } catch (e) {}
    });

    if (IS_GAME) postToParent({ type: 'ready' });

    // === PARENT->GAME WALLET MESSAGE REWRITE ===
    // The winna shell posts wallet sync messages to the game iframe; after a
    // round settles it can send a validation update with balance "0"
    // (fiat_amount_mismatch) which zeroes the game's internal balance and
    // blocks further bets. Rewrite those balances to the fake USD value.
    // Capture phase + document-start registration runs before game handlers;
    // event.data is a mutable structured clone shared with later listeners.
    if (IS_GAME) {
        window.addEventListener('message', (event) => {
            try {
                if (event.origin !== 'https://winna.com') return;
                const d = event.data;
                if (!d || d.src === MSG_SRC || typeof d !== 'object') return;
                if (d.type === 'wallet_update' && d.data && typeof d.data === 'object') {
                    d.data.balance = getFakeBalanceUSD().toFixed(2);
                } else if (d.type === 'wallet_validation_update' && d.data && typeof d.data === 'object') {
                    d.data.balance = getFakeBalanceUSD().toFixed(2);
                    d.data.validation_unavailable = false;
                }
            } catch (e) {}
        }, true);
    }

    // === GAME STORE VALIDATION PATCH ===
    // Winna's shell now delivers wallet validation over a MessageChannel,
    // which a window 'message' listener cannot rewrite. When the real balance
    // and the fake balance disagree the store ends up with
    // validationBalanceUnavailable = true, and its hasExceedBalanceLimit
    // getter then treats ANY bet as too large ("Can't bet more than your
    // balance"). Patch the game's Vuex store directly so bet validation runs
    // against the fake balance.
    let _gameStore = null, _gameEl = null, _mutWrapDone = false;
    function getGameStore() {
        try {
            // Re-resolve when the app element changes (SPA remount / game swap),
            // otherwise a cached store from an unmounted app is patched forever.
            const el = document.getElementById('app') || document.body;
            if (el && el === _gameEl && _gameStore && _gameStore.state) return _gameStore;
            const app = el && el.__vue_app__;
            const store = app && app.config.globalProperties && app.config.globalProperties.$store;
            if (store && store.state) {
                if (store !== _gameStore) { _gameStore = store; _mutWrapDone = false; }
                _gameEl = el;
                return store;
            }
        } catch (e) {}
        return _gameStore;
    }

    // Belt and braces: wrap wallet-validation mutations so a validation
    // update carrying the real (tiny) balance cannot mark the wallet
    // unavailable again between interval ticks.
    function wrapValidationMutations(store) {
        if (_mutWrapDone) return;
        try {
            const muts = store._mutations;
            if (!muts) return;
            let matched = 0;
            for (const key of Object.keys(muts)) {
                if (!/validation/i.test(key)) continue;
                const arr = muts[key];
                if (!Array.isArray(arr)) continue;
                for (let i = 0; i < arr.length; i++) {
                    if (typeof arr[i] !== 'function' || arr[i].__winnaWrapped) continue;
                    const orig = arr[i];
                    const wrapped = function(payload) {
                        try {
                            if (payload && typeof payload === 'object') {
                                const fakeStr = getFakeBalanceUSD().toFixed(2);
                                payload.balance = fakeStr;
                                if ('unavailable' in payload) payload.unavailable = false;
                                if ('validation_unavailable' in payload) payload.validation_unavailable = false;
                            }
                        } catch (e) {}
                        return orig.apply(this, arguments);
                    };
                    wrapped.__winnaWrapped = true;
                    arr[i] = wrapped;
                }
                matched++;
            }
            if (matched) _mutWrapDone = true;
        } catch (e) {}
    }

    function patchGameStore() {
        if (!IS_GAME) return;
        try {
            const store = getGameStore();
            if (!store) return;
            wrapValidationMutations(store);
            const s = store.state;
            if (!s || !s.coin || !s.currency) return;
            const fake = getFakeBalanceUSD();
            const fakeStr = fake.toFixed(2);
            if (Math.abs((parseFloat(s.balance) || 0) - fake) > 1e-9) s.balance = fakeStr;
            if (s.validationBalance !== fakeStr) s.validationBalance = fakeStr;
            s.validationBalanceCoin = s.coin;
            s.validationBalanceCurrency = s.currency;
            s.validationBalanceUnavailable = false;
            s.validationBalanceWarningReason = null;
        } catch (e) {}
    }

    // === STATS (parent, USD-denominated) ===
    function updateStatsAndHistoryUSD(betUSD, profitUSD, isWin) {
        fakeStats.wagered += betUSD;
        if (isWin) fakeStats.wins++; else fakeStats.losses++;
        fakeStats.profit += profitUSD;
        fakeStats.profitHistory.push(fakeStats.profit);
        if (fakeStats.profitHistory.length > 500) fakeStats.profitHistory = fakeStats.profitHistory.slice(-500);
        saveFakeStats(fakeStats);
        if (IS_PARENT) renderStatsPanel();
        console.log(`[Winna Modifier] ${isWin ? 'WIN' : 'LOSS'} - Bet: $${betUSD.toFixed(2)}, Profit: ${profitUSD >= 0 ? '+' : ''}$${profitUSD.toFixed(2)} | Balance: $${getFakeBalanceUSD().toFixed(2)} | Total Profit: $${fakeStats.profit.toFixed(2)}`);
    }

    // === RESPONSE REWRITES (shapes verified against logged-in session) ===
    // api2 /v1/payments/wallets payload entries:
    // {coin,type,is_vault,balance:"6565",origin_amount:0.00006565,amount:0.09,currency:"USD",rate:1483.7165}
    function rewriteWallets(data) {
        try {
            const payload = data && data.response && data.response.payload;
            if (!Array.isArray(payload)) return data;
            const fakeUSD = getFakeBalanceUSD();
            const rates = getRates();
            let ratesChanged = false;
            for (const w of payload) {
                if (w && w.coin && typeof w.rate === 'number' && w.rate > 0) {
                    if (rates[w.coin] !== w.rate) { rates[w.coin] = w.rate; ratesChanged = true; }
                }
                if (!w || w.is_vault) continue;
                if (w.type && w.type !== 'CRYPTO') continue;
                const rate = w.rate;
                if (!rate || rate <= 0) continue;
                const coinAmt = fakeUSD / rate;
                w.origin_amount = coinAmt;
                w.balance = String(Math.round(coinAmt * BASE_UNITS_PER_COIN));
                w.amount = fakeUSD;
            }
            if (ratesChanged) { setRates(rates); if (IS_PARENT) postSyncToFrames(); }
        } catch (e) {}
        return data;
    }

    // api2 /v2/cashier/balances: {success:true, ..., crypto:[{id,currency:"ETH",balance:"6565"}]}
    function rewriteCashier(data) {
        try {
            const crypto = data && data.crypto;
            if (!Array.isArray(crypto)) return data;
            const fakeUSD = getFakeBalanceUSD();
            const rates = getRates();
            for (const c of crypto) {
                if (!c || !c.currency) continue;
                const rate = rates[c.currency];
                if (!rate || rate <= 0) continue;
                c.balance = String(Math.round((fakeUSD / rate) * BASE_UNITS_PER_COIN));
            }
        } catch (e) {}
        return data;
    }

    // originals.winna.com /user/balance: {balance:0.00597, coin:"ETH", currency:"USD"}
    // Balance is USD-denominated (matches ETH wallet USD value), NOT coin units.
    function rewriteOriginalsBalance(data) {
        try {
            const fakeUSD = getFakeBalanceUSD();
            if (data && typeof data.balance === 'number') data.balance = fakeUSD;
            else if (data && data.data && typeof data.data.balance === 'number') data.data.balance = fakeUSD;
        } catch (e) {}
        return data;
    }

    // originals.winna.com /<game>/data: {coin, demo, balance:<USD>, currency:"USD", multipliers, minWager, ...}
    // This is where the game gets its initial balance for bet validation.
    function rewriteGameData(data) {
        try {
            if (data && typeof data.balance === 'number') data.balance = getFakeBalanceUSD();
        } catch (e) {}
        return data;
    }

    // originals.winna.com /<game>/play response:
    // {coin,status,multiplier,wager,profit,balance,data:{...},liveBet,liveProfit}
    // All amounts are USD-denominated (currency:"USD"). Server played the round
    // for real (we sent bet=0); restore fake amounts. Always rewrite balance â€”
    // even for zero bets â€” so the real balance never overwrites the fake one.
    function rewritePlayResponse(data, betUSD, coinHint, perBet) {
        if (!data || typeof data !== 'object') return null;
        betUSD = parseFloat(betUSD) || 0;
        let profitUSD;
        if (betUSD > 0) {
            const mult = (typeof data.multiplier === 'number') ? data.multiplier : parseFloat(data.multiplier);
            const st = (typeof data.status === 'string') ? data.status.toLowerCase() : '';
            if (st === 'lose' || st === 'lost' || st === 'loss') {
                // Full stake lost. (Some games report the outcome multiplier
                // here, e.g. a Limbo crash point < 1, which must not be
                // mistaken for a payout multiplier.)
                profitUSD = -betUSD;
            } else if (!isNaN(mult)) {
                // Multiplier is bet-independent, so it stays valid even
                // though the server played the round for a zero bet.
                profitUSD = betUSD * mult - betUSD;
            } else if (typeof data.profit === 'number' && typeof data.wager === 'number' && data.wager > 0) {
                profitUSD = data.profit * (betUSD / data.wager);
            } else {
                profitUSD = (st === 'win' || st === 'won') ? 0 : -betUSD;
            }
        } else {
            profitUSD = 0;
        }
        const newFakeUSD = Math.max(0, getFakeBalanceUSD() + profitUSD);
        lsSet(BALANCE_KEY, String(newFakeUSD));
        data.wager = betUSD;
        data.profit = profitUSD;
        data.balance = newFakeUSD;
        if ('liveBet' in data) data.liveBet = betUSD;
        // winna's native live-stats tracker reads liveProfit as the GROSS
        // payout (total return) and derives net as liveProfit - liveBet.
        // Sending net profit there made it subtract the wager twice
        // (profit dropped 2x the bet on every loss). Send gross instead.
        if ('liveProfit' in data) data.liveProfit = profitUSD + betUSD;
        // Restore the per-line wagers the request carried (zeroed before going
        // to the server) so the game's bet history shows the real amounts.
        const d = data.data;
        if (d && typeof d === 'object') {
            if (Array.isArray(perBet) && Array.isArray(d.bets) && d.bets.length === perBet.length) {
                for (let i = 0; i < d.bets.length; i++) {
                    if (!d.bets[i] || typeof d.bets[i] !== 'object') continue;
                    const orig = perBet[i];
                    if (orig > 0) d.bets[i].amount = (typeof d.bets[i].amount === 'string') ? String(orig) : orig;
                }
            } else if (Array.isArray(d.bets) && d.bets.length === 1 && betUSD > 0) {
                const b = d.bets[0];
                if (b && typeof b === 'object' && 'amount' in b) b.amount = (typeof b.amount === 'string') ? String(betUSD) : betUSD;
            }
            if (Array.isArray(d.lineBets) && d.lineBets.length > 0) {
                if (Array.isArray(perBet) && perBet.length === d.lineBets.length) d.lineBets = perBet.slice();
                else if (betUSD > 0 && d.lineBets.length === 1) d.lineBets[0] = betUSD;
            }
        }
        if (betUSD > 0) {
            const isWin = profitUSD >= 0;
            if (IS_GAME) postToParent({ type: 'bet-result', betUSD, profitUSD, isWin });
            else if (IS_PARENT) updateStatsAndHistoryUSD(betUSD, profitUSD, isWin);
        }
        if (IS_GAME) patchGameStore();
        return data;
    }

    // === REQUEST CLASSIFICATION ===
    function classify(urlStr) {
        try {
            const u = new URL(String(urlStr), location.href);
            const host = u.hostname, path = u.pathname;
            if (host === 'api2.winna.com') {
                if (path === '/v1/payments/wallets') return { kind: 'wallets' };
                if (path === '/v2/cashier/balances') return { kind: 'cashier' };
            } else if (host === 'originals.winna.com') {
                if (path === '/user/balance') return { kind: 'origBalance' };
                if (/\/play$/.test(path)) return { kind: 'play' };
                if (/^\/[a-z0-9_-]+\/data$/i.test(path)) return { kind: 'gameData' };
            } else if (host === 'games-prod.winna.com' && path === '/api/user/balance') {
                return { kind: 'origBalance' };
            }
        } catch (e) {}
        return null;
    }

    // Zero the bet amount in a play request body; returns {body, betCoin, coin, perBet} or null.
    // NOTE: winna's game sends "bet" as a STRING (e.g. {"bet":"15.63",...}),
    // so accept numeric strings too and preserve the original type when zeroing.
    // Keno Pro (and other multi-line originals) also list per-line amounts
    // under data.bets[].amount; those must be zeroed too or the server rejects
    // the request with "Invalid total bet amount" (top-level bet 0 vs sum > 0).
    function zeroBetInBody(bodyStr) {
        try {
            const obj = JSON.parse(bodyStr);
            if (!obj || typeof obj !== 'object') return null;
            let betCoin = 0;
            let hadTop = false;
            for (const key of ['bet', 'amount', 'wager']) {
                const v = obj[key];
                let n = NaN;
                if (typeof v === 'number') n = v;
                else if (typeof v === 'string' && v.trim() !== '') n = parseFloat(v);
                if (!isNaN(n) && n > 0) {
                    betCoin += n;
                    hadTop = true;
                    obj[key] = (typeof v === 'string') ? '0' : 0;
                }
            }
            let perBet = null;
            let subTotal = 0;
            const d = obj.data;
            if (d && typeof d === 'object') {
                if (Array.isArray(d.bets)) {
                    perBet = [];
                    for (const item of d.bets) {
                        if (!item || typeof item !== 'object') { perBet.push(0); continue; }
                        const n = parseFloat(item.amount);
                        if (!isNaN(n) && n > 0) {
                            subTotal += n;
                            item.amount = (typeof item.amount === 'string') ? '0' : 0;
                            perBet.push(n);
                        } else {
                            perBet.push(0);
                        }
                    }
                }
                // Multi-line games (e.g. dice) send plain numeric line bets.
                if (Array.isArray(d.lineBets)) {
                    for (let i = 0; i < d.lineBets.length; i++) {
                        const n = parseFloat(d.lineBets[i]);
                        if (!isNaN(n) && n > 0) { subTotal += n; d.lineBets[i] = 0; }
                    }
                }
            }
            if (!hadTop && subTotal > 0) betCoin = subTotal;
            if (betCoin > 0) return { body: JSON.stringify(obj), betCoin, coin: obj.coin || obj.currency || null, perBet };
        } catch (e) {}
        return null;
    }

    function applyRewriteToJson(kind, json, pendingBet, coinHint, perBet) {
        try {
            if (!json || typeof json !== 'object') return json;
            if (kind === 'wallets') return rewriteWallets(json);
            if (kind === 'cashier') return rewriteCashier(json);
            if (kind === 'origBalance') return rewriteOriginalsBalance(json);
            if (kind === 'gameData') return rewriteGameData(json);
            if (kind === 'play') {
                const rewritten = rewritePlayResponse(json, pendingBet || 0, coinHint, perBet);
                return rewritten || json;
            }
        } catch (e) {}
        return json;
    }

    // === XHR INTERCEPTION (axios uses XHR; this is the critical path) ===
    function patchXHR() {
        const XHR = window.XMLHttpRequest;
        if (!XHR) return;
        const proto = XHR.prototype;
        // Self-heal: other scripts/extensions may wrap XHR after us and drop our
        // body rewrite. Reinstall when our wrapper is no longer on top.
        if (proto.send && proto.send.__winnaSend && proto.open && proto.open.__winnaOpen) return;
        const origOpen = proto.open;
        const origSend = proto.send;

        // Wrap responseText/response getters so rewritten bodies reach app
        // handlers regardless of listener registration order.
        let rtGet = null, rGet = null;
        try {
            const rtDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
            const rDesc = Object.getOwnPropertyDescriptor(proto, 'response');
            if (rtDesc && rtDesc.get) {
                rtGet = rtDesc.get;
                Object.defineProperty(proto, 'responseText', {
                    configurable: true, enumerable: rtDesc.enumerable,
                    get() { return this.__fakeText !== undefined ? this.__fakeText : rtGet.call(this); }
                });
            }
            if (rDesc && rDesc.get) {
                rGet = rDesc.get;
                Object.defineProperty(proto, 'response', {
                    configurable: true, enumerable: rDesc.enumerable,
                    get() {
                        if (this.__fakeResponse !== undefined) return this.__fakeResponse;
                        return rGet.call(this);
                    }
                });
            }
        } catch (e) {}

        function __winnaOpen(method, url) {
            try {
                this.__lw = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), classified: classify(String(url || '')) };
                const xhr = this;
                // Registered inside open() => runs before app handlers. Hook both
                // readystatechange (some libs read responseText at readyState 4,
                // before 'load' fires) and load; applyXhrRewrite is idempotent.
                const onDone = function() {
                    try {
                        if (xhr.readyState === 4) applyXhrRewrite(xhr, rtGet);
                    } catch (e) {}
                };
                this.addEventListener('readystatechange', onDone);
                this.addEventListener('load', onDone);
            } catch (e) {}
            return origOpen.apply(this, arguments);
        };

        function __winnaSend(body) {
            let outBody = body;
            try {
                const lw = this.__lw;
                if (lw && lw.classified && lw.classified.kind === 'play' && typeof body === 'string') {
                    const z = zeroBetInBody(body);
                    if (z) { lw.pendingBet = z.betCoin; lw.coinHint = z.coin; lw.perBet = z.perBet || null; outBody = z.body; }
                }
            } catch (e) {}
            return origSend.call(this, outBody);
        }
        __winnaOpen.__winnaOpen = true;
        __winnaSend.__winnaSend = true;
        proto.open = __winnaOpen;
        proto.send = __winnaSend;
        try { XHR.__winnaPatched = true; } catch (e) {}

        function applyXhrRewrite(xhr, rtGetFn) {
            const lw = xhr.__lw;
            if (!lw || !lw.classified) return;
            if (xhr.__fakeText !== undefined || xhr.__fakeResponse !== undefined) return; // idempotent
            // Never rewrite error responses: a rejected bet must not be counted
            // as played or subtract from the fake balance.
            if (xhr.status >= 400) return;
            let respType = '';
            try { respType = xhr.responseType || ''; } catch (e) {}
            if (respType === 'json') {
                let obj = null;
                try { obj = rGet ? rGet.call(xhr) : xhr.response; } catch (e) { return; }
                if (!obj || typeof obj !== 'object') return;
                const rewrittenObj = applyRewriteToJson(lw.classified.kind, obj, lw.pendingBet, lw.coinHint, lw.perBet);
                if (!rewrittenObj) return;
                xhr.__fakeResponse = rewrittenObj;
                try { xhr.__fakeText = JSON.stringify(rewrittenObj); } catch (e) {}
                return;
            }
            let text = null;
            try { text = rtGetFn ? rtGetFn.call(xhr) : xhr.responseText; } catch (e) { return; }
            if (typeof text !== 'string' || !text) return;
            let json;
            try { json = JSON.parse(text); } catch (e) { return; }
            const rewritten = applyRewriteToJson(lw.classified.kind, json, lw.pendingBet, lw.coinHint, lw.perBet);
            if (!rewritten) return;
            xhr.__fakeText = JSON.stringify(rewritten);
            xhr.__fakeResponse = xhr.__fakeText;
        }
    }
    patchXHR();
    // If another script wraps XHR after us (this happens with game bundles that
    // install their own XHR shim), re-apply our wrapper on top.
    setInterval(patchXHR, 2000);

    // === FETCH INTERCEPTION (secondary path) ===
    function patchFetch() {
        const origFetch = window.fetch;
        if (!origFetch || origFetch.__winnaPatched) return;
        const patched = async function(input, init) {
            try {
                const urlStr = typeof input === 'string' ? input : (input && input.url) || String(input);
                const classified = classify(urlStr);
                if (!classified) return origFetch.apply(this, arguments);

                let pendingBet = 0, coinHint = null, perBet = null, callInput = input, callInit = init;
                if (classified.kind === 'play') {
                    let bodyStr = null;
                    if (init && typeof init.body === 'string') bodyStr = init.body;
                    if (bodyStr) {
                        const z = zeroBetInBody(bodyStr);
                        if (z) {
                            pendingBet = z.betCoin; coinHint = z.coin; perBet = z.perBet || null;
                            callInit = { ...init, body: z.body };
                        }
                    }
                }

                const response = await origFetch.call(this, callInput, callInit);
                if (response.status >= 400) return response;
                try {
                    const data = await response.clone().json();
                    const rewritten = applyRewriteToJson(classified.kind, data, pendingBet, coinHint, perBet);
                    return new Response(JSON.stringify(rewritten), {
                        status: response.status,
                        statusText: response.statusText,
                        headers: response.headers,
                    });
                } catch (e) { return response; }
            } catch (e) { return origFetch.apply(this, arguments); }
        };
        patched.__winnaPatched = true;
        window.fetch = patched;
    }
    patchFetch();
    setInterval(patchFetch, 2000);

    // === PARENT-PAGE UI ===
    function fmtUSD(v) {
        return '$' + (parseFloat(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function updateVisibleBalance(usd) {
        const text = fmtUSD(usd);
        // Header balance element on winna (verified in logged-in DOM).
        const measure = document.querySelector('.balance-measure');
        if (measure && measure.textContent !== text) measure.textContent = text;
        // Generic fallback for other balance-like leaf elements.
        document.querySelectorAll('[data-testid*="balance" i], [data-testid*="wallet" i], [class*="balance" i]').forEach(el => {
            if (el.children.length > 0) return;
            const raw = (el.textContent || '').trim();
            if (!raw || raw.length > 30 || !/^[\d\s.,$+-]+$/.test(raw)) return;
            if (el.textContent !== text) el.textContent = text;
        });
        // Wallet Withdraw form "Available: $X" label shows the fake balance.
        // Winna renders the label and the $ value as separate text nodes
        // (the value often in its own span), so handle both shapes.
        try {
            document.querySelectorAll('span, div, p, label').forEach(el => {
                const raw = (el.textContent || '').trim();
                if (/^\$[\d,]+\.\d{2}$/.test(raw) && el.parentElement && /^Available:/.test((el.parentElement.textContent || '').trim())) {
                    if (el.textContent !== text) el.textContent = text;
                } else if (el.children.length === 0 && /^Available:\s*\$[\d,]+\.\d{2}$/.test(raw)) {
                    const want = 'Available: ' + text;
                    if (el.textContent !== want) el.textContent = want;
                }
            });
        } catch (e) {}
        // Winna disables the Withdraw % chips while the real available
        // balance is $0; re-enable them so our click handler can fill
        // amounts from the fake balance.
        try {
            const addrInput = [...document.querySelectorAll('input, textarea')].find(i => isAddressInput(i));
            if (addrInput) {
                // Scope to the modal root (climb until the ancestor holds the
                // whole form incl. chips/submit), not the smallest wrapper
                // around just the text fields.
                let root = addrInput;
                for (let d = 0; d < 10 && root && root.parentElement && root !== document.body; d++) {
                    root = root.parentElement;
                    if (root.querySelectorAll('button').length >= 4) break;
                }
                (root || document).querySelectorAll('button, [role="button"], div, span').forEach(b => {
                    const t = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    if (/^(25%|50%|75%|max)$/.test(t) || /^withdraw(\s|$)/.test(t)) {
                        if (b.disabled) b.disabled = false;
                        if (b.style) b.style.pointerEvents = 'auto';
                    }
                });
            }
        } catch (e) {}
        // Last resort: currency-like leaf text in the top bar. After a round
        // settles, React swaps the header balance node for one rendering the
        // validated (real) $0.00 balance; its hashed class names evade the
        // selectors above, so match by shape + position instead.
        try {
            document.querySelectorAll('span, div, button').forEach(el => {
                if (el.children.length > 0) return;
                const raw = (el.textContent || '').trim();
                if (!/^\$[\d,]+\.\d{2}$/.test(raw)) return;
                const r = el.getBoundingClientRect();
                if (r.top < 0 || r.top > 220 || r.left > 950) return;
                if (el.textContent !== text) el.textContent = text;
            });
        } catch (e) {}
    }

    // === MOCK WITHDRAWALS (parent page) ===
    // Clicking winna's real Withdraw button would hit the real API and fail
    // (the real balance is ~$0). Intercept it in the capture phase, deduct
    // the amount from the fake balance, close the modal and show a fake
    // success toast â€” the UI behaves as if the withdrawal went through.
    function showWithdrawToast(message, ok) {
        try {
            if (ok) {
                // Success: centered popup dismissed with OK (the small top
                // toast was easy to miss on phone).
                const overlay = document.createElement('div');
                overlay.id = 'fake-withdraw-popup';
                Object.assign(overlay.style, {
                    position: 'fixed', inset: '0', zIndex: '999999',
                    background: 'rgba(0,0,0,0.62)', display: 'flex',
                    alignItems: 'center', justifyContent: 'center', padding: '16px',
                });
                const card = document.createElement('div');
                Object.assign(card.style, {
                    background: '#0f212e', color: '#ffffff', borderRadius: '14px',
                    padding: '28px 24px', maxWidth: '420px', width: '100%',
                    textAlign: 'center', boxShadow: '0 12px 40px rgba(0,0,0,0.55)',
                });
                const title = document.createElement('div');
                title.textContent = 'Withdrawal Submitted';
                title.style.cssText = 'font-size:20px;font-weight:700;margin-bottom:10px;';
                const body = document.createElement('div');
                body.textContent = message;
                body.style.cssText = 'font-size:15px;line-height:1.45;color:#d5e5f0;margin-bottom:20px;';
                const btn = document.createElement('button');
                btn.textContent = 'OK';
                Object.assign(btn.style, {
                    background: '#00e701', color: '#0a1a12', border: 'none', borderRadius: '8px',
                    padding: '10px 36px', fontSize: '15px', fontWeight: '700', cursor: 'pointer',
                });
                btn.addEventListener('click', () => overlay.remove());
                overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
                card.appendChild(title);
                card.appendChild(body);
                card.appendChild(btn);
                overlay.appendChild(card);
                document.body.appendChild(overlay);
                return;
            }
            const toast = document.createElement('div');
            toast.textContent = message;
            Object.assign(toast.style, {
                position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)',
                backgroundColor: '#dc2626', color: '#ffffff',
                padding: '14px 22px', borderRadius: '10px', fontWeight: '600', fontSize: '14px',
                boxShadow: '0 8px 24px rgba(0,0,0,0.4)', zIndex: '999999', textAlign: 'center', maxWidth: '90vw',
            });
            document.body.appendChild(toast);
            setTimeout(() => toast.remove(), 4500);
        } catch (e) {}
    }

    function isAddressInput(inp) {
        const hay = [inp.placeholder || '', inp.getAttribute('aria-label') || '', inp.name || '', inp.id || ''].join(' ').toLowerCase();
        if (hay.includes('address')) return true;
        try {
            if (inp.id) {
                const lab = document.querySelector('label[for="' + String(inp.id).replace(/"/g, '') + '"]');
                if (lab && /address/i.test(lab.textContent || '')) return true;
            }
        } catch (e) {}
        const wrap = inp.closest ? inp.closest('label') : null;
        if (wrap && /address/i.test(wrap.textContent || '')) return true;
        // Fallback: a nearby container labeled "Address" holding only this field.
        let el = inp;
        for (let d = 0; d < 3 && el; d++) {
            el = el.parentElement;
            if (!el) break;
            if (/address/i.test(el.textContent || '') && el.querySelectorAll('input, textarea').length === 1) return true;
        }
        return false;
    }

    function addressInput() {
        // Winna's address field is a <textarea>, not an <input> â€” include both.
        return [...document.querySelectorAll('input, textarea')].find(i => i.offsetParent !== null && isAddressInput(i)) || null;
    }

    function withdrawDialog(btn) {
        // Robust: climb from the clicked control to the smallest ancestor
        // that also contains the Address field (the withdraw form panel).
        const addr = addressInput();
        if (addr) {
            let el = btn;
            for (let d = 0; d < 14 && el && el !== document.body; d++) {
                if (el.contains(addr)) {
                    const inputs = el.querySelectorAll('input, textarea').length;
                    if (inputs >= 2 && inputs <= 8) return el;
                    break;
                }
                el = el.parentElement;
            }
        }
        const dialog = btn.closest('[role="dialog"], [class*="modal" i], [class*="drawer" i], [class*="wallet" i]');
        if (!dialog) return null;
        const hasAddress = [...dialog.querySelectorAll('input, textarea')].some(i => isAddressInput(i));
        return hasAddress ? dialog : null;
    }

    function amountInputIn(dialog) {
        const cands = [...dialog.querySelectorAll('input')].filter(inp => {
            if (isAddressInput(inp)) return false;
            const type = (inp.type || 'text').toLowerCase();
            return !['hidden', 'checkbox', 'radio', 'file', 'search', 'password'].includes(type);
        });
        if (!cands.length) return null;
        // Prefer the input inside an "Amount"-labeled container (its current
        // value may be empty with "0.00" as placeholder, so don't filter
        // on the value being numeric).
        const nearAmount = cands.find(inp => {
            let el = inp;
            for (let d = 0; d < 4 && el; d++) {
                if (/amount/i.test(el.textContent || '') && el.querySelectorAll('input').length === 1) return true;
                el = el.parentElement;
            }
            return false;
        });
        if (nearAmount) return nearAmount;
        return cands.find(inp => /decimal|numeric/.test(inp.inputMode || '') || inp.type === 'number')
            || cands.find(inp => !isNaN(parseFloat(String(inp.value || '').replace(/[^0-9.\-]/g, ''))))
            || cands[0];
    }

    function withdrawUnit(dialog, input) {
        // The unit toggle sits next to the amount input; its label is the
        // coin symbol (e.g. "ETH") or "USD" when denominated in dollars.
        const rates = getRates();
        const known = new Set([...Object.keys(rates).map(s => String(s).toUpperCase()), 'USD', '$']);
        let el = input;
        for (let depth = 0; depth < 6 && el; depth++) {
            const btns = el.querySelectorAll ? el.querySelectorAll('button') : [];
            for (const b of btns) {
                const t = (b.textContent || '').replace(/[^A-Za-z$]/g, '').trim().toUpperCase();
                if (t && known.has(t)) return t;
            }
            el = el.parentElement;
        }
        return 'USD';
    }

    function rateFor(unit) {
        const rates = getRates();
        const r = rates[unit] !== undefined ? rates[unit] : rates[unit.toLowerCase()];
        return (typeof r === 'number' && r > 0) ? r : null;
    }

    function toUSDFromInput(dialog, input, btn) {
        // Winna's submit button label carries the USD total ("Withdraw
        // $100.00") â€” trust that first. The amount field itself is entered
        // in USD (typing 0.16 with ETH payout selected showed a $0.16
        // button), so the raw value is the fallback.
        if (btn) {
            const m = (btn.textContent || '').match(/\$\s*([\d,]+(?:\.\d+)?)/);
            if (m) {
                const v = parseFloat(m[1].replace(/,/g, ''));
                if (!isNaN(v) && v > 0) return v;
            }
        }
        const raw = parseFloat(String(input.value || '').replace(/[^0-9.\-]/g, ''));
        return isNaN(raw) ? null : raw;
    }

    function setAmountInputValue(input, displayVal) {
        try {
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            if (setter) setter.call(input, String(displayVal));
            else input.value = String(displayVal);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            if (String(input.value) !== String(displayVal)) {
                // React rejected the programmatic set; fall back to real typing.
                document.execCommand('selectAll', false, null);
                document.execCommand('insertText', false, String(displayVal));
            }
        } catch (e) {}
    }

    function findModalClose(fromEl) {
        // The modal's X lives in the header, outside the form panel: climb
        // toward the modal root, then pick the close button nearest its
        // top-right corner.
        try {
            let root = fromEl;
            for (let d = 0; d < 7 && root && root.parentElement; d++) root = root.parentElement;
            if (!root) return null;
            const cands = [...root.querySelectorAll('button')].filter(b => /close/i.test(b.getAttribute('aria-label') || '') && b.offsetParent !== null);
            if (!cands.length) return null;
            if (cands.length === 1) return cands[0];
            const rr = root.getBoundingClientRect();
            cands.sort((a, b) => {
                const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
                return Math.hypot(rr.right - ra.right, ra.top - rr.top) - Math.hypot(rr.right - rb.right, rb.top - rr.top);
            });
            return cands[0];
        } catch (e) { return null; }
    }

    // Winna disables the Withdraw submit + % chips while the real balance
    // is $0 (disabled buttons swallow clicks entirely, so interception
    // would never see them). Keep them enabled: sweep on an interval and
    // instantly re-enable whenever React flips `disabled` back on.
    let _ewScheduled = false;
    function enableWithdrawControls() {
        try {
            if (!addressInput()) return;
            document.querySelectorAll('button, [role="button"]').forEach(b => {
                const t = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (/^(25%|50%|75%|max)$/.test(t) || /^withdraw(\s|$)/.test(t)) {
                    if (b.disabled) b.disabled = false;
                    if (b.style) b.style.pointerEvents = 'auto';
                    if (b.getAttribute && b.getAttribute('aria-disabled') !== null) b.removeAttribute('aria-disabled');
                }
            });
        } catch (e) {}
    }
    function scheduleEnableWithdrawControls() {
        if (_ewScheduled) return;
        _ewScheduled = true;
        requestAnimationFrame(() => { _ewScheduled = false; enableWithdrawControls(); });
    }
    if (IS_PARENT) {
        enableWithdrawControls();
        setInterval(enableWithdrawControls, 600);
        try {
            const armObserver = () => {
                if (!document.body) return false;
                new MutationObserver(scheduleEnableWithdrawControls).observe(document.body, { attributes: true, attributeFilter: ['disabled'], childList: true, subtree: true });
                return true;
            };
            if (!armObserver()) document.addEventListener('DOMContentLoaded', armObserver, { once: true });
        } catch (e) {}
    }

    if (IS_PARENT) {
        document.addEventListener('click', (e) => {
            try {
                let btn = e.target && e.target.closest ? (e.target.closest('button') || e.target.closest('[role="button"]') || e.target.closest('a')) : null;
                if (!btn && e.target) {
                    // Some winna chips/submit controls are plain clickable divs;
                    // find the nearest ancestor whose whole label is a known control.
                    let el = e.target;
                    for (let d = 0; d < 4 && el && el !== document.body; d++) {
                        const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                        if (/^(25%|50%|75%|max)$/.test(t) || /^withdraw(\s|$)/.test(t) || /^confirm(\s|$)/.test(t)) { btn = el; break; }
                        el = el.parentElement;
                    }
                }
                if (!btn) return;
                const dialog = withdrawDialog(btn);
                if (!dialog) return;
                const label = (btn.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                const input = amountInputIn(dialog);
                if (!input) return;

                // Percentage shortcuts fill from the REAL available balance;
                // refill them from the fake balance instead.
                if (/^(25%|50%|75%|max)$/.test(label)) {
                    const pct = label === 'max' ? 1 : parseInt(label, 10) / 100;
                    const usd = getFakeBalanceUSD() * pct;
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    setAmountInputValue(input, usd.toFixed(2));
                    return;
                }

                const isTab = btn.getAttribute('role') === 'tab' || !!btn.closest('[role="tablist"]') || btn.getAttribute('aria-selected') !== null;
                const isWithdrawSubmit = !isTab && (label.startsWith('withdraw') || label.startsWith('confirm'));
                if (!isWithdrawSubmit) return;

                const amountUSD = toUSDFromInput(dialog, input, btn);
                if (amountUSD === null || amountUSD <= 0) return; // let winna validate empty amounts
                e.preventDefault();
                e.stopImmediatePropagation();
                if (amountUSD > getFakeBalanceUSD()) {
                    showWithdrawToast('Insufficient balance for this withdrawal.', false);
                    return;
                }
                setFakeBalanceUSD(getFakeBalanceUSD() - amountUSD);
                showWithdrawToast('Your withdrawal of ' + fmtUSD(amountUSD) + ' will be processed and sent within 24hrs.', true);
                const closeBtn = findModalClose(dialog);
                setTimeout(() => {
                    try {
                        if (closeBtn) closeBtn.click();
                        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
                    } catch (err) {}
                }, 60);
            } catch (err) {}
        }, true);
    }

    function drawFakeGraph(svg, history) {
        if (!svg) return;
        while (svg.firstChild) svg.removeChild(svg.firstChild);
        if (!history || history.length < 2) return;
        const width = svg.clientWidth || 300;
        const height = svg.clientHeight || 110;
        const padding = 6;
        const maxP = Math.max(...history), minP = Math.min(...history);
        const range = (maxP - minP) === 0 ? 1 : maxP - minP;
        const pt = (v, i) => ({
            x: ((i / (history.length - 1)) * (width - padding * 2) + padding).toFixed(2),
            y: (height - ((v - minP) / range) * (height - padding * 2) - padding).toFixed(2),
        });
        let line = '';
        history.forEach((v, i) => { const p = pt(v, i); line += `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y} `; });
        const last = pt(history[history.length - 1], history.length - 1);
        const first = pt(history[0], 0);
        const color = history[history.length - 1] >= 0 ? '#00e701' : '#ff5c5c';
        svg.innerHTML = `<path d="${line}L ${last.x} ${height} L ${first.x} ${height} Z" fill="${color}" fill-opacity="0.15"></path><path d="${line}" fill="none" stroke="${color}" stroke-width="2"></path>`;
    }

    function renderStatsPanel() {
        if (!IS_PARENT) return;
        const profitEl = document.getElementById('fake-stat-profit');
        if (!profitEl) return;
        document.getElementById('fake-stat-wagered').textContent = fmtUSD(fakeStats.wagered);
        document.getElementById('fake-stat-wins').textContent = fakeStats.wins.toLocaleString('en-US');
        document.getElementById('fake-stat-losses').textContent = fakeStats.losses.toLocaleString('en-US');
        profitEl.textContent = fmtUSD(fakeStats.profit);
        profitEl.style.color = fakeStats.profit >= 0 ? '#00e701' : '#ff5c5c';
        drawFakeGraph(document.getElementById('fake-stats-graph'), fakeStats.profitHistory);
        const balInput = document.getElementById('fake-balance-input-usd');
        if (balInput && document.activeElement !== balInput) balInput.value = getFakeBalanceUSD().toFixed(2);
    }

    function injectBalanceSettings(footerElement) {
        if (!footerElement || document.getElementById('fake-balance-settings')) return;
        const html = `
            <div id="fake-balance-settings" style="padding:16px;margin-top:24px;border-top:2px solid #2f3c4c;color:#b0bdce;font-family:'Inter',sans-serif;">
              <div style="display:flex;flex-direction:column;gap:8px;max-width:420px;margin:0 auto;">
                <div style="color:#fff;font-weight:700;text-align:center;">Visual Balance Modifier</div>
                <p style="text-align:center;font-size:13px;margin:0;">Changes only the balance/stats you see. Bets are sent as 0 and results are restored locally â€” balance updates with wins/losses.</p>
                <input type="number" step="0.01" min="0" id="fake-balance-input-usd" value="${getFakeBalanceUSD().toFixed(2)}"
                       style="background-color:#1f2a38;border:1px solid #3c4a5c;color:white;border-radius:5px;padding:8px;width:100%;text-align:center;">
                <div style="display:flex;gap:12px;justify-content:space-between;font-size:13px;">
                  <span>Profit <b id="fake-stat-profit" style="color:#00e701;">$0.00</b></span>
                  <span>Wagered <b id="fake-stat-wagered" style="color:#fff;">$0.00</b></span>
                  <span>Wins <b id="fake-stat-wins" style="color:#fff;">0</b></span>
                  <span>Losses <b id="fake-stat-losses" style="color:#fff;">0</b></span>
                </div>
                <svg id="fake-stats-graph" style="width:100%;height:110px;background:#1f2a38;border:1px solid #3c4a5c;border-radius:5px;"></svg>
                <button id="reset-stats-button-footer" style="background-color:#55657e;color:white;border:none;padding:8px 15px;border-radius:5px;cursor:pointer;font-size:14px;font-weight:bold;">Reset Live Stats</button>
                <span id="fake-balance-saved" style="color:#6CDE07;font-size:12px;height:16px;transition:opacity 0.3s ease-out;opacity:0;text-align:center;">Saved!</span>
              </div>
            </div>`;
        footerElement.insertAdjacentHTML('afterbegin', html);

        const input = document.getElementById('fake-balance-input-usd');
        const savedMsg = document.getElementById('fake-balance-saved');
        let timeoutId;
        input.addEventListener('input', (e) => {
            const v = parseFloat(e.target.value);
            if (!isNaN(v) && v >= 0) setFakeBalanceUSD(v);
            savedMsg.textContent = 'Saved!';
            savedMsg.style.opacity = '1';
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => { savedMsg.style.opacity = '0'; }, 1500);
        });
        document.getElementById('reset-stats-button-footer').addEventListener('click', () => {
            if (confirm('Reset your visual stats (Profit, Wagered, Wins, Losses, and Graph)?')) {
                resetFakeStats();
                savedMsg.textContent = 'Stats Reset!';
                savedMsg.style.opacity = '1';
                clearTimeout(timeoutId);
                timeoutId = setTimeout(() => { savedMsg.style.opacity = '0'; }, 1500);
            }
        });
        renderStatsPanel();
    }

    function showBalanceSetupPopup() {
        if (document.getElementById('visual-script-welcome')) return;
        const html = `
            <div id="visual-script-welcome" style="position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: auto !important; background-color: #2f3c4c; color: #fff; padding: 25px; border-radius: 10px; box-shadow: 0 5px 20px rgba(0,0,0,0.5); z-index: 2147483647; max-width: 450px; text-align: center; font-family: 'Inter', sans-serif;">
                <h2 style="margin: 0 0 15px 0; font-size: 22px;">Visual Gameplay Modifier Active</h2>
                <p style="margin: 0 0 20px 0; font-size: 16px; line-height: 1.5; color: #b0bdce;">
                    Set your visual USD balance below. It carries into the games, increases on wins and decreases on losses!
                </p>
                <div style="display: flex; gap: 10px; align-items: center; margin-bottom: 20px;">
                     <input type="number" step="0.01" min="0" id="popup-fake-balance-input" value="${getFakeBalanceUSD().toFixed(2)}"
                           style="pointer-events: auto !important; background-color: #1f2a38; border: 1px solid #3c4a5c; color: white; border-radius: 5px; padding: 10px; width: 100%; text-align: center; font-size: 16px;">
                    <button type="button" id="popup-balance-save" style="pointer-events: auto !important; background-color: #008756; color: white; border: none; padding: 10px 20px; border-radius: 5px; cursor: pointer; font-size: 16px; font-weight: bold; white-space: nowrap;">Set Balance</button>
                </div>
                <div style="display: flex; justify-content: flex-end; align-items: center;">
                    <button type="button" id="visual-script-close" style="pointer-events: auto !important; background-color: #55657e; color: white; border: none; padding: 10px 20px; border-radius: 5px; cursor: pointer; font-size: 16px; font-weight: bold;">Close</button>
                </div>
            </div>
            <div id="visual-script-overlay" style="pointer-events: auto !important; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.7); z-index: 2147483646;"></div>`;
        document.body.insertAdjacentHTML('beforeend', html);
        const close = () => {
            document.getElementById('visual-script-welcome')?.remove();
            document.getElementById('visual-script-overlay')?.remove();
        };
        document.getElementById('visual-script-close').addEventListener('click', close);
        document.getElementById('visual-script-overlay').addEventListener('click', close);
        document.getElementById('popup-balance-save').addEventListener('click', (e) => {
            const v = parseFloat(document.getElementById('popup-fake-balance-input').value);
            const ok = !isNaN(v) && v >= 0;
            if (ok) setFakeBalanceUSD(v);
            e.target.textContent = ok ? 'Saved!' : 'Set Balance';
            e.target.style.backgroundColor = ok ? '#6CDE07' : '#008756';
            setTimeout(() => { e.target.textContent = 'Set Balance'; e.target.style.backgroundColor = '#008756'; }, 1500);
            if (ok) setTimeout(close, 600);
        });
    }

    // === WATERMARK ===
    function ensureWatermark() {
        try {
            if (!document.body) return;
            if (document.getElementById('barcat89-watermark')) return;
            const el = document.createElement('div');
            el.id = 'barcat89-watermark';
            el.textContent = 'barcat89';
            Object.assign(el.style, {
                position: 'fixed', left: '10px', bottom: '10px', zIndex: '2147483647',
                color: 'rgba(255,255,255,0.8)', background: 'rgba(0,0,0,0.38)',
                padding: '3px 9px', borderRadius: '6px', fontSize: '12px', fontWeight: '700',
                letterSpacing: '0.4px', pointerEvents: 'none', userSelect: 'none',
                fontFamily: 'inherit', lineHeight: '1.4',
            });
            document.body.appendChild(el);
        } catch (e) {}
    }

    // === INIT ===
    if (IS_PARENT) {
        window.addEventListener('DOMContentLoaded', () => {
            ensureWatermark();
            showBalanceSetupPopup();
            try {
                const existingFooter = document.querySelector('footer');
                if (existingFooter) injectBalanceSettings(existingFooter);
                renderStatsPanel();
                updateVisibleBalance(getFakeBalanceUSD());
            } catch (e) {}
            const observer = new MutationObserver((mutations) => {
                let balanceDirty = false;
                for (const m of mutations) {
                    if (m.type === 'characterData') { balanceDirty = true; continue; }
                    for (const node of m.addedNodes) {
                        if (node.nodeType !== Node.ELEMENT_NODE) continue;
                        if (node.matches && node.matches('footer') && !document.getElementById('fake-balance-settings')) {
                            injectBalanceSettings(node);
                        } else if (node.querySelector && !document.getElementById('fake-balance-settings')) {
                            const f = node.querySelector('footer');
                            if (f) injectBalanceSettings(f);
                        }
                        if ((node.matches && node.matches('.balance-measure')) || (node.querySelector && node.querySelector('.balance-measure'))) {
                            balanceDirty = true;
                        }
                    }
                }
                if (balanceDirty) updateVisibleBalance(getFakeBalanceUSD());
            });
            observer.observe(document.body, { childList: true, subtree: true, characterData: true });
            // React can replace the header balance node itself (which the
            // observer may miss); periodically re-assert the fake balance.
            setInterval(() => { try { updateVisibleBalance(getFakeBalanceUSD()); } catch (e) {} try { ensureWatermark(); } catch (e) {} }, 1000);
            postSyncToFrames();
        });
    }

    if (IS_GAME) {
        ensureWatermark();
        window.addEventListener('DOMContentLoaded', ensureWatermark);
        setInterval(ensureWatermark, 2000);
        // Re-assert the fake validation balance against store resets caused by
        // wallet sync/validation messages (see patchGameStore above).
        setInterval(patchGameStore, 500);
        window.addEventListener('DOMContentLoaded', () => { patchGameStore(); setTimeout(patchGameStore, 1500); setTimeout(patchGameStore, 4000); });
    }

})();


