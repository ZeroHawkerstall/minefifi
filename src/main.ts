// ===================== MineFiFi — Clean Main (v4) =====================

// ====== TOKENS & CONFIG ======
type Token = {
  key: string;
  label: string;
  tier: number;         // 0 = MineFiFi ... 6 = BitcoinFiFi
  unlockAt: number;     // amount of THIS token you must mint (by click) to unlock next token
  baseClick: number;    // base click yield (before multipliers)
  baseMinerCost: number;// starting miner cost for this token
};

const TOKENS: Token[] = [
  { key: "MINE",  label: "MineFiFi",    tier: 0, unlockAt: 500,    baseClick: 1,    baseMinerCost: 200 },
  { key: "DOGE",  label: "DogeFiFi",    tier: 1, unlockAt: 1500,   baseClick: 0.6,  baseMinerCost: 800 },
  { key: "ADA",   label: "CardanoFiFi", tier: 2, unlockAt: 4500,   baseClick: 0.45, baseMinerCost: 2400 },
  { key: "XRP",   label: "XRPFiFi",     tier: 3, unlockAt: 12000,  baseClick: 0.35, baseMinerCost: 7000 },
  { key: "SOL",   label: "SolanaFiFi",  tier: 4, unlockAt: 30000,  baseClick: 0.25, baseMinerCost: 18000 },
  { key: "ETH",   label: "EthereumFiFi",tier: 5, unlockAt: 80000,  baseClick: 0.18, baseMinerCost: 48000 },
  { key: "BTC",   label: "BitcoinFiFi", tier: 6, unlockAt: 0,      baseClick: 0.12, baseMinerCost: 120000 },
];

// Global multiplier per unlocked tier
const MULT_PER_UNLOCK = 0.10;

// ===== Token-bucket quota (continuous refill) =====
// Base: 1 credit every 6s, max 50 credits. Click costs 1 credit.
const BASE_CAP = 50;
const BASE_REFILL_PER_MS = BASE_CAP / (5 * 60 * 1000); // 50 / 300000 ≈ 1/6000 credits/ms
const CLICK_CREDIT_COST = 1;

// Meta Upgrades
const ENERGY_STEP = 10; // +10 max credits per Energy Tank

// Recharge Booster: each booster reduces seconds/credit by 10% (rate × 1/0.9), max 3
const RECHARGE_MAX_LEVEL = 3;
const RECHARGE_PER_LEVEL_TIME_FACTOR = 0.9; // time × 0.9 per booster

// Miner cost growth
const MINER_COST_MULT = 1.6;

// Swap fee
const SWAP_FEE = 0.05; // 5%

// Fallback tier-rate if no live prices
function tierRate(fromTier: number, toTier: number): number {
  const diff = toTier - fromTier;
  if (diff === 0) return 1;
  if (diff > 0) return 1 / Math.pow(5, diff);  // up is expensive
  return Math.pow(3, -diff);                    // down is generous
}

// ===== Live pricing =====
// Soft peg: 1 MINE = 1/100 USDT ≈ $0.01
const MINE_SOFT_USD = 0.01;

// CoinGecko ids (others use live). MINE is soft-pegged only.
const PRICE_IDS: Record<string, string | null> = {
  MINE: null,
  DOGE: 'dogecoin',
  ADA:  'cardano',
  XRP:  'ripple',
  SOL:  'solana',
  ETH:  'ethereum',
  BTC:  'bitcoin',
};

// Live price state (USD)
const livePricesUSD: (number | null)[] = TOKENS.map(() => null);
let priceLastUpdated: number | null = null;

// ====== STATE ======
let currentIdx = 0;                           // selected token index
const balances = TOKENS.map(() => 0);         // per-token balances
const miners   = TOKENS.map(() => 0);         // per-token miners
const minerCost = TOKENS.map(t => t.baseMinerCost);
const mintedByClick = TOKENS.map(() => 0);    // drives unlocks
let maxUnlockedTier = 0;

// Quota state (upgradable)
let energyMax = BASE_CAP;                     // max credits
let rechargeLevel = 0;                        // 0..3 (each = -10% time per credit)
let quotaCredits = energyMax;                 // start full
let lastRefillTs = performance.now();

// Upgrade costs (MineFiFi only)
let energyCost = 1000;                        // Energy Tank
let rechargeCost = 1500;                      // Recharge Booster

// ====== PERSISTENCE ======
const SAVE_KEY = "minefifi_save_v4";          // current schema key
const OLD_SAVE_KEY_V3 = "minefifi_save_v3";   // for migration support

const saveStatusEl = document.getElementById('saveStatus') as HTMLDivElement | null;

type SaveShape = {
  v: number;
  currentIdx: number;
  balances: number[];
  miners: number[];
  minerCost: number[];
  mintedByClick: number[];
  maxUnlockedTier: number;
  quotaCredits: number;
  energyMax: number;
  rechargeLevel: number;   // 0..3
  energyCost: number;
  rechargeCost: number;
  // tolerate unknown extra fields
  [k: string]: any;
};

function clamp(n: number, min: number, max: number) { return Math.max(min, Math.min(max, n)); }
function showSaved() {
  if (!saveStatusEl) return;
  saveStatusEl.textContent = "💾 Saved";
  saveStatusEl.classList.add('show');
  setTimeout(() => saveStatusEl.classList.remove('show'), 1200);
}
let saveQueued = false;
function scheduleSave() {
  if (saveQueued) return;
  saveQueued = true;
  setTimeout(() => { saveQueued = false; save(); }, 400);
}
function save() {
  const payload: SaveShape = {
    v: 4,
    currentIdx,
    balances: [...balances],
    miners:   [...miners],
    minerCost:[...minerCost],
    mintedByClick: [...mintedByClick],
    maxUnlockedTier,
    quotaCredits: clamp(quotaCredits, 0, energyMax),
    energyMax,
    rechargeLevel,
    energyCost,
    rechargeCost,
  };
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(payload));
    showSaved();
  } catch (e) {
    console.warn("Save failed:", e);
  }
}
function tryLoadFrom(raw: string | null): SaveShape | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as SaveShape; } catch { return null; }
}
function migrateFromV3(v3: any): SaveShape {
  // v3 had rechargeMult; infer level ~ log(mult)/log(1/0.9)
  const oldMult = Number(v3?.rechargeMult ?? 1);
  const perLevelRateMult = 1 / RECHARGE_PER_LEVEL_TIME_FACTOR; // 1/0.9
  const approxLevel = Math.round(Math.log(oldMult || 1) / Math.log(perLevelRateMult));
  const lvl = clamp(approxLevel, 0, RECHARGE_MAX_LEVEL);
  return {
    v: 4,
    currentIdx: clamp(v3?.currentIdx ?? 0, 0, TOKENS.length - 1),
    balances: TOKENS.map((_, i) => Math.max(0, Number(v3?.balances?.[i] ?? 0))),
    miners:   TOKENS.map((_, i) => Math.max(0, Math.floor(Number(v3?.miners?.[i] ?? 0)))),
    minerCost:TOKENS.map((t, i) => Math.max(1, Math.floor(Number(v3?.minerCost?.[i] ?? t.baseMinerCost)))),
    mintedByClick: TOKENS.map((_, i) => Math.max(0, Math.floor(Number(v3?.mintedByClick?.[i] ?? 0)))),
    maxUnlockedTier: clamp(Number(v3?.maxUnlockedTier ?? 0), 0, TOKENS.length - 1),
    quotaCredits: clamp(Number(v3?.quotaCredits ?? BASE_CAP), 0, Number(v3?.energyMax ?? BASE_CAP)),
    energyMax: Math.max(BASE_CAP, Number(v3?.energyMax ?? BASE_CAP)),
    rechargeLevel: lvl,
    energyCost: Math.max(1000, Math.floor(Number(v3?.energyCost ?? 1000))),
    rechargeCost: Math.max(1500, Math.floor(Number(v3?.rechargeCost ?? 1500))),
  };
}
function load() {
  // Prefer v4; if missing, migrate v3 once
  let data = tryLoadFrom(localStorage.getItem(SAVE_KEY));
  if (!data) {
    const v3 = tryLoadFrom(localStorage.getItem(OLD_SAVE_KEY_V3));
    if (v3 && (v3 as any).v === 3) {
      data = migrateFromV3(v3);
      try { localStorage.setItem(SAVE_KEY, JSON.stringify(data)); } catch {}
    }
  }
  if (!data) return;

  // Apply with validation
  currentIdx = clamp(data.currentIdx ?? 0, 0, TOKENS.length - 1);
  (data.balances ?? []).forEach((n, i) => { if (i < balances.length && Number.isFinite(n)) balances[i] = Math.max(0, n); });
  (data.miners   ?? []).forEach((n, i) => { if (i < miners.length   && Number.isFinite(n)) miners[i]   = Math.max(0, Math.floor(n)); });
  (data.minerCost?? []).forEach((n, i) => { if (i < minerCost.length&& Number.isFinite(n)) minerCost[i]= Math.max(1, Math.floor(n)); });
  (data.mintedByClick ?? []).forEach((n, i) => { if (i < mintedByClick.length && Number.isFinite(n)) mintedByClick[i] = Math.max(0, Math.floor(n)); });
  maxUnlockedTier = clamp(data.maxUnlockedTier ?? 0, 0, TOKENS.length - 1);

  energyMax = Math.max(BASE_CAP, data.energyMax ?? BASE_CAP);
  quotaCredits = clamp(data.quotaCredits ?? energyMax, 0, energyMax);

  rechargeLevel = clamp(Math.floor(data.rechargeLevel ?? 0), 0, RECHARGE_MAX_LEVEL);

  energyCost = Math.max(1000, Math.floor(data.energyCost ?? 1000));
  rechargeCost = Math.max(1500, Math.floor(data.rechargeCost ?? 1500));

  if (currentIdx > maxUnlockedTier) currentIdx = maxUnlockedTier;
}

// ====== ELTS ======
const tokenSelect      = document.getElementById('tokenSelect') as HTMLSelectElement | null;
const unlockedCountEl  = document.getElementById('unlockedCount') as HTMLElement | null;
const totalTokensEl    = document.getElementById('totalTokens') as HTMLElement | null;
const balancesList     = document.getElementById('balancesList') as HTMLElement | null;

const coinsEl          = document.getElementById('coins') as HTMLElement | null;
const rateEl           = document.getElementById('rate') as HTMLElement | null;
const multEl           = document.getElementById('mult') as HTMLElement | null;
const mineBtn          = document.getElementById('mineBtn') as HTMLButtonElement | null;
const buyBtn           = document.getElementById('buyMinerBtn') as HTMLButtonElement | null;
const minerCostLabel   = document.getElementById('minerCostLabel') as HTMLElement | null;

const quotaUsedEl      = document.getElementById('quotaUsed') as HTMLElement | null;
const quotaCapEl       = document.getElementById('quotaCap') as HTMLElement | null;
const quotaBarEl       = document.getElementById('quotaBar') as HTMLElement | null;
const quotaCdEl        = document.getElementById('quotaCountdown') as HTMLElement | null;

const swapFromSel      = document.getElementById('swapFrom') as HTMLSelectElement | null;
const swapToSel        = document.getElementById('swapTo') as HTMLSelectElement | null;
const swapAmount       = document.getElementById('swapAmount') as HTMLInputElement | null;
const doSwapBtn        = document.getElementById('doSwapBtn') as HTMLButtonElement | null;
const swapNote         = document.getElementById('swapNote') as HTMLElement | null;

const buyEnergyBtn     = document.getElementById('buyEnergyBtn') as HTMLButtonElement | null;
const buyRechargeBtn   = document.getElementById('buyRechargeBtn') as HTMLButtonElement | null;
const energyCostLabel  = document.getElementById('energyCostLabel') as HTMLElement | null;
const rechargeCostLabel= document.getElementById('rechargeCostLabel') as HTMLElement | null;

const resetBtn         = document.getElementById('resetBtn') as HTMLButtonElement | null;

const priceStatusEl    = document.getElementById('priceStatus') as HTMLElement | null;

// Dev tools (optional)
const devPanel         = document.getElementById('devPanel') as HTMLElement | null;
const devToggleBtn     = document.getElementById('devToggleBtn') as HTMLButtonElement | null;
const giveMineBtn      = document.getElementById('giveMineBtn') as HTMLButtonElement | null;
const unlockAllBtn     = document.getElementById('unlockAllBtn') as HTMLButtonElement | null;
const giveAllBtn       = document.getElementById('giveAllBtn') as HTMLButtonElement | null;

// ====== HELPERS ======
function multiplier(): number { return 1 + maxUnlockedTier * MULT_PER_UNLOCK; }

function refreshUnlocks() {
  for (let i = 0; i < TOKENS.length - 1; i++) {
    if (i <= maxUnlockedTier && mintedByClick[i] >= TOKENS[i].unlockAt) {
      maxUnlockedTier = Math.max(maxUnlockedTier, i + 1);
    }
  }
}

function rebuildSelects() {
  if (tokenSelect) {
    tokenSelect.innerHTML = '';
    for (let i = 0; i <= maxUnlockedTier; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = TOKENS[i].label;
      tokenSelect.appendChild(opt);
    }
    if (currentIdx > maxUnlockedTier) currentIdx = maxUnlockedTier;
    tokenSelect.value = String(currentIdx);
  }
  const makeOpts = (sel: HTMLSelectElement | null) => {
    if (!sel) return;
    sel.innerHTML = '';
    for (let i = 0; i <= maxUnlockedTier; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = TOKENS[i].label;
      sel.appendChild(opt);
    }
  };
  makeOpts(swapFromSel);
  makeOpts(swapToSel);
  if (swapFromSel && swapToSel && swapToSel.value === swapFromSel.value && maxUnlockedTier > 0) {
    swapToSel.value = '0';
  }
}

function renderBalances() {
  if (!balancesList) return;
  balancesList.innerHTML = '';
  for (let i = 0; i < TOKENS.length; i++) {
    const li = document.createElement('li');
    const locked = i > maxUnlockedTier;
    li.className = locked ? 'locked' : '';
    const label = locked ? `🔒 ${TOKENS[i].label}` : TOKENS[i].label;
    li.innerHTML = `
      <span>${label}</span>
      <span>${Math.floor(balances[i])}</span>
      <span>${miners[i]}</span>
    `;
    balancesList.appendChild(li);
  }
}

function fmtMMSS(secFloat: number): string {
  const sec = Math.max(0, Math.ceil(secFloat));
  const m = Math.floor(sec / 60).toString().padStart(2, '0');
  const s = (sec % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

// Refill rate based on rechargeLevel (each level reduces time by 10%)
function refillPerMs(): number {
  const perLevelRateMult = 1 / RECHARGE_PER_LEVEL_TIME_FACTOR; // ≈ 1.111...
  const rateMult = Math.pow(perLevelRateMult, rechargeLevel);  // 1.0, 1.111..., 1.234..., 1.371...
  return BASE_REFILL_PER_MS * rateMult;
}

function setPriceStatus(txt: string) {
  if (priceStatusEl) priceStatusEl.textContent = txt;
}

function indexToCoingeckoIds(indices: number[]): string[] {
  const ids: string[] = [];
  for (const i of indices) {
    const id = PRICE_IDS[TOKENS[i].key];
    if (id) ids.push(id);
  }
  return Array.from(new Set(ids));
}

async function fetchLivePrices() {
  try {
    const indices = Array.from({length: TOKENS.length}, (_, i) => i);
    const ids = indexToCoingeckoIds(indices);
    if (ids.length === 0) return;
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(','))}&vs_currencies=usd`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as Record<string, { usd: number }>;
    for (let i = 0; i < TOKENS.length; i++) {
      const id = PRICE_IDS[TOKENS[i].key];
      if (id && data[id] && typeof data[id].usd === 'number') {
        livePricesUSD[i] = Math.max(0, data[id].usd);
      }
    }
    priceLastUpdated = Date.now();
    setPriceStatus(`Live prices: updated ${new Date(priceLastUpdated).toLocaleTimeString()} (MINE pegged to $${MINE_SOFT_USD.toFixed(2)})`);
  } catch (e) {
    setPriceStatus('Live prices: unavailable (using fallback rates)');
    console.warn('Price fetch failed:', e);
  }
}

// Prefer live USD FX; fall back to tierRate
function liveRateOrFallback(fromIdx: number, toIdx: number): { rate: number, source: 'live' | 'soft' | 'fallback' } {
  const usdFrom = (fromIdx === 0) ? MINE_SOFT_USD : livePricesUSD[fromIdx];
  const usdTo   = (toIdx   === 0) ? MINE_SOFT_USD : livePricesUSD[toIdx];
  if (usdFrom && usdTo && usdFrom > 0 && usdTo > 0) {
    const source: 'live' | 'soft' = (fromIdx === 0 || toIdx === 0) ? 'soft' : 'live';
    return { rate: usdFrom / usdTo, source };
  }
  return { rate: tierRate(TOKENS[fromIdx].tier, TOKENS[toIdx].tier), source: 'fallback' };
}

// ====== RENDER ======
function render() {
  const mult = multiplier();
  if (unlockedCountEl) unlockedCountEl.textContent = String(maxUnlockedTier + 1);
  if (totalTokensEl)   totalTokensEl.textContent   = String(TOKENS.length);

  if (coinsEl) coinsEl.textContent = Math.floor(balances[currentIdx]).toString();
  if (rateEl)  rateEl.textContent  = Math.floor(miners[currentIdx] * mult).toString();
  if (multEl)  multEl.textContent  = `${mult.toFixed(1)}×`;

  if (minerCostLabel) minerCostLabel.textContent = String(minerCost[currentIdx]);
  if (buyBtn) buyBtn.disabled = balances[currentIdx] < minerCost[currentIdx];

  // Quota UI
  const used = Math.max(0, Math.floor(energyMax - quotaCredits));
  if (quotaCapEl)  quotaCapEl.textContent  = String(Math.floor(energyMax));
  if (quotaUsedEl) quotaUsedEl.textContent = String(used);
  const pct = Math.min(100, (used / energyMax) * 100);
  if (quotaBarEl) (quotaBarEl as HTMLElement).style.width = `${pct}%`;

    // countdown until next credit
  let nextCreditSec = 0;
  if (quotaCredits < energyMax) {
    const frac = quotaCredits - Math.floor(quotaCredits);
    const needed = 1 - frac;
    const perSec = refillPerMs() * 1000;
    nextCreditSec = needed / perSec;
  }
  if (quotaCdEl) quotaCdEl.textContent = fmtMMSS(nextCreditSec);

  // mine disabled if no credits
  if (mineBtn) mineBtn.disabled = quotaCredits < CLICK_CREDIT_COST;

  // meta upgrades
  if (energyCostLabel)  energyCostLabel.textContent  = String(energyCost);
  if (rechargeCostLabel)rechargeCostLabel.textContent= String(rechargeCost);
  if (buyEnergyBtn)     buyEnergyBtn.disabled   = balances[0] < energyCost;
  if (buyRechargeBtn) {
    buyRechargeBtn.disabled = (rechargeLevel >= RECHARGE_MAX_LEVEL) || (balances[0] < rechargeCost);
    if (rechargeLevel >= RECHARGE_MAX_LEVEL) {
      buyRechargeBtn.textContent = 'Recharge Booster (Maxed)';
    } else {
      buyRechargeBtn.textContent = `Recharge Booster (Level ${rechargeLevel}/${RECHARGE_MAX_LEVEL}) — Cost: ${rechargeCost} MineFiFi`;
    }
  }

  // === Visual quota ring ===
  const ring = document.getElementById('quotaRing') as SVGCircleElement | null;
  if (ring) {
    const r = parseFloat(ring.getAttribute('r') || '40');
    const C = 2 * Math.PI * r;

    const progress = energyMax > 0 ? (quotaCredits / energyMax) : 0; // 0..1
    const clamped = Math.max(0, Math.min(1, progress));

    // Draw only the "filled" arc, then a gap
    const filled = C * clamped;
    ring.setAttribute('stroke-dasharray', `${filled.toFixed(1)} ${C.toFixed(1)}`);
    ring.style.strokeDashoffset = '0';

    // Color: green → yellow → red as energy drops (amplified so it’s obvious)
    const usedFrac = 1 - clamped;
    const amplified = Math.min(1, usedFrac * 1.8);
    const hue = Math.max(0, 120 - Math.round(amplified * 160)); // 120→0
    const light = 40 + Math.round((1 - amplified) * 18);
    ring.style.stroke = `hsl(${hue}, 90%, ${light}%)`;

    ring.style.filter = clamped > 0.95
      ? "drop-shadow(0 0 6px rgba(255,255,150,0.6))"
      : "none";
  }

  renderBalances();
} // end render()



// ====== EVENTS ======
if (tokenSelect) {
  tokenSelect.addEventListener('change', () => {
    currentIdx = Number(tokenSelect.value);
    render();
    scheduleSave();
  });
}

if (mineBtn) {
  mineBtn.addEventListener('click', () => {
    if (quotaCredits < CLICK_CREDIT_COST) { render(); return; }
    quotaCredits -= CLICK_CREDIT_COST;

    const t = TOKENS[currentIdx];
    const gain = t.baseClick * multiplier();
    balances[currentIdx] += gain;
    mintedByClick[currentIdx] += Math.round(gain);

    refreshUnlocks();
    rebuildSelects();
    render();
    scheduleSave();
  });
}

if (buyBtn) {
  buyBtn.addEventListener('click', () => {
    const idx = currentIdx;
    if (balances[idx] >= minerCost[idx]) {
      balances[idx] -= minerCost[idx];
      miners[idx] += 1;
      minerCost[idx] = Math.ceil(minerCost[idx] * MINER_COST_MULT);
      render();
      scheduleSave();
    }
  });
}

if (doSwapBtn) {
  doSwapBtn.addEventListener('click', () => {
    const fromIdx = Number(swapFromSel?.value ?? 0);
    const toIdx   = Number(swapToSel?.value ?? 0);
    const amt = Math.max(0, Math.floor(Number(swapAmount?.value || '0')));
    if (fromIdx === toIdx) { if (swapNote) swapNote.textContent = "Pick two different tokens."; return; }
    if (amt <= 0) { if (swapNote) swapNote.textContent = "Enter a positive amount."; return; }
    if (amt > balances[fromIdx]) { if (swapNote) swapNote.textContent = "Not enough balance."; return; }

    const { rate, source } = liveRateOrFallback(fromIdx, toIdx);
    const gross = amt * rate;
    const net = Math.floor(gross * (1 - SWAP_FEE));

    balances[fromIdx] -= amt;
    balances[toIdx] += net;

    const label = source === 'live' ? 'live market rate' : (source === 'soft' ? 'live/soft peg rate' : 'fallback rate');
    if (swapNote) swapNote.textContent = `Swapped ${amt} ${TOKENS[fromIdx].label} → ${net} ${TOKENS[toIdx].label} (${label}, fee ${Math.round(SWAP_FEE*100)}%)`;
    render();
    scheduleSave();
  });
}

// Meta upgrades
if (buyEnergyBtn) {
  buyEnergyBtn.addEventListener('click', () => {
    if (balances[0] < energyCost) return;
    balances[0] -= energyCost;
    energyMax += ENERGY_STEP;
    quotaCredits = Math.min(energyMax, quotaCredits + Math.ceil(ENERGY_STEP / 2)); // small top-up
    energyCost = Math.ceil(energyCost * 1.8);
    render();
    scheduleSave();
  });

}

if (buyRechargeBtn) {
  buyRechargeBtn.addEventListener('click', () => {
    if (rechargeLevel >= RECHARGE_MAX_LEVEL) return;
    if (balances[0] < rechargeCost) return;
    balances[0] -= rechargeCost;
    rechargeLevel += 1;                      // each = -10% seconds/credit
    rechargeCost = Math.ceil(rechargeCost * 1.9);
    render();
    scheduleSave();
  });
}

// Reset
if (resetBtn) {
  resetBtn.addEventListener('click', () => {
    if (!confirm("Reset local progress? This cannot be undone.")) return;
    for (let i = 0; i < TOKENS.length; i++) {
      balances[i] = 0; miners[i] = 0; minerCost[i] = TOKENS[i].baseMinerCost; mintedByClick[i] = 0;
    }
    currentIdx = 0;
    maxUnlockedTier = 0;

    energyMax = BASE_CAP;
    rechargeLevel = 0;
    quotaCredits = energyMax;
    lastRefillTs = performance.now();

    energyCost = 1000;
    rechargeCost = 1500;

    try { localStorage.removeItem(SAVE_KEY); } catch {}
    rebuildSelects();
    render();
    showSaved();
  });
}

// Dev tools (optional)
if (giveMineBtn) {
  giveMineBtn.addEventListener('click', () => {
    balances[0] += 1000; render(); scheduleSave();
  });
}
if (unlockAllBtn) {
  unlockAllBtn.addEventListener('click', () => {
    maxUnlockedTier = TOKENS.length - 1; rebuildSelects(); render(); scheduleSave();
  });
}
if (giveAllBtn) {
  giveAllBtn.addEventListener('click', () => {
    for (let i = 0; i < TOKENS.length; i++) balances[i] += 500;
    render(); scheduleSave();
  });
}

// Secret toggle (Shift + D) + clickable fallback button
function toggleDevPanel() {
  if (!devPanel) return;
  devPanel.classList.toggle('show');
  console.log(devPanel.classList.contains('show') ? '🧪 Dev Tools shown' : '🧪 Dev Tools hidden');
}
window.addEventListener('keydown', (e) => {
  if (!e.shiftKey) return;
  const k = (e.key || '').toLowerCase();
  if (k === 'd') toggleDevPanel();
}, { capture: true });
window.addEventListener('keyup', (e) => {
  if (!e.shiftKey) return;
  const k = (e.key || '').toLowerCase();
  if (k === 'd') toggleDevPanel();
}, { capture: true });
if (devToggleBtn) devToggleBtn.addEventListener('click', toggleDevPanel);

// ====== LOOPS ======
// Auto mining per token every second (does NOT consume quota)
setInterval(() => {
  const mult = multiplier();
  for (let i = 0; i <= maxUnlockedTier; i++) balances[i] += miners[i] * mult;
  render();
  scheduleSave();
}, 1000);

// Smooth quota refill (≈ 60fps)
function tickQuota() {
  const now = performance.now();
  const dt = now - lastRefillTs;
  lastRefillTs = now;
  quotaCredits = Math.min(energyMax, quotaCredits + dt * refillPerMs());
  render();
  requestAnimationFrame(tickQuota);
}
requestAnimationFrame(tickQuota);

// Live price refresh every 60s
setInterval(fetchLivePrices, 60_000);

// Save on tab close
window.addEventListener('beforeunload', () => { save(); });

// ====== INIT ======
load();
rebuildSelects();
render();
fetchLivePrices();
