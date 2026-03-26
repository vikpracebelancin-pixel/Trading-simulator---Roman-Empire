/* global d3, topojson */

const CITIES_API_URL = '/api/cities';
const ROADS_API_URL = '/api/roads';
const EMPIRE_API_URL = '/api/empire';

const svg = d3.select('#map');
const statusEl = d3.select('#status');
const tooltipEl = d3.select('#tooltip');
const mapWrapEl = document.getElementById('map-wrap');

const createCharacterBtn = document.getElementById('createCharacterBtn');
const playerMoneyValueEl = document.getElementById('playerMoneyValue');
const inventoryListEl = document.getElementById('inventoryList');
const gameTimeEl = document.getElementById('game-time');

let citiesGeo = null;
let roadsTopo = null;
let empireGeo = null;
let empireContainsGeo = null;
let landContainsGeo = null;
const landContainsCacheByDatum = new WeakMap();
let selectedCityId = null;
let selectedCity = null;
let travelMode = false;
let travelStartCityId = null;
let travelEndCityId = null;
let travelStartCity = null;
let travelEndCity = null;
let travelAnimRafId = null;
let travelAnimCurrentXY = null;

// Travel animation speed control.
// We animate in "SVG pixels per second" along the road path; a multiplier lets the user speed up/slow down.
// Default speed is intentionally slow; user can speed up via the slider.
// UX target: ~10x slower than the current "too fast" version.
const BASE_TRAVEL_SPEED_PX_PER_SEC = 0.64;
let travelSpeedFactor = 0.5;

const travelModeEl = document.getElementById('travelMode');
const travelStatusEl = document.getElementById('travel-status');
const travelSpeedEl = document.getElementById('travelSpeed');
const travelSpeedValueEl = document.getElementById('travelSpeedValue');
const waterSailModeEl = document.getElementById('waterSailMode');
const showWaterAccessBtnEl = document.getElementById('showWaterAccessBtn');

let showCoastalCitiesHighlight = false;
let waterAccessCityIds = new Set();
let waterSailMode = false;
let waterSailLonLat = null;
let waterSailActiveRuntime = null;
const waterSailKeys = { w: false, a: false, s: false, d: false };
const WATER_SAIL_SPEED_PX_PER_SEC = 36;
const WATER_DOCK_RADIUS_PX = 4.5;
let lastInteractedCityId = null;

if (travelSpeedEl) {
  const initial = Number(travelSpeedEl.value);
  if (Number.isFinite(initial)) travelSpeedFactor = initial;
  if (travelSpeedValueEl) travelSpeedValueEl.textContent = `${travelSpeedFactor.toFixed(1)}x`;

  travelSpeedEl.addEventListener('input', () => {
    const v = Number(travelSpeedEl.value);
    if (Number.isFinite(v)) travelSpeedFactor = v;
    if (travelSpeedValueEl) travelSpeedValueEl.textContent = `${travelSpeedFactor.toFixed(1)}x`;
  });
}

let routeLayerEl = null;

/** @type {Map<string, { cityId: *, label: string, price: number, goodName: string }>} */
let cheapestByGoodMap = new Map();
let mostExpensiveByGoodMap = new Map();
let cityDetailOpen = false;

let cityById = null;
let cityMarkersSelection = null;
let suppressCityClickUntilTs = 0;

const STARTING_MONEY_D = 20;
const SELL_PRICE_MULTIPLIER = 0.6;

const START_YEAR_AD = 115;
// How many "game hours" pass per 1 real second when Travel speed is 1.0x.
// (We scale this by the existing `travelSpeedFactor` slider.)
// Clock speed: multiply by 4 (user request).
const GAME_HOURS_PER_REAL_SECOND_AT_FACTOR1 = 0.8;

const MONTH_LENGTHS_COMMON = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

let gameTime = {
  year: START_YEAR_AD,
  monthIndex: 0, // 0=Jan
  day: 1,
  hour: 0,
  // Stores fractional hour progress so we can roll time forward smoothly.
  hourSub: 0,
};

function isLeapYearGregorian(year) {
  // Gregorian leap-year rule; adequate for our simple calendar.
  if (year % 4 !== 0) return false;
  if (year % 100 !== 0) return true;
  return year % 400 === 0;
}

function monthLength(year, monthIndex) {
  if (monthIndex === 1) {
    // February
    return isLeapYearGregorian(year) ? 29 : 28;
  }
  return MONTH_LENGTHS_COMMON[monthIndex] ?? 30;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatGameTime() {
  // Display format: year/month/day/hours (24h).
  // Example: 115/01/01/00h (AD is implied).
  return `Time: ${gameTime.year}/${pad2(gameTime.monthIndex + 1)}/${pad2(
    gameTime.day
  )}/${pad2(gameTime.hour)}h (AD)`;
}

function updateGameTimeUi() {
  if (!gameTimeEl) return;
  gameTimeEl.textContent = formatGameTime();
}

function advanceGameTime(realSeconds, speedFactor) {
  // Only advance while traveling.
  if (!realSeconds || realSeconds <= 0) return;

  const deltaHours = realSeconds * GAME_HOURS_PER_REAL_SECOND_AT_FACTOR1 * speedFactor;
  gameTime.hourSub += deltaHours;

  while (gameTime.hourSub >= 1) {
    gameTime.hourSub -= 1;
    gameTime.hour += 1;
    if (gameTime.hour >= 24) {
      gameTime.hour = 0;
      gameTime.day += 1;
      // Eat once per day while a character is active.
      // (Time only advances during travel animations in this version.)
      if (player.active) {
        if (player.money >= 1) {
          player.money -= 1;
          player.outOfMoneyNotified = false; // reset in case money was restored
        } else {
          player.money = 0;
          if (!player.outOfMoneyNotified) {
            player.outOfMoneyNotified = true;
            renderTradeStatus('Food costs 1 d. You have no money left.');
          }
        }
        renderPlayerUi();
      }

      const ml = monthLength(gameTime.year, gameTime.monthIndex);
      if (gameTime.day > ml) {
        gameTime.day = 1;
        gameTime.monthIndex += 1;
        if (gameTime.monthIndex >= 12) {
          gameTime.monthIndex = 0;
          gameTime.year += 1;
        }
      }
    }
  }

  updateGameTimeUi();
}

/**
 * Player state.
 * Inventory is keyed by a stable string so UI can map buy/sell buttons back to quantities.
 */
const player = {
  active: false,
  money: 0,
  currentCityId: null,
  outOfMoneyNotified: false,
  /** @type {Map<string, { name: string, quality: string, qty: number }>} */
  inventory: new Map(),
};

function sanitizeInvKeyPart(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
}

function inventoryKeyForGood(g) {
  const name = sanitizeInvKeyPart(g?.name);
  const quality = sanitizeInvKeyPart(g?.quality || '');
  return `${name}||${quality}`;
}

function escapeAttr(s) {
  // For simple attribute embedding (buttons data-*).
  return escapeHtml(s).replace(/'/g, '&#39;');
}

function renderPlayerUi() {
  if (!createCharacterBtn || !playerMoneyValueEl || !inventoryListEl) return;

  if (!player.active) {
    createCharacterBtn.disabled = false;
    playerMoneyValueEl.textContent = '—';
    inventoryListEl.textContent = 'Empty';
    return;
  }

  createCharacterBtn.disabled = true;
  playerMoneyValueEl.textContent = `${Math.floor(player.money).toLocaleString()} d.`;

  const items = [...player.inventory.values()].filter((x) => x.qty > 0);
  if (!items.length) {
    inventoryListEl.textContent = 'Empty';
    return;
  }

  items.sort((a, b) => b.qty - a.qty);
  const top = items.slice(0, 10);
  inventoryListEl.innerHTML = top
    .map(
      (it) =>
        `<div>${escapeHtml(it.name)}${
          it.quality ? ` · ${escapeHtml(it.quality)}` : ''
        } x${it.qty}</div>`
    )
    .join('');
}

function syncPlayerCityHighlight() {
  if (!cityMarkersSelection) return;
  cityMarkersSelection
    .select('circle.dot')
    .classed('dot--player', (d) => {
      if (!player.active || player.currentCityId == null) return false;
      return String(d.id) === String(player.currentCityId);
    });
}

function syncCoastalCitiesHighlight() {
  if (!cityMarkersSelection) return;
  cityMarkersSelection
    .select('circle.dot')
    .classed('dot--all-cities-highlight', (d) => {
      if (!showCoastalCitiesHighlight) return false;
      return waterAccessCityIds.has(String(d.id));
    });
}

function resetWaterSailKeys() {
  waterSailKeys.w = false;
  waterSailKeys.a = false;
  waterSailKeys.s = false;
  waterSailKeys.d = false;
}

function renderTradeStatus(message) {
  if (!statusEl) return;
  statusEl.text(message);
}

function isTextInputFocused() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  return false;
}

const ROAD_EVENTS_JSON_URL = './road_events.json';

// Road events are loaded from JSON at startup and then triggered while traveling.
let roadEvents = [];
let roadEventsByCategory = new Map(); // category -> [events]
let roadEventModalOpen = false;
const ROAD_EVENT_LOG_MAX = 5;
let roadEventLog = [];

const ROAD_EVENT_CATEGORY_WEIGHTS = {
  bandit: 0.12,
  weather: 0.1,
  trade: 0.25,
  military: 0.12,
  road: 0.15,
  social: 0.1,
  goods: 0.08,
  religious: 0.05,
  rare: 0.03,
};

let roadEventOverlayEl = null;
let roadEventContinueBtnEl = null;
let roadEventTitleEl = null;
let roadEventDescEl = null;
let roadEventEffectsEl = null;

function ensureRoadEventModalUi() {
  if (roadEventOverlayEl) return;

  roadEventOverlayEl = document.createElement('div');
  roadEventOverlayEl.className = 'road-event-overlay';
  roadEventOverlayEl.setAttribute('data-open', 'false');
  roadEventOverlayEl.setAttribute('role', 'dialog');
  roadEventOverlayEl.setAttribute('aria-modal', 'true');

  roadEventOverlayEl.innerHTML = `
    <div class="road-event-modal">
      <div class="road-event-title" id="road-event-title"></div>
      <div class="road-event-description" id="road-event-desc"></div>
      <div class="road-event-effects" id="road-event-effects"></div>
      <div class="road-event-actions">
        <button class="road-event-continue" type="button" id="road-event-continue">Continue</button>
      </div>
    </div>
  `;

  document.body.appendChild(roadEventOverlayEl);

  roadEventTitleEl = document.getElementById('road-event-title');
  roadEventDescEl = document.getElementById('road-event-desc');
  roadEventEffectsEl = document.getElementById('road-event-effects');
  roadEventContinueBtnEl = document.getElementById('road-event-continue');
}

function hideRoadEventModal() {
  if (!roadEventOverlayEl) return;
  roadEventOverlayEl.setAttribute('data-open', 'false');
}

function getTotalQtyForGoodName(goodName) {
  const nameNorm = String(goodName || '').trim().toLowerCase();
  if (!nameNorm) return 0;
  let total = 0;
  for (const entry of player.inventory.values()) {
    if (!entry?.name) continue;
    if (String(entry.name).trim().toLowerCase() === nameNorm) {
      total += Number(entry.qty) || 0;
    }
  }
  return total;
}

function getTotalQtyForAllGoods() {
  let total = 0;
  for (const entry of player.inventory.values()) {
    if (!entry?.name) continue;
    total += Number(entry.qty) || 0;
  }
  return total;
}

function eventRequiredGoodsSatisfied(roadEvent) {
  const required =
    roadEvent?.required_goods ?? roadEvent?.requiredGoods ?? null;
  if (!required) return true;

  // Support either:
  // - `required_goods: ["Silphium", "Beer"]` (qty implied as 1)
  // - `required_goods: { "Silphium": 2 }` (explicit qty)
  if (Array.isArray(required)) {
    for (const name of required) {
      if (getTotalQtyForGoodName(name) < 1) return false;
    }
    return true;
  }

  if (typeof required === 'object') {
    for (const [name, qtyRequiredRaw] of Object.entries(required)) {
      const qtyRequired = Number(qtyRequiredRaw);
      const need = Number.isFinite(qtyRequired) && qtyRequired > 0 ? qtyRequired : 1;
      if (getTotalQtyForGoodName(name) < need) return false;
    }
    return true;
  }

  return true;
}

function roadEventAppliedHasAnyEffects(applied) {
  if (!applied) return false;
  if (Number(applied.money_delta) !== 0) return true;
  if (applied.good_gain && Object.keys(applied.good_gain).length) return true;
  if (applied.good_loss && Object.keys(applied.good_loss).length) return true;
  if (applied.good_damage && Object.keys(applied.good_damage).length) return true;
  return false;
}

/**
 * Preview which effect parts will actually apply, based on player's current state.
 * Does not mutate player state.
 */
function computeRoadEventAppliedSummary(roadEvent) {
  const effects = roadEvent?.effects || {};
  const totalGoodsQty = getTotalQtyForAllGoods();
  const applied = {
    money_delta: 0,
    good_gain: {}, // name -> qty
    good_loss: {}, // name -> qty
    good_damage: {}, // name -> pct float (0..1)
  };

  // If this event requires specific goods, do not apply anything when missing.
  if (!eventRequiredGoodsSatisfied(roadEvent)) {
    return applied;
  }

  const moneyDelta = Number(effects.money_delta);
  if (totalGoodsQty >= 1 && Number.isFinite(moneyDelta) && moneyDelta !== 0) {
    const req = Math.trunc(moneyDelta);
    if (req > 0) {
      applied.money_delta = req;
    } else {
      // Clamp so we never go below 0 denarii.
      const lossAbs = Math.min(Math.abs(req), Number(player.money) || 0);
      applied.money_delta = -lossAbs;
    }
  }

  const goodGain = effects.good_gain || {};
  for (const [name, qty] of Object.entries(goodGain)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) continue;
    // Requirement: player must have cargo AND already own this specific good.
    if (totalGoodsQty < 1) continue;
    const hasQty = getTotalQtyForGoodName(name);
    if (hasQty <= 0) continue; // requirement: skip silently
    applied.good_gain[name] = q;
  }

  const goodLoss = effects.good_loss || {};
  for (const [name, qty] of Object.entries(goodLoss)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) continue;
    const hasQty = getTotalQtyForGoodName(name);
    if (hasQty <= 0) continue; // requirement: skip silently
    const qActual = Math.min(q, hasQty);
    if (qActual > 0) applied.good_loss[name] = qActual;
  }

  const goodDamage = effects.good_damage || {};
  for (const [name, pct] of Object.entries(goodDamage)) {
    const p = Number(pct);
    if (!Number.isFinite(p) || p <= 0) continue;
    const hasQty = getTotalQtyForGoodName(name);
    if (hasQty <= 0) continue; // requirement: skip silently
    applied.good_damage[name] = p;
  }

  return applied;
}

function showRoadEventModal(roadEvent, onContinue) {
  ensureRoadEventModalUi();

  if (!roadEvent || !roadEventEffectsEl) return;

  if (roadEventTitleEl) roadEventTitleEl.textContent = roadEvent.title || 'Road Event';
  if (roadEventDescEl) roadEventDescEl.textContent = roadEvent.description || '';

  // Effects display in the exact order requested.
  const applied = computeRoadEventAppliedSummary(roadEvent);
  const moneyDelta = Number(applied.money_delta);

  let html = '';
  if (Number.isFinite(moneyDelta) && moneyDelta !== 0) {
    const cls =
      moneyDelta > 0 ? 'road-event-effect--money-pos' : 'road-event-effect--money-neg';
    const sign = moneyDelta > 0 ? '+' : '-';
    const valAbs = Math.abs(Math.trunc(moneyDelta));
    html += `<div class="road-event-effect ${cls}">${sign}${valAbs} denarii</div>`;
  }

  const goodGain = applied.good_gain || {};
  for (const [name, qty] of Object.entries(goodGain)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q === 0) continue;
    const val = Number.isInteger(q) ? q : q;
    html += `<div class="road-event-effect road-event-effect--gain">+ ${escapeHtml(
      String(val)
    )} ${escapeHtml(name)}</div>`;
  }

  const goodLoss = applied.good_loss || {};
  for (const [name, qty] of Object.entries(goodLoss)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q === 0) continue;
    const val = Number.isInteger(q) ? q : q;
    html += `<div class="road-event-effect road-event-effect--loss">- ${escapeHtml(
      String(val)
    )} ${escapeHtml(name)}</div>`;
  }

  const goodDamage = applied.good_damage || {};
  for (const [name, pct] of Object.entries(goodDamage)) {
    const p = Number(pct);
    if (!Number.isFinite(p) || p <= 0) continue;
    const pctInt = Math.max(0, Math.min(100, Math.round(p * 100)));
    html += `<div class="road-event-effect road-event-effect--damage">- ${pctInt}% ${escapeHtml(
      name
    )} damaged</div>`;
  }

  if (roadEventEffectsEl) roadEventEffectsEl.innerHTML = html;

  if (roadEventContinueBtnEl) {
    roadEventContinueBtnEl.onclick = () => {
      hideRoadEventModal();
      onContinue?.();
    };
  }

  roadEventOverlayEl.setAttribute('data-open', 'true');
}

function getRoadEventPreferredQualityForGoodName(travelCity, goodName) {
  if (!travelCity?.goods || !Array.isArray(travelCity.goods)) return null;
  const target = String(goodName || '').trim().toLowerCase();
  for (const g of travelCity.goods) {
    if (!g?.name) continue;
    if (String(g.name).trim().toLowerCase() === target) {
      return g.quality || 'Common';
    }
  }
  return null;
}

function applyRoadEventEffectsToPlayer(roadEvent, travelCityForQuality) {
  if (!roadEvent?.effects) return;
  const effects = roadEvent.effects || {};
  const applied = computeRoadEventAppliedSummary(roadEvent);

  if (Number.isFinite(applied.money_delta) && applied.money_delta !== 0) {
    player.money = Math.max(
      0,
      (Number(player.money) || 0) + applied.money_delta
    );
  }

  const addGoodGain = (goodName, qty) => {
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) return;

    const nameNorm = String(goodName || '').trim().toLowerCase();
    if (!nameNorm) return;

    // Prefer adding to an existing entry for this good (any quality).
    for (const entry of player.inventory.values()) {
      if (!entry?.name) continue;
      if (String(entry.name).trim().toLowerCase() === nameNorm) {
        entry.qty += q;
        return;
      }
    }

    // Otherwise, pick the quality offered in the destination city.
    const preferredQuality =
      getRoadEventPreferredQualityForGoodName(travelCityForQuality, goodName) ||
      'Common';

    const key = inventoryKeyForGood({ name: goodName, quality: preferredQuality });
    player.inventory.set(key, {
      name: String(goodName).trim(),
      quality: preferredQuality,
      qty: q,
    });
  };

  const removeGoodLoss = (goodName, qty) => {
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) return;

    const nameNorm = String(goodName || '').trim().toLowerCase();
    if (!nameNorm) return;

    let remaining = q;
    // Remove from the largest stacks first for a deterministic "min 0" behavior.
    const matches = [];
    for (const [key, entry] of player.inventory.entries()) {
      if (!entry?.name) continue;
      if (String(entry.name).trim().toLowerCase() === nameNorm) {
        matches.push({ key, entry });
      }
    }
    matches.sort((a, b) => b.entry.qty - a.entry.qty);

    for (const m of matches) {
      if (remaining <= 0) break;
      const take = Math.min(m.entry.qty, remaining);
      m.entry.qty -= take;
      remaining -= take;
      if (m.entry.qty <= 0) {
        player.inventory.delete(m.key);
      }
    }
  };

  const applyGoodDamage = (goodName, pct) => {
    const p = Number(pct);
    if (!Number.isFinite(p) || p <= 0) return;

    const nameNorm = String(goodName || '').trim().toLowerCase();
    if (!nameNorm) return;

    const factor = Math.max(0, 1 - Math.min(1, p));
    for (const [key, entry] of player.inventory.entries()) {
      if (!entry?.name) continue;
      if (String(entry.name).trim().toLowerCase() !== nameNorm) continue;
      const newQty = Math.floor(entry.qty * factor);
      entry.qty = newQty;
      if (entry.qty <= 0) player.inventory.delete(key);
    }
  };

  for (const [name, qty] of Object.entries(applied.good_gain || {})) {
    addGoodGain(name, qty);
  }

  for (const [name, qty] of Object.entries(applied.good_loss || {})) {
    removeGoodLoss(name, qty);
  }

  for (const [name, pct] of Object.entries(applied.good_damage || {})) {
    applyGoodDamage(name, pct);
  }

  return applied;
}

function pickRandomRoadEventWeightedByCategory() {
  if (!roadEvents?.length) return null;

  const availableCats = Object.keys(ROAD_EVENT_CATEGORY_WEIGHTS).filter(
    (cat) => (roadEventsByCategory.get(cat) || []).length > 0
  );
  if (!availableCats.length) return null;

  const total = availableCats.reduce(
    (sum, cat) => sum + ROAD_EVENT_CATEGORY_WEIGHTS[cat],
    0
  );
  let r = Math.random() * total;
  for (const cat of availableCats) {
    r -= ROAD_EVENT_CATEGORY_WEIGHTS[cat];
    if (r <= 0) {
      const pool = roadEventsByCategory.get(cat) || [];
      if (!pool.length) return null;
      return pool[Math.floor(Math.random() * pool.length)];
    }
  }

  // Fallback: uniform choice among the last category.
  const lastCat = availableCats[availableCats.length - 1];
  const pool = roadEventsByCategory.get(lastCat) || [];
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

function formatRoadEventForLog(roadEvent, applied) {
  const effects = roadEvent?.effects || {};
  const parts = [];
  const moneyDelta = Number(applied?.money_delta ?? effects.money_delta);
  if (Number.isFinite(moneyDelta) && moneyDelta !== 0) {
    const sign = moneyDelta > 0 ? '+' : '-';
    parts.push(`${sign} ${Math.abs(Math.floor(moneyDelta))} denarii`);
  }
  const goodGain = applied?.good_gain ?? effects.good_gain ?? {};
  for (const [name, qty] of Object.entries(goodGain)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q === 0) continue;
    parts.push(`+ ${q} ${name}`);
  }
  const goodLoss = applied?.good_loss ?? effects.good_loss ?? {};
  for (const [name, qty] of Object.entries(goodLoss)) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q === 0) continue;
    parts.push(`- ${q} ${name}`);
  }
  const goodDamage = applied?.good_damage ?? effects.good_damage ?? {};
  for (const [name, pct] of Object.entries(goodDamage)) {
    const p = Number(pct);
    if (!Number.isFinite(p) || p <= 0) continue;
    const pctInt = Math.max(0, Math.min(100, Math.round(p * 100)));
    parts.push(`- ${pctInt}% ${name} damaged`);
  }
  return parts.length ? `${roadEvent.title}: ${parts.join(', ')}` : roadEvent.title;
}

function pushRoadEventToLog(roadEvent, applied) {
  const msg = formatRoadEventForLog(roadEvent, applied);
  roadEventLog.unshift(msg);
  roadEventLog = roadEventLog.slice(0, ROAD_EVENT_LOG_MAX);

  const logWrap = document.getElementById('road-event-log');
  if (!logWrap) return;

  logWrap.innerHTML = `
    <div class="road-event-log-title">Recent road events</div>
    <div class="road-event-log-items">
      ${roadEventLog
        .map((x) => `<div class="road-event-log-item">${escapeHtml(x)}</div>`)
        .join('')}
    </div>
  `;
}

const CATEGORY_DOT_FILL = {
  military: '#e64545',
  luxury: '#9b59d6',
  agricultural: '#3cb371',
  raw: '#8b5a2b',
  mixed: '#8892a6',
};

const GOODS_KEYWORDS = {
  military: [
    'weapon',
    'weapons',
    'armour',
    'armor',
    'sword',
    'spear',
    'shield',
    'helmet',
    'pilum',
    'gladius',
    'scutum',
    'lorica',
    'military',
    'blade',
    'javelin',
    'chainmail',
    'mail',
  ],
  luxury: [
    'silk',
    'spice',
    'spices',
    'purple',
    'dye',
    'tyrian',
    'gold',
    'silver',
    'incense',
    'ivory',
    'pearl',
    'perfume',
    'gem',
    'gems',
    'amber',
    'ebony',
    'carnelian',
    'lapis',
    'porphyry',
    // Ensure all purchasable goods names in `cities_with_goods.csv` match at least one
    // category keyword group (so items like "Parchment" don't fall into the "mixed" fallback).
    'alabaster',
    'alum',
    'balsam',
    'boxwood',
    'cedar wood',
    'cedrus wood',
    'cinnamon',
    'clipeus',
    'composite bow',
    'cotton',
    'emeralds',
    'esparto grass',
    'exotic animals',
    'fine pottery',
    'furs',
    'galea imperialis',
    'glass',
    'glass vessels',
    'glassware',
    'granite',
    'hasta',
    'hazelnuts',
    'hemp rope',
    'hides',
    'horses',
    'indian cotton',
    'kopis',
    'leather',
    'lentils',
    'linen',
    'manica',
    'mastic',
    'myrrh',
    'natron',
    'onyx',
    'ostrich feathers',
    'oysters',
    'papyrus',
    'papyrus scrolls',
    'parchment',
    'pepper',
    'pistachios',
    'pottery',
    'pugio',
    'raisins',
    'resin',
    'samian pottery',
    'sica',
    'silphium',
    'slaves',
    'spatha',
    'sponges',
    'tuna',
    'wax',
    'wild animals',
    'xiphos',
  ],
  agricultural: [
    'grain',
    'olive',
    'wine',
    'garum',
    'wheat',
    'barley',
    'honey',
    'beer',
    'fish',
    'salted fish',
    'meat',
    'cheese',
    'fig',
    'dates',
    'fruit',
    'cattle',
  ],
  raw: [
    'iron',
    'timber',
    'copper',
    'lead',
    'marble',
    'stone',
    'ore',
    'clay',
    'bronze',
    'tin',
    'sulfur',
    'sulphur',
    'salt',
    'wool',
    'flax',
    'quarry',
    // Tie-break for "Arretine Pottery":
    // it matches raw keyword "tin" (substring), and also matches luxury keyword "pottery".
    // Adding the full phrase ensures it scores raw > luxury.
    'arretine pottery',
  ],
};

/** Great-circle distance in km (for synthetic road weights). */
function haversineKm(lonLatA, lonLatB) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const [lon1, lat1] = lonLatA;
  const [lon2, lat2] = lonLatB;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function goodsForCityFromGeo(cityId) {
  if (!citiesGeo?.features?.length) return [];
  const idStr = String(cityId);
  for (const f of citiesGeo.features) {
    const p = f.properties || {};
    const fid = p.id ?? f.id;
    if (fid !== undefined && fid !== null && String(fid) === idStr) {
      return parseGoods(p);
    }
  }
  return [];
}

/** Goods for map tooltips / detail: point data, then cities_with_goods.csv via GeoJSON. */
function getGoodsForPoint(d) {
  if (!d) return [];
  let g = Array.isArray(d.goods) ? d.goods : parseGoods({ goods: d.goods });
  if (g.length) return g;
  return goodsForCityFromGeo(d.id);
}

function escapeHtml(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseGoods(props) {
  if (!props) return [];
  let g = props.goods;
  if (Array.isArray(g)) return g;
  if (typeof g === 'string') {
    try {
      const x = JSON.parse(g);
      return Array.isArray(x) ? x : [];
    } catch {
      return [];
    }
  }
  return [];
}

function classifyGoodsCategory(goods) {
  if (!goods?.length) return 'mixed';
  const scores = { military: 0, luxury: 0, agricultural: 0, raw: 0 };
  for (const item of goods) {
    const name = String(item?.name || '').toLowerCase();
    if (!name) continue;
    for (const kw of GOODS_KEYWORDS.military) {
      if (name.includes(kw)) scores.military += 1;
    }
    for (const kw of GOODS_KEYWORDS.luxury) {
      if (name.includes(kw)) scores.luxury += 1;
    }
    for (const kw of GOODS_KEYWORDS.agricultural) {
      if (name.includes(kw)) scores.agricultural += 1;
    }
    for (const kw of GOODS_KEYWORDS.raw) {
      if (name.includes(kw)) scores.raw += 1;
    }
  }
  const max = Math.max(
    scores.military,
    scores.luxury,
    scores.agricultural,
    scores.raw
  );
  if (max === 0) return 'mixed';
  const winners = Object.entries(scores)
    .filter(([, v]) => v === max)
    .map(([k]) => k);
  if (winners.length !== 1) return 'mixed';
  return winners[0];
}

function qualityClass(q) {
  const s = String(q || '').toLowerCase();
  if (s.includes('master')) return 'quality-masterwork';
  if (s.includes('fine')) return 'quality-fine';
  return 'quality-common';
}

function rebuildCheapestIndexFromGeo(geo) {
  cheapestByGoodMap = new Map();
  mostExpensiveByGoodMap = new Map();
  if (!geo?.features?.length) return;

  for (const f of geo.features) {
    const p = f.properties || {};
    const cid = p.id ?? f.id;
    const label = p.label ?? p.name ?? 'Unknown city';
    const goods = parseGoods(p);
    for (const g of goods) {
      const price = Number(g.base_price);
      if (!Number.isFinite(price)) continue;
      const key = String(g.name || '').trim().toLowerCase();
      if (!key) continue;
      const cur = cheapestByGoodMap.get(key);
      if (!cur || price < cur.price) {
        cheapestByGoodMap.set(key, {
          cityId: cid,
          label,
          price,
          goodName: g.name || key,
        });
      }

      const curMax = mostExpensiveByGoodMap.get(key);
      if (!curMax || price > curMax.price) {
        mostExpensiveByGoodMap.set(key, {
          cityId: cid,
          label,
          price,
          goodName: g.name || key,
        });
      }
    }
  }

  const dl = document.getElementById('good-names-list');
  if (dl) {
    dl.innerHTML = '';
    const names = new Set();
    for (const f of geo.features) {
      for (const g of parseGoods(f.properties || {})) {
        if (g?.name) names.add(String(g.name));
      }
    }
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    for (const n of sorted) {
      const o = document.createElement('option');
      o.value = n;
      dl.appendChild(o);
    }
  }
}

function hideCityDetailPanel() {
  cityDetailOpen = false;
  const el = document.getElementById('city-detail');
  if (el) {
    el.innerHTML = '';
    el.classList.remove('city-detail--visible');
  }
}

function showCityDetailPanel(d) {
  cityDetailOpen = true;
  const panel = document.getElementById('city-detail');
  if (!panel) return;

  const canTrade =
    player.active &&
    player.currentCityId != null &&
    String(d.id) === String(player.currentCityId);

  let goods = Array.isArray(d.goods) ? d.goods : parseGoods({ goods: d.goods });
  if (!goods.length) goods = goodsForCityFromGeo(d.id);
  const sorted = [...goods].sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''))
  );

  let html = `<h3 class="city-detail-title">${escapeHtml(d.label)}</h3>`;
  const popLine =
    d.population !== null && Number.isFinite(Number(d.population))
      ? formatPopulation(d.population)
      : d.rank != null && Number.isFinite(Number(d.rank))
        ? `unknown (site rank ${Number(d.rank)})`
        : 'unknown';
  html += `<p class="city-detail-pop">Population: ${popLine}</p>`;
  if (d.roadConnected === false) {
    html +=
      '<p class="city-detail-roadwarn">No road links to this site in the dataset — travel mode may not find a route.</p>';
  }
  if (!sorted.length) {
    html += '<p class="city-detail-empty">No goods listed for this city in cities_with_goods.csv.</p>';
  } else {
    html += '<ul class="city-detail-goods">';
    for (const g of sorted) {
      const qc = qualityClass(g.quality);
      const key = inventoryKeyForGood(g);
      const ownedQty = player.inventory.get(key)?.qty ?? 0;
      const buyPrice = Number(g.base_price);
      const sellPrice =
        Number.isFinite(buyPrice)
          ? Math.round(buyPrice * SELL_PRICE_MULTIPLIER)
          : null;

      // Selling tax rule:
      // - Cities with population > 20000 charge 10% tax on selling.
      // - Goods cheaper than 9 d. per piece are exempt from this tax.
      const cityPop = d.population;
      const cityHasTax = cityPop !== null && cityPop !== undefined && Number.isFinite(Number(cityPop));
      const applySellTax = cityHasTax && Number(cityPop) > 20000 && Number.isFinite(buyPrice) && buyPrice >= 9;
      const taxedSellPrice =
        sellPrice == null
          ? null
          : applySellTax
            ? Math.round(sellPrice * 0.9)
            : sellPrice;

      const buyDisabled =
        !canTrade || !Number.isFinite(buyPrice) || player.money < buyPrice;
      const sellDisabled =
        !canTrade || !Number.isFinite(buyPrice) || ownedQty <= 0 || sellPrice == null;

      html += `<li>
        <span class="good-line-name ${qc}">${escapeHtml(g.name)}</span>
        <span class="good-line-meta">${escapeHtml(g.quality || '—')} · ${escapeHtml(
          String(g.base_price)
        )} d.</span>
        ${
          canTrade
            ? `<div class="trade-actions">
                <button class="trade-btn trade-btn--buy" type="button"
                  data-action="buy"
                  data-key="${escapeAttr(key)}"
                  data-price="${escapeAttr(String(buyPrice))}"
                  data-item-name="${escapeAttr(String(g.name || ''))}"
                  data-item-quality="${escapeAttr(String(g.quality || ''))}"
                  ${buyDisabled ? 'disabled' : ''}>
                  Buy (1)
                </button>
                <button class="trade-btn trade-btn--sell" type="button"
                  data-action="sell"
                  data-key="${escapeAttr(key)}"
                  data-sell-price="${escapeAttr(
                    String(taxedSellPrice ?? '')
                  )}"
                  data-item-name="${escapeAttr(String(g.name || ''))}"
                  data-item-quality="${escapeAttr(String(g.quality || ''))}"
                  ${sellDisabled ? 'disabled' : ''}>
                  Sell (1)
                </button>
              </div>
              <div class="good-line-meta" style="margin-top:4px;">
                Owned: ${ownedQty}
              </div>`
            : ''
        }
      </li>`;
    }
    html += '</ul>';
  }
  html +=
    '<p class="city-detail-source">Goods from <code>cities_with_goods.csv</code> (via <code>/api/cities</code>).</p>';
  panel.innerHTML = html;
  panel.classList.add('city-detail--visible');

  // Bind buy/sell buttons for this city.
  if (!canTrade) return;

  const buySellButtons = panel.querySelectorAll('button.trade-btn[data-action]');
  for (const btn of buySellButtons) {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      const key = btn.dataset.key;
      if (!action || !key) return;

      if (action === 'buy') {
        const price = Number(btn.dataset.price);
        const name = btn.dataset.itemName || '';
        const quality = btn.dataset.itemQuality || '';
        if (!Number.isFinite(price)) return;
        if (player.money < price) {
          renderTradeStatus('Not enough money to buy this.');
          return;
        }

        player.money -= price;
        const entry =
          player.inventory.get(key) ||
          ({ name, quality, qty: 0 });
        entry.qty += 1;
        player.inventory.set(key, entry);
        renderPlayerUi();
        showCityDetailPanel(d); // refresh owned qty + button disabled state
        renderTradeStatus(`Bought 1x ${name}.`);
      }

      if (action === 'sell') {
        const sellPrice = Number(btn.dataset.sellPrice);
        const name = btn.dataset.itemName || '';
        const quality = btn.dataset.itemQuality || '';
        const entry = player.inventory.get(key);
        if (!entry || entry.qty <= 0) return;
        if (!Number.isFinite(sellPrice)) return;

        entry.qty -= 1;
        if (entry.qty <= 0) player.inventory.delete(key);
        player.money += sellPrice;
        renderPlayerUi();
        showCityDetailPanel(d);
        renderTradeStatus(`Sold 1x ${name}.`);
      }
    });
  }
}

function showHoverGoodsTooltip(d, clientX, clientY) {
  const wrapRect = mapWrapEl.getBoundingClientRect();
  const top3 = [...getGoodsForPoint(d)]
    .filter((g) => Number.isFinite(Number(g.base_price)))
    .sort((a, b) => Number(a.base_price) - Number(b.base_price))
    .slice(0, 3);

  let html = `<div class="tooltip-rich-title">${escapeHtml(d.label)}</div>`;
  if (top3.length) {
    html += '<div class="tooltip-rich-sub">Lowest prices here</div><ul class="tooltip-rich-goods">';
    for (const g of top3) {
      const qc = qualityClass(g.quality);
      html += `<li><span class="${qc}">${escapeHtml(g.name)}</span> · ${g.base_price} d.</li>`;
    }
    html += '</ul>';
  } else {
    html += '<div class="tooltip-rich-sub">No priced goods</div>';
  }

  tooltipEl
    .attr('class', 'tooltip tooltip--rich')
    .html(html)
    .style('left', `${clientX - wrapRect.left}px`)
    .style('top', `${clientY - wrapRect.top}px`);
  tooltipEl.attr('data-visible', 'true');
}

function formatPopulation(pop) {
  if (pop === null || pop === undefined) return 'unknown';
  const n = Number(pop);
  if (!Number.isFinite(n)) return 'unknown';
  return Math.round(n).toLocaleString();
}

function showTooltip(label, clientX, clientY, population = null) {
  const wrapRect = mapWrapEl.getBoundingClientRect();
  const popText = population !== null ? ` (${formatPopulation(population)})` : '';
  tooltipEl
    .attr('class', 'tooltip')
    .text(`${label}${popText}`)
    .style('left', `${clientX - wrapRect.left}px`)
    .style('top', `${clientY - wrapRect.top}px`);
  tooltipEl.attr('data-visible', 'true');
}

function hideTooltip() {
  tooltipEl.attr('data-visible', 'false');
  tooltipEl.attr('class', 'tooltip');
  tooltipEl.html('');
}

function snapPlayerToNearestRoadCityFromTravelPosition() {
  if (!player.active) return;
  if (!travelAnimCurrentXY || !cityById) return;

  let best = null;
  let bestD2 = Infinity;
  for (const city of cityById.values()) {
    if (city?.roadConnected === false) continue;
    if (!city?.xy) continue;
    const dx = city.xy[0] - travelAnimCurrentXY[0];
    const dy = city.xy[1] - travelAnimCurrentXY[1];
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = city;
    }
  }
  if (!best) return;

  player.currentCityId = best.id;
  selectedCityId = best.id;
  selectedCity = null;
  renderPlayerUi();
  syncPlayerCityHighlight();
  if (cityMarkersSelection) {
    cityMarkersSelection
      .select('circle.dot')
      .classed('dot--selected', (d) => String(d.id) === String(selectedCityId));
  }
  showCityDetailPanel(best);
  renderTradeStatus(`Travel cancelled. Arrived at nearest city: ${best.label}.`);
}

function clearTravelSelection() {
  travelStartCityId = null;
  travelEndCityId = null;
  travelStartCity = null;
  travelEndCity = null;
  if (travelAnimRafId) {
    snapPlayerToNearestRoadCityFromTravelPosition();
    cancelAnimationFrame(travelAnimRafId);
    travelAnimRafId = null;
  }
  travelAnimCurrentXY = null;
  if (travelStatusEl) travelStatusEl.textContent = 'Click two cities';
  if (routeLayerEl) {
    routeLayerEl.style('display', 'none');
    routeLayerEl.selectAll('*').remove();
  }
}

if (travelModeEl) {
  travelModeEl.addEventListener('change', () => {
    travelMode = !!travelModeEl.checked;
    selectedCityId = null;
    selectedCity = null;
    hideTooltip();
    hideCityDetailPanel();
    // Clear only "selection ring" while keeping the player highlight.
    if (cityMarkersSelection) {
      cityMarkersSelection.select('circle.dot').classed('dot--selected', false);
    }
    clearTravelSelection();
    if (travelStatusEl) {
      if (player.active && player.currentCityId != null) {
        travelStatusEl.textContent = 'Click a city to travel';
      } else {
        if (player.active) {
          travelStatusEl.textContent = 'Click a city to set your starting location';
        } else {
          travelStatusEl.textContent = 'Click two cities';
        }
      }
    }
  });
}

if (waterSailModeEl) {
  waterSailModeEl.addEventListener('change', () => {
    waterSailMode = !!waterSailModeEl.checked;
    if (!waterSailMode) {
      resetWaterSailKeys();
      if (waterSailActiveRuntime?.sailRafId) {
        cancelAnimationFrame(waterSailActiveRuntime.sailRafId);
      }
      waterSailActiveRuntime = null;
      if (travelStatusEl) travelStatusEl.textContent = 'Water sail mode off';
      return;
    }
    waterSailLonLat = null;
    if (travelStatusEl) {
      travelStatusEl.textContent = 'Water sail mode on';
    }
    // Rendering sets up projection-specific sail loop.
    render();
  });
}

if (showWaterAccessBtnEl) {
  showWaterAccessBtnEl.addEventListener('click', () => {
    showCoastalCitiesHighlight = !showCoastalCitiesHighlight;
    showWaterAccessBtnEl.textContent = showCoastalCitiesHighlight
      ? 'Hide coastal cities'
      : 'Show coastal cities';
    syncCoastalCitiesHighlight();
  });
}

function lonLatFromFeature(feature) {
  const g = feature?.geometry;
  if (!g) return null;
  if (g.type === 'Point') return g.coordinates;
  if (g.type === 'MultiPoint') return g.coordinates?.[0] ?? null;
  return null;
}

function roadsToFeatureCollection(topo) {
  if (!topo?.objects) return null;
  const obj = topo.objects.base_routes;
  if (!obj) return null;
  const fc = topojson.feature(topo, obj);
  if (!fc) return null;
  if (fc.type === 'FeatureCollection') return fc;
  if (fc.type === 'Feature') return { type: 'FeatureCollection', features: [fc] };
  if (fc.type === 'GeometryCollection') {
    return { type: 'FeatureCollection', features: [] };
  }
  return fc;
}

/** Orbis water segment types (endpoints mark “water-connected” cities; we do not use these polylines for travel). */
const ORBIS_WATER_ROUTE_TYPES = new Set(['sea', 'coastal', 'overseas', 'ferry']);

// Coastal-to-coastal water travel speed multiplier vs land.
// User requirement: water travel is 2x faster than land travel.
const WATER_SPEEDUP_VS_LAND = 2;
const WATER_LINK_MAX_PX = 190; // ~5 cm on common desktop displays
/** ~0.06° ≈ 4–7 km — probe for coast / near-water cities */
const COAST_PROBE_DELTA_DEG = 0.065;

/**
 * Sample lon/lat along LineString / MultiLineString for land/water tests.
 * @param {GeoJSON.Geometry} geom
 * @param {number} maxSamples
 * @returns {number[][]}
 */
function sampleLonLatsAlongLineGeom(geom, maxSamples) {
  const out = [];
  const addLine = (line) => {
    if (!line?.length) return;
    const n = line.length;
    if (n === 1) {
      out.push(line[0]);
      return;
    }
    const step = Math.max(1, Math.ceil(n / maxSamples));
    for (let i = 0; i < n; i += step) out.push(line[i]);
    const last = line[n - 1];
    if (out[out.length - 1] !== last) out.push(last);
  };
  if (!geom) return out;
  if (geom.type === 'LineString') addLine(geom.coordinates);
  else if (geom.type === 'MultiLineString') {
    for (const line of geom.coordinates || []) addLine(line);
  }
  return out;
}

/**
 * Land = inside the empire AD 117 border GeoJSON; outside = water for our rules.
 * @param {GeoJSON.GeoJSON} empireDatum Feature or geometry from /api/empire
 */
function isPointLandByEmpire(lon, lat, empireDatum) {
  if (!empireDatum || lon == null || lat == null) return true;
  const lonN = Number(lon);
  const latN = Number(lat);
  const pt = [lonN, latN];
  // Quantized cache key keeps memory bounded while reusing repeated checks.
  const key = `${Math.round(lonN * 10000)}:${Math.round(latN * 10000)}`;
  try {
    let cacheForDatum = landContainsCacheByDatum.get(empireDatum);
    if (!cacheForDatum) {
      cacheForDatum = new Map();
      landContainsCacheByDatum.set(empireDatum, cacheForDatum);
    }
    const hit = cacheForDatum.get(key);
    if (hit !== undefined) return hit;

    // If we pass an un-normalized FeatureCollection, keep the old fallback.
    // When we pass `empireContainsGeo`, this branch is skipped for speed.
    if (empireDatum.type === 'FeatureCollection' && empireDatum.features?.length) {
      for (const f of empireDatum.features) {
        if (d3.geoContains(f, pt)) {
          cacheForDatum.set(key, true);
          return true;
        }
      }
      cacheForDatum.set(key, false);
      return false;
    }
    const res = d3.geoContains(empireDatum, pt);
    cacheForDatum.set(key, res);
    return res;
  } catch {
    return true;
  }
}

// Make geoContains faster by avoiding "loop over features per point".
// We preserve semantics: containment against a FeatureCollection is equivalent
// to containment against a MultiPolygon made of all sub-polygons.
function normalizeEmpireForContains(empireDatum) {
  if (!empireDatum) return empireDatum;
  try {
    if (
      empireDatum.type === 'FeatureCollection' &&
      Array.isArray(empireDatum.features) &&
      empireDatum.features.length
    ) {
      const multipoly = [];
      for (const f of empireDatum.features) {
        const g = f?.geometry;
        if (!g) continue;
        if (g.type === 'Polygon') {
          multipoly.push(g.coordinates);
        } else if (g.type === 'MultiPolygon') {
          multipoly.push(...g.coordinates);
        }
      }
      if (multipoly.length) {
        return {
          type: 'Feature',
          geometry: {
            type: 'MultiPolygon',
            coordinates: multipoly,
          },
        };
      }
    }

    if (empireDatum.type === 'Feature') return empireDatum;
    if (empireDatum.type === 'Polygon' || empireDatum.type === 'MultiPolygon') {
      return { type: 'Feature', geometry: empireDatum };
    }
  } catch {
    // If normalization fails, fall back to the original.
  }
  return empireDatum;
}


/** True if every sampled point on the route lies outside the empire (open-water-only path). */
function orbisRouteIsOnlyOutsideEmpire(feature, empireDatum) {
  const g = feature?.geometry;
  if (!g) return false;
  const pts = sampleLonLatsAlongLineGeom(g, 24);
  if (!pts.length) return false;
  for (const c of pts) {
    if (!Array.isArray(c) || c.length < 2) continue;
    if (isPointLandByEmpire(c[0], c[1], empireDatum)) return false;
  }
  return true;
}

function syntheticConnectorMidpointOnLand(oLonLat, bLonLat, empireDatum) {
  const midLon = (oLonLat[0] + bLonLat[0]) / 2;
  const midLat = (oLonLat[1] + bLonLat[1]) / 2;
  return isPointLandByEmpire(midLon, midLat, empireDatum);
}

/** City sits on land but is adjacent to water (empire border / sea), or already off-land in data. */
function isCityCoastalOrNearWater(lonLat, empireDatum) {
  const [lon, lat] = lonLat;
  if (!empireDatum) return false;
  if (!isPointLandByEmpire(lon, lat, empireDatum)) return true;
  const d = COAST_PROBE_DELTA_DEG;
  const probes = [
    [d, 0],
    [-d, 0],
    [0, d],
    [0, -d],
    [d, d],
    [d, -d],
    [-d, d],
    [-d, -d],
  ];
  for (const [dx, dy] of probes) {
    if (!isPointLandByEmpire(lon + dx, lat + dy, empireDatum)) return true;
  }
  return false;
}

function isPointLandByMask(lon, lat, landDatum, fallbackEmpireDatum) {
  if (landDatum) {
    try {
      const lonN = Number(lon);
      const latN = Number(lat);
      const key = `${Math.round(lonN * 10000)}:${Math.round(latN * 10000)}`;
      let cacheForDatum = landContainsCacheByDatum.get(landDatum);
      if (!cacheForDatum) {
        cacheForDatum = new Map();
        landContainsCacheByDatum.set(landDatum, cacheForDatum);
      }
      const hit = cacheForDatum.get(key);
      if (hit !== undefined) return hit;
      const res = d3.geoContains(landDatum, [lonN, latN]);
      cacheForDatum.set(key, res);
      return res;
    } catch {
      // fall back
    }
  }
  return isPointLandByEmpire(lon, lat, fallbackEmpireDatum);
}

/**
 * If a city point falls in water due to source-data mismatch, move it to nearby land.
 * Keeps city gameplay data intact, only adjusts map placement coordinates.
 */
function snapLonLatToNearestLand(lonLat, landDatum, empireDatum) {
  if (!Array.isArray(lonLat) || lonLat.length < 2) return lonLat;
  const [lon, lat] = lonLat;
  if (isPointLandByMask(lon, lat, landDatum, empireDatum)) return lonLat;

  // Expanding search rings around the point.
  const radii = [0.02, 0.03, 0.045, 0.06, 0.08, 0.11];
  const steps = 32;
  for (const r of radii) {
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const cand = [lon + Math.cos(a) * r, lat + Math.sin(a) * r];
      if (isPointLandByMask(cand[0], cand[1], landDatum, empireDatum)) {
        return cand;
      }
    }
  }
  return lonLat;
}

/**
 * Ensure a city is positioned inside empire borders.
 * Prefer points that are both inside empire and on land; fallback to inside empire.
 */
function snapLonLatInsideEmpire(lonLat, landDatum, empireDatum) {
  if (!Array.isArray(lonLat) || lonLat.length < 2) return lonLat;
  const [lon, lat] = lonLat;
  const insideEmpire = isPointLandByEmpire(lon, lat, empireDatum);
  const onLand = isPointLandByMask(lon, lat, landDatum, empireDatum);
  if (insideEmpire && onLand) return lonLat;

  const radii = [0.01, 0.02, 0.03, 0.045, 0.06, 0.08, 0.11, 0.15, 0.2];
  const steps = 48;
  let insideOnlyFallback = null;
  for (const r of radii) {
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const cand = [lon + Math.cos(a) * r, lat + Math.sin(a) * r];
      const candInside = isPointLandByEmpire(cand[0], cand[1], empireDatum);
      if (!candInside) continue;
      if (!insideOnlyFallback) insideOnlyFallback = cand;
      if (isPointLandByMask(cand[0], cand[1], landDatum, empireDatum)) return cand;
    }
  }
  return insideOnlyFallback || lonLat;
}

/**
 * Pick a nearby water point around a coastal city so sailing starts offshore
 * instead of exactly on the border/city marker.
 */
function pickOffshoreSpawnLonLat(cityLonLat, empireDatum) {
  if (!Array.isArray(cityLonLat) || cityLonLat.length < 2) return null;
  const [lon, lat] = cityLonLat;

  // If already in water, keep position.
  if (!isPointLandByEmpire(lon, lat, empireDatum)) return cityLonLat;

  // Probe in rings around the city until we find water.
  // Start farther from coastline so spawn is clearly offshore.
  const radii = [0.05, 0.07, 0.09, 0.12, 0.16, 0.2];
  const steps = 24;
  for (const r of radii) {
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const cand = [lon + Math.cos(a) * r, lat + Math.sin(a) * r];
      if (!isPointLandByEmpire(cand[0], cand[1], empireDatum)) {
        return cand;
      }
    }
  }

  return null;
}

/** Fraction of samples along chord that lie inside land polygon (0 = all water, 1 = all land). */
function landFractionAlongChord(aLonLat, bLonLat, empireDatum, segments = 16) {
  let inside = 0;
  const n = segments + 1;
  for (let i = 0; i < n; i++) {
    const t = i / segments;
    const lon = aLonLat[0] + t * (bLonLat[0] - aLonLat[0]);
    const lat = aLonLat[1] + t * (bLonLat[1] - aLonLat[1]);
    if (isPointLandByEmpire(lon, lat, empireDatum)) inside += 1;
  }
  return inside / n;
}

/**
 * Land-only synthetic links (coastal↔coastal sea travel uses dynamic water edges, not drawn chords).
 */
function classifySyntheticConnector(oLonLat, bLonLat, empireDatum) {
  const midLand = syntheticConnectorMidpointOnLand(oLonLat, bLonLat, empireDatum);
  const fracLand = landFractionAlongChord(oLonLat, bLonLat, empireDatum, 18);

  if (midLand && fracLand >= 0.4) {
    return { ok: true };
  }
  if (fracLand >= 0.58) {
    return { ok: true };
  }
  return { ok: false };
}

function render() {
  if (!citiesGeo || !roadsTopo || !empireGeo) return;

  const rect = mapWrapEl.getBoundingClientRect();
  const width = Math.max(320, Math.floor(rect.width));
  const height = Math.max(320, Math.floor(rect.height));

  // Clear everything and rebuild once (render is called on resize/cities loaded).
  svg.attr('viewBox', `0 0 ${width} ${height}`).attr('preserveAspectRatio', 'xMidYMid meet');
  svg.attr('width', width).attr('height', height);
  svg.selectAll('*').remove();

  svg
    .append('defs')
    .append('pattern')
    .attr('id', 'grid')
    .attr('width', 40)
    .attr('height', 40)
    .attr('patternUnits', 'userSpaceOnUse')
    .append('path')
    .attr('d', 'M 40 0 L 0 0 0 40')
    .attr('fill', 'none')
    .attr('stroke', 'rgba(255,255,255,.06)')
    .attr('stroke-width', 1);

  svg
    .append('rect')
    .attr('x', 0)
    .attr('y', 0)
    .attr('width', width)
    .attr('height', height)
    .attr('fill', 'url(#grid)');

  const projection = d3
    .geoMercator()
    .fitSize([width, height], citiesGeo);
  projection.clipExtent([
    [0, 0],
    [width, height],
  ]);

  const zoomLayer = svg.append('g').attr('class', 'zoom-layer');
  const outsideCityLandLayer = zoomLayer.append('g').attr('class', 'outside-city-land-layer');
  const empireLayer = zoomLayer.append('g').attr('class', 'empire-layer');
  const roadsLayer = zoomLayer
    .append('g')
    .attr('class', 'roads-layer')
    .style('display', 'none');
  const routeLayer = zoomLayer.append('g').attr('class', 'route-layer');
  routeLayer.style('display', 'none');
  const pointsLayer = zoomLayer.append('g').attr('class', 'points-layer');
  routeLayerEl = routeLayer;

  const roadsFeatureCollection = roadsToFeatureCollection(roadsTopo);

  // Pure-sea sites in Orbis: on a `sea` edge but never on a `road` edge — drop land `road`
  // segments touching them so island access is by water only (no fake land bridges).
  const orbitRoadNodeIds = new Set();
  const orbitSeaNodeIds = new Set();
  if (roadsFeatureCollection?.features?.length) {
    for (const seg of roadsFeatureCollection.features) {
      const props = seg?.properties || {};
      const sid = props.sid;
      const tid = props.tid;
      if (sid === undefined || sid === null || tid === undefined || tid === null) continue;
      const a = String(sid);
      const b = String(tid);
      if (props.t === 'road') {
        orbitRoadNodeIds.add(a);
        orbitRoadNodeIds.add(b);
      }
      if (props.t === 'sea') {
        orbitSeaNodeIds.add(a);
        orbitSeaNodeIds.add(b);
      }
    }
  }
  const islandPureSeaIds = new Set();
  for (const id of orbitSeaNodeIds) {
    if (!orbitRoadNodeIds.has(id)) islandPureSeaIds.add(id);
  }
  function isOrbisIslandLandBridgeRoad(f) {
    if (f?.properties?.t !== 'road') return false;
    const sid = String(f.properties.sid);
    const tid = String(f.properties.tid);
    return islandPureSeaIds.has(sid) || islandPureSeaIds.has(tid);
  }

  // Build sets for PORT / RIVER city labels based on road segment endpoints.
  const seaCityIds = new Set();
  const riverCityIds = new Set();
  if (roadsFeatureCollection?.features?.length) {
    for (const seg of roadsFeatureCollection.features) {
      const props = seg?.properties || {};
      const t = props.t;
      const sid = props.sid;
      const tid = props.tid;
      if (sid === undefined || sid === null || tid === undefined || tid === null) continue;

      const sidStr = String(sid);
      const tidStr = String(tid);

      if (t === 'sea') {
        seaCityIds.add(sidStr);
        seaCityIds.add(tidStr);
      }
    }
  }

  const LABELS_ZOOM_K = 4.5;
  const labelsLayer = zoomLayer
    .append('g')
    .attr('class', 'labels-layer')
    .style('display', 'none');

  // Road smoothing:
  // Roads come in as LineString / MultiLineString. Instead of drawing them with `geoPath`
  // (which keeps hard segments), we project each vertex and build an SVG path using
  // a curve interpolation. This keeps the same connectivity, but removes the "blocky" look.
  const smoothLine = d3
    .line()
    .curve(d3.curveBasis)
    .x((d) => d[0])
    .y((d) => d[1]);

  // Cache smoothed SVG path strings per feature to avoid recomputing.
  const smoothPathCache = new WeakMap();

  function featureToSmoothPath(feature) {
    if (!feature) return null;
    if (smoothPathCache.has(feature)) return smoothPathCache.get(feature);

    const geom = feature?.geometry;
    if (!geom) return null;

    if (geom.type === 'LineString') {
      const pts = (geom.coordinates || [])
        .map((c) => projection(c))
        .filter(Boolean);
      if (pts.length < 2) {
        smoothPathCache.set(feature, null);
        return null;
      }
      const d = smoothLine(pts);
      smoothPathCache.set(feature, d);
      return d;
    }

    if (geom.type === 'MultiLineString') {
      const parts = (geom.coordinates || [])
        .map((line) => {
          const pts = (line || [])
            .map((c) => projection(c))
            .filter(Boolean);
          if (pts.length < 2) return null;
          return smoothLine(pts);
        })
        .filter(Boolean);
      const d = parts.length ? parts.join(' ') : null;
      smoothPathCache.set(feature, d);
      return d;
    }

    smoothPathCache.set(feature, null);
    return null;
  }

  // Travel graph: land `road` + dynamic sea edges between water-connected cities (no Orbis water polylines).
  const roadEdges = [];
  const roadAdj = new Map(); // cityId -> [{to, w, edgeIndex}]

  const roadFeatures = roadsFeatureCollection?.features?.filter((f) => {
    const t = f?.properties?.t;
    if (t !== 'road') return false;
    if (isOrbisIslandLandBridgeRoad(f)) return false;
    if (orbisRouteIsOnlyOutsideEmpire(f, empireContainsGeo || empireGeo)) return false;
    return true;
  });

  if (roadFeatures?.length) {
    for (const f of roadFeatures) {
      const props = f?.properties || {};
      const sid = props.sid;
      const tid = props.tid;
      if (sid === undefined || sid === null || tid === undefined || tid === null) continue;

      const sidStr = String(sid);
      const tidStr = String(tid);

      const wRaw = props.s ?? props.e;
      const w = Number(wRaw);
      const weight = Number.isFinite(w) ? w : 1;

      const d = featureToSmoothPath(f);
      if (!d) continue;

      const edgeIndex = roadEdges.length;
      roadEdges.push({ sid: sidStr, tid: tidStr, w: weight, t: props.t, d });

      if (!roadAdj.has(sidStr)) roadAdj.set(sidStr, []);
      if (!roadAdj.has(tidStr)) roadAdj.set(tidStr, []);
      roadAdj.get(sidStr).push({ to: tidStr, w: weight, edgeIndex });
      roadAdj.get(tidStr).push({ to: sidStr, w: weight, edgeIndex });
    }
  }

  function dijkstraRoadPath(startId, endId) {
    const startStr = String(startId);
    const endStr = String(endId);
    if (startStr === endStr) return [];
    if (!roadAdj.has(startStr) || !roadAdj.has(endStr)) return null;

    const dist = new Map();
    const prev = new Map(); // node -> { from, edgeIndex }
    dist.set(startStr, 0);

    // Tiny binary heap for performance.
    const heap = [];
    const heapPush = (node, d) => {
      heap.push({ node, d });
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p].d <= heap[i].d) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        while (true) {
          const l = i * 2 + 1;
          const r = l + 1;
          let smallest = i;
          if (l < heap.length && heap[l].d < heap[smallest].d) smallest = l;
          if (r < heap.length && heap[r].d < heap[smallest].d) smallest = r;
          if (smallest === i) break;
          [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
          i = smallest;
        }
      }
      return top;
    };

    heapPush(startStr, 0);

    while (heap.length) {
      const cur = heapPop();
      const curNode = cur.node;
      const curDist = cur.d;
      if (curDist !== dist.get(curNode)) continue;
      if (curNode === endStr) break;

      const nbrs = roadAdj.get(curNode) || [];
      for (const e of nbrs) {
        const nd = curDist + e.w;
        const prevDist = dist.get(e.to);
        if (prevDist === undefined || nd < prevDist) {
          dist.set(e.to, nd);
          prev.set(e.to, { from: curNode, edgeIndex: e.edgeIndex });
          heapPush(e.to, nd);
        }
      }
    }

    if (!dist.has(endStr)) return null;

    // Reconstruct node sequence start -> ... -> end.
    const nodeSeq = [endStr];
    let curNode = endStr;
    while (curNode !== startStr) {
      const p = prev.get(curNode);
      if (!p) break;
      nodeSeq.push(p.from);
      curNode = p.from;
    }
    nodeSeq.reverse();

    // Convert node sequence into directed edge steps.
    // We will later decide the direction along the SVG path by comparing
    // which end is closer to the "from" city pixel position (safer than
    // assuming the underlying geometry direction matches sid/tid).
    const steps = [];
    for (let i = 0; i < nodeSeq.length - 1; i++) {
      const from = nodeSeq[i];
      const to = nodeSeq[i + 1];
      const p = prev.get(to);
      if (!p) continue;
      const edgeIndex = p.edgeIndex;
      const edge = roadEdges[edgeIndex];
      if (!edge) continue;
      steps.push({ edgeIndex, from, to });
    }
    return steps;
  }

  // Empire: filled land (inside border) + stroke (border). Outside border = water.
  const empirePath = d3.geoPath(projection);
  empireLayer
    .append('path')
    .datum(empireGeo)
    .attr('class', 'empire-land')
    .attr('d', empirePath);
  empireLayer
    .append('path')
    .datum(empireGeo)
    .attr('class', 'empire-path')
    .attr('d', empirePath);

  if (roadsFeatureCollection?.features?.length) {
    const byType = d3.group(
      roadsFeatureCollection.features,
      (f) => f?.properties?.t || 'road'
    );

    for (const [t, feats] of byType.entries()) {
      if (t === 'upstream' || t === 'downstream' || t === 'river') continue;
      // Water routes exist in the travel graph only (fastest paths); map shows land roads + empire.
      if (ORBIS_WATER_ROUTE_TYPES.has(t)) continue;

      const featsDraw = feats.filter((f) => {
        if (t === 'road' && isOrbisIslandLandBridgeRoad(f)) return false;
        if (t === 'road' && orbisRouteIsOnlyOutsideEmpire(f, empireContainsGeo || empireGeo)) return false;
        return true;
      });

      const d = featsDraw
        .map((f) => featureToSmoothPath(f))
        .filter(Boolean)
        .join(' ');
      if (!d) continue;
      roadsLayer
        .append('path')
        .attr('class', 'road-path road-path--land-route')
        .attr('d', d);
    }
  }

  const baseFont = 12;
  const MIN_FONT = 9;
  let tooltipRafPending = false;
  let tooltipLastTransform = null;
  let currentTransform = d3.zoomIdentity;

  const ROUTE_ZOOM_K = 3.0;
  const zoom = d3
    .zoom()
    .scaleExtent([1, 22])
    .on('zoom', (event) => {
      zoomLayer.attr('transform', event.transform);
      const showRoads = event.transform.k >= ROUTE_ZOOM_K;
      roadsLayer.style('display', showRoads ? 'block' : 'none');
      labelsLayer.style('display', event.transform.k >= LABELS_ZOOM_K ? 'block' : 'none');

      currentTransform = event.transform;

      if (!selectedCity || cityDetailOpen) return;

      tooltipLastTransform = event.transform;
      if (tooltipRafPending) return;
      tooltipRafPending = true;

      requestAnimationFrame(() => {
        tooltipRafPending = false;
        if (!selectedCity) return;
        const t = tooltipLastTransform;
        if (!t) return;

        const [sx, sy] = t.apply(selectedCity.xy);
        const wrapRect = mapWrapEl.getBoundingClientRect();
        tooltipEl.style('left', `${wrapRect.left + sx}px`);
        tooltipEl.style('top', `${wrapRect.top + sy}px`);

        const scaled = Math.max(MIN_FONT, baseFont / t.k);
        tooltipEl.style('font-size', `${scaled}px`);
      });
    });

  svg.call(zoom);

  // Orbis water segments: only used to mark which site ids touch the sea network (not as geometry).
  const orbisWaterEndpointIds = new Set();
  if (roadsFeatureCollection?.features?.length) {
    for (const seg of roadsFeatureCollection.features) {
      if (!ORBIS_WATER_ROUTE_TYPES.has(seg?.properties?.t)) continue;
      const sid = seg.properties?.sid;
      const tid = seg.properties?.tid;
      if (sid === undefined || sid === null || tid === undefined || tid === null) continue;
      orbisWaterEndpointIds.add(String(sid));
      orbisWaterEndpointIds.add(String(tid));
    }
  }

  const pointsRaw = citiesGeo.features
    .map((f) => {
      const lonLatRaw = lonLatFromFeature(f);
      const lonLat = snapLonLatToNearestLand(
        lonLatRaw,
        landContainsGeo,
        empireContainsGeo || empireGeo
      );
      const lonLatInEmpire = snapLonLatInsideEmpire(
        lonLat,
        landContainsGeo,
        empireContainsGeo || empireGeo
      );
      if (!lonLatInEmpire) return null;
      const xy = projection(lonLatInEmpire);
      if (!xy) return null;
      const props = f.properties || {};
      const populationRaw = props.population;
      const population =
        populationRaw === null || populationRaw === undefined || populationRaw === ''
          ? null
          : Number(populationRaw);
      const rankRaw = props.rank;
      const rank =
        rankRaw === null || rankRaw === undefined || rankRaw === ''
          ? null
          : Number(rankRaw);
      const goods = parseGoods(props);
      const category = classifyGoodsCategory(goods);
      return {
        id: props.id ?? props.sid ?? f.id,
        label: props.label ?? props.name ?? 'Unknown city',
        xy,
        lonLat: lonLatInEmpire,
        population,
        rank: Number.isFinite(rank) ? rank : null,
        goods,
        category,
        roadConnected: null,
      };
    })
    .filter(Boolean);

  // Show only cities inside Roman Empire borders.
  const points = pointsRaw.filter((d) =>
    isPointLandByEmpire(d.lonLat[0], d.lonLat[1], empireContainsGeo || empireGeo)
  );

  // Keep local land around cities outside empire borders (e.g. Crimea),
  // while the rest of out-of-empire land remains hidden.
  for (const p of points) {
    const isInsideEmpire = isPointLandByEmpire(
      p.lonLat[0],
      p.lonLat[1],
      empireContainsGeo || empireGeo
    );
    if (isInsideEmpire) continue;
    outsideCityLandLayer
      .append('circle')
      .attr('class', 'outside-city-land')
      .attr('cx', p.xy[0])
      .attr('cy', p.xy[1])
      .attr('r', 1.5);
  }

  function isWaterConnectedCity(p) {
    return (
      isCityCoastalOrNearWater(p.lonLat, empireContainsGeo || empireGeo) ||
      orbisWaterEndpointIds.has(String(p.id))
    );
  }

  // Dynamic sea travel: water-connected cities (no Orbis sea polylines). Graph only — not drawn on map.
  const waterNodes = points.filter(isWaterConnectedCity);
  waterAccessCityIds = new Set(waterNodes.map((x) => String(x.id)));

  function pushDynamicSeaEdge(a, b) {
    const km = haversineKm(a.lonLat, b.lonLat);
    const w = km / WATER_SPEEDUP_VS_LAND;
    const sidStr = String(a.id);
    const tidStr = String(b.id);
    const dPath = `M ${a.xy[0]} ${a.xy[1]} L ${b.xy[0]} ${b.xy[1]}`;
    const edgeIndex = roadEdges.length;
    roadEdges.push({
      sid: sidStr,
      tid: tidStr,
      w,
      t: 'dynamic_sea',
      d: dPath,
      dynamicWater: true,
    });
    if (!roadAdj.has(sidStr)) roadAdj.set(sidStr, []);
    if (!roadAdj.has(tidStr)) roadAdj.set(tidStr, []);
    roadAdj.get(sidStr).push({ to: tidStr, w, edgeIndex });
    roadAdj.get(tidStr).push({ to: sidStr, w, edgeIndex });
  }

  const nW = waterNodes.length;
  // Water graph:
  // - small sets: full connectivity
  // - large sets: nearest-neighbor mesh (no single global hub city)
  const FULL_WATER_CLIQUE_LIMIT = 140;
  const WATER_NEIGHBOR_K = 8;
  if (nW >= 2) {
    if (nW <= FULL_WATER_CLIQUE_LIMIT) {
      for (let i = 0; i < nW; i++) {
        for (let j = i + 1; j < nW; j++) {
          pushDynamicSeaEdge(waterNodes[i], waterNodes[j]);
        }
      }
    } else {
      const seenPairs = new Set();
      for (let i = 0; i < nW; i++) {
        const a = waterNodes[i];
        const nearest = [];
        for (let j = 0; j < nW; j++) {
          if (i === j) continue;
          const b = waterNodes[j];
          const km = haversineKm(a.lonLat, b.lonLat);
          const px = Math.hypot(a.xy[0] - b.xy[0], a.xy[1] - b.xy[1]);
          nearest.push({ b, km, px });
        }
        nearest.sort((x, y) => x.km - y.km);
        let created = 0;
        for (const { b, px } of nearest) {
          if (px > WATER_LINK_MAX_PX) continue;
          const u = String(a.id);
          const v = String(b.id);
          const key = u < v ? `${u}\0${v}` : `${v}\0${u}`;
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          pushDynamicSeaEdge(a, b);
          created += 1;
          if (created >= WATER_NEIGHBOR_K) break;
        }

        // Safety fallback: if no local link exists (isolated coastal city), connect to nearest.
        if (created === 0 && nearest.length) {
          const b = nearest[0].b;
          const u = String(a.id);
          const v = String(b.id);
          const key = u < v ? `${u}\0${v}` : `${v}\0${u}`;
          if (!seenPairs.has(key)) {
            seenPairs.add(key);
            pushDynamicSeaEdge(a, b);
          }
        }
      }
    }
  }

  // For island cities inside empire that are not connected by land roads,
  // add one nearest water connector to mainland-like network.
  const connectedForSynthetic = points.filter((d) => roadAdj.has(String(d.id)));
  const orphanForSynthetic = points.filter((d) => !roadAdj.has(String(d.id)));

  if (connectedForSynthetic.length && orphanForSynthetic.length) {
    for (const o of orphanForSynthetic) {
      // Only island-like/water-access orphan cities get water connectors.
      if (!isWaterConnectedCity(o)) continue;

      // Prefer coastal/main-network cities, and keep only routes that are mostly water.
      const coastalCandidates = connectedForSynthetic.filter((c) => isWaterConnectedCity(c));
      const candidatePool = coastalCandidates.length ? coastalCandidates : connectedForSynthetic;
      const viable = candidatePool
        .map((c) => {
          const km = haversineKm(o.lonLat, c.lonLat);
          const landFrac = landFractionAlongChord(
            o.lonLat,
            c.lonLat,
            empireContainsGeo || empireGeo,
            18
          );
          return { c, km, landFrac };
        })
        // Keep connectors that are predominantly over water.
        .filter((x) => x.landFrac <= 0.45)
        .sort((a, b) => a.km - b.km);

      const bestEntry = viable[0];
      if (!bestEntry) continue;
      const best = bestEntry.c;
      const bestKm = bestEntry.km;

      const dPath = `M ${o.xy[0]} ${o.xy[1]} L ${best.xy[0]} ${best.xy[1]}`;
      const edgeIndex = roadEdges.length;
      const sidStr = String(o.id);
      const tidStr = String(best.id);

      // Single nearest water connector: island -> mainland network.
      const waterWeight = Math.max(1, bestKm / WATER_SPEEDUP_VS_LAND);
      roadEdges.push({
        sid: sidStr,
        tid: tidStr,
        w: waterWeight,
        t: 'island_water',
        d: dPath,
        synthetic: true,
      });
      if (!roadAdj.has(sidStr)) roadAdj.set(sidStr, []);
      if (!roadAdj.has(tidStr)) roadAdj.set(tidStr, []);
      roadAdj.get(sidStr).push({ to: tidStr, w: waterWeight, edgeIndex });
      roadAdj.get(tidStr).push({ to: sidStr, w: waterWeight, edgeIndex });

      roadsLayer
        .append('path')
        .attr('class', 'road-path road-path--island-water-link')
        .attr('d', dPath);
    }
  }

  for (const d of points) {
    d.roadConnected = roadAdj.has(String(d.id));
  }

  // Lookup once per render so we can keep the clicked city tooltip anchored.
  cityById = new Map(points.map((d) => [String(d.id), d]));

  const popVals = points
    .map((d) => d.population)
    .filter((v) => v !== null && Number.isFinite(Number(v)));
  let popMin = popVals.length ? Math.min(...popVals) : 0;
  let popMax = popVals.length ? Math.max(...popVals) : 1;
  if (popMax <= popMin) popMax = popMin + 1;
  const rScale = d3
    .scaleSqrt()
    .domain([popMin, popMax])
    // Keep smallest cities readable (was 0.22 — too small on screen).
    .range([0.48, 0.88])
    .clamp(true);

  const rankVals = points
    .map((d) => d.rank)
    .filter((v) => v !== null && Number.isFinite(Number(v)));
  let rankMin = rankVals.length ? Math.min(...rankVals) : 0;
  let rankMax = rankVals.length ? Math.max(...rankVals) : 1;
  if (rankMax <= rankMin) rankMax = rankMin + 1;
  const rScaleRank = d3
    .scaleSqrt()
    .domain([rankMin, rankMax])
    .range([0.5, 0.72])
    .clamp(true);

  const getRadius = (d) => {
    if (d.population !== null && Number.isFinite(Number(d.population))) {
      return rScale(d.population);
    }
    if (d.rank !== null && Number.isFinite(Number(d.rank))) {
      return rScaleRank(d.rank);
    }
    return 0.56;
  };

  // City labels (rendered once, visibility toggled on zoom).
  for (const d of points) {
    const idStr = String(d.id);
    const isSea = seaCityIds.has(idStr);
    const isRiver = riverCityIds.has(idStr);
    if (!isSea && !isRiver) continue;

    const text = isSea && isRiver ? 'PORT · RIVER' : isSea ? 'PORT' : 'RIVER';
    const r = getRadius(d);
    labelsLayer
      .append('text')
      .attr('class', 'city-label')
      .attr('x', d.xy[0])
      .attr('y', d.xy[1] - r - 6)
      .attr('text-anchor', 'middle')
      .attr('dominant-baseline', 'middle')
      .text(text);
  }

  const cityMarkers = pointsLayer
    .selectAll('g.city-hit')
    .data(points, (d) => d.id)
    .join(
      (enter) => {
        const g = enter.append('g').attr('class', 'city-hit');
        g.append('circle').attr('class', 'category-dot');
        g.append('circle').attr('class', 'dot');
        return g;
      },
      (update) => update,
      (exit) => exit.remove()
    )
    .attr('transform', (d) => `translate(${d.xy[0]},${d.xy[1]})`);

  cityMarkersSelection = cityMarkers;

  cityMarkers
    .select('circle.category-dot')
    .attr('cx', (d) => getRadius(d) + 4)
    .attr('cy', 0)
    .attr('r', 2.4)
    .attr('fill', (d) => CATEGORY_DOT_FILL[d.category] || CATEGORY_DOT_FILL.mixed);

  cityMarkers
    .select('circle.dot')
    .attr('cx', 0)
    .attr('cy', 0)
    .attr('r', (d) => getRadius(d))
    .classed('dot--selected', (d) => String(d.id) === String(selectedCityId))
    .classed('dot--all-cities-highlight', (d) => {
      if (!showCoastalCitiesHighlight) return false;
      return waterAccessCityIds.has(String(d.id));
    })
    .classed('dot--player', (d) => {
      if (!player.active || player.currentCityId == null) return false;
      return String(d.id) === String(player.currentCityId);
    });

  // Water sail mode: free WASD movement constrained to water, auto-dock on coastal cities.
  if (waterSailActiveRuntime?.sailRafId) {
    cancelAnimationFrame(waterSailActiveRuntime.sailRafId);
  }
  waterSailActiveRuntime = null;

  if (waterSailMode) {
    let startLonLat = waterSailLonLat;
    if (!startLonLat && lastInteractedCityId != null) {
      const lastCity = cityById?.get(String(lastInteractedCityId));
      if (lastCity && waterAccessCityIds.has(String(lastCity.id))) {
        startLonLat = lastCity.lonLat;
      }
    }
    // Priority 1: currently selected city (works even without active character).
    if (!startLonLat && selectedCityId != null) {
      const selected = cityById?.get(String(selectedCityId));
      if (selected && waterAccessCityIds.has(String(selected.id))) {
        startLonLat = selected.lonLat;
      }
    }
    // Priority 2: active player's current city.
    if (!startLonLat && player.active && player.currentCityId != null) {
      const city = cityById?.get(String(player.currentCityId));
      if (city && waterAccessCityIds.has(String(city.id))) startLonLat = city.lonLat;
    }
    // Priority 3: travel selection start city.
    if (!startLonLat && travelStartCityId != null) {
      const startCity = cityById?.get(String(travelStartCityId));
      if (startCity && waterAccessCityIds.has(String(startCity.id))) {
        startLonLat = startCity.lonLat;
      }
    }

    if (startLonLat) {
      const offshore =
        pickOffshoreSpawnLonLat(startLonLat, empireContainsGeo || empireGeo) || startLonLat;
      const sailPoint = projection(offshore);
      if (sailPoint) {
        waterSailLonLat = offshore;
        const sailMarker = pointsLayer
          .append('circle')
          .attr('class', 'sail-marker')
          .attr('r', 3.6)
          .attr('cx', sailPoint[0])
          .attr('cy', sailPoint[1]);

        const runtime = {
          sailRafId: null,
          lastNow: null,
        };
        waterSailActiveRuntime = runtime;

        const sailStep = (now) => {
          if (!waterSailMode || waterSailActiveRuntime !== runtime) return;
          if (runtime.lastNow == null) runtime.lastNow = now;
          const dtSec = (now - runtime.lastNow) / 1000;
          runtime.lastNow = now;

          const dirX = (waterSailKeys.d ? 1 : 0) - (waterSailKeys.a ? 1 : 0);
          const dirY = (waterSailKeys.s ? 1 : 0) - (waterSailKeys.w ? 1 : 0);
          let curPoint = projection(waterSailLonLat);
          if (!curPoint) {
            runtime.sailRafId = requestAnimationFrame(sailStep);
            return;
          }

          if (dirX || dirY) {
            const mag = Math.hypot(dirX, dirY) || 1;
            const stepPx = WATER_SAIL_SPEED_PX_PER_SEC * dtSec;
            const nextPoint = [
              curPoint[0] + (dirX / mag) * stepPx,
              curPoint[1] + (dirY / mag) * stepPx,
            ];
            const nextLonLat = projection.invert(nextPoint);
            if (nextLonLat) {
              const isLand = isPointLandByEmpire(
                nextLonLat[0],
                nextLonLat[1],
                empireContainsGeo || empireGeo
              );
              if (!isLand) {
                waterSailLonLat = nextLonLat;
                curPoint = nextPoint;
                sailMarker.attr('cx', curPoint[0]).attr('cy', curPoint[1]);
              }
            }
          }

          // Auto-dock: touching any coastal/water-access city snaps the player there.
          for (const city of waterNodes) {
            const cityP = city.xy;
            const dist = Math.hypot(cityP[0] - curPoint[0], cityP[1] - curPoint[1]);
            if (dist > WATER_DOCK_RADIUS_PX) continue;

            waterSailLonLat = city.lonLat;
            sailMarker.attr('cx', cityP[0]).attr('cy', cityP[1]);

            if (player.active) {
              player.currentCityId = city.id;
              renderPlayerUi();
              syncPlayerCityHighlight();
            }

            selectedCityId = city.id;
            selectedCity = null;
            showCityDetailPanel(city);
            if (travelStatusEl) {
              travelStatusEl.textContent = `Docked at ${city.label}`;
            }
            break;
          }

          runtime.sailRafId = requestAnimationFrame(sailStep);
        };

        runtime.sailRafId = requestAnimationFrame(sailStep);
      }
    } else if (travelStatusEl) {
      travelStatusEl.textContent = 'Select a coastal city first, then enable Water sail mode';
    }
  }

  cityMarkers
    .on('mouseover', (event, d) => {
      if (travelMode) return;
      showHoverGoodsTooltip(d, event.clientX, event.clientY);
    })
    .on('mousemove', (event, d) => {
      if (travelMode) return;
      showHoverGoodsTooltip(d, event.clientX, event.clientY);
    })
    .on('mouseout', (event, d) => {
      if (travelMode) return;
      hideTooltip();
    })
    .on('click', (event, d) => {
      event.stopPropagation();
      if (Date.now() < suppressCityClickUntilTs) return;
      lastInteractedCityId = d.id;

      if (travelMode) {
        hideCityDetailPanel();
        // If we have an active character, travel is a single click:
        // your current city is the start, and the clicked city is the destination.
        if (player.active && player.currentCityId != null) {
          travelStartCityId = player.currentCityId;
          travelStartCity = cityById.get(String(travelStartCityId)) || null;
          travelEndCityId = d.id;
          travelEndCity = cityById.get(String(travelEndCityId)) || d;

          hideTooltip();

          // Visually mark the origin using existing selected style (but don't show tooltip).
          selectedCityId = travelStartCityId;
          selectedCity = null;
          cityMarkers
            .select('circle.dot')
            .classed('dot--selected', (x) => String(x.id) === String(selectedCityId));

          routeLayer.style('display', 'none');
          if (travelAnimRafId) {
            cancelAnimationFrame(travelAnimRafId);
            travelAnimRafId = null;
          }
          routeLayer.selectAll('*').remove();

          if (travelStartCity && travelStatusEl) {
            travelStatusEl.textContent = `Route: ${travelStartCity.label} -> ${travelEndCity.label} (travel)`;
          }

          const startId = travelStartCityId;
          const endId = travelEndCityId;

          // If clicking the same city, just open trade panel.
          if (String(startId) === String(endId)) {
            if (player.active) {
              player.currentCityId = startId;
              renderPlayerUi();
              syncPlayerCityHighlight();
              showCityDetailPanel(travelEndCity);
            }
            return;
          }

          const edgeSteps = dijkstraRoadPath(startId, endId);
          if (edgeSteps && edgeSteps.length) {
            const motionPaths = [];
            for (const step of edgeSteps) {
              const { edgeIndex, from, to } = step;
              const edge = roadEdges[edgeIndex];
              if (!edge?.d) continue;
              const pathSel = routeLayer
                .append('path')
                .attr('class', 'route-highlight')
                .attr('d', edge.d);
              const pathEl = pathSel.node();
              const len = pathEl?.getTotalLength?.() ?? 0;
              if (len > 0) {
                const fromCity = cityById.get(String(from));
                const fromXY = fromCity?.xy;
                let forward = true;
                if (fromXY) {
                  const p0 = pathEl.getPointAtLength(0);
                  const pEnd = pathEl.getPointAtLength(len);
                  const dist0 = Math.hypot(p0.x - fromXY[0], p0.y - fromXY[1]);
                  const distEnd = Math.hypot(
                    pEnd.x - fromXY[0],
                    pEnd.y - fromXY[1]
                  );
                  forward = dist0 <= distEnd;
                }

                motionPaths.push({
                  el: pathEl,
                  t: edge.t,
                  len,
                  forward,
                  from,
                  to,
                  edgeIndex,
                });
              }
            }

            // Animate a green traveler dot along the route.
            routeLayer.style('display', 'block');
            if (travelStatusEl) {
              travelStatusEl.textContent = `Route: ${travelStartCity?.label ?? 'Start'} -> ${travelEndCity.label} (${edgeSteps.length} segments)`;
            }

            if (motionPaths.length) {
              const totalLen = motionPaths.reduce((a, p) => a + p.len, 0);
              if (totalLen <= 0) return;

              const startPt = motionPaths[0].el.getPointAtLength(0);
              const travelerDot = routeLayer
                .append('circle')
                .attr('class', 'route-traveler-dot')
                .attr('r', 0.9)
                .attr('cx', startPt.x)
                .attr('cy', startPt.y);
              travelAnimCurrentXY = [startPt.x, startPt.y];

              let distAlong = 0;
              let lastNow = null;
              const roadEventSegStateByEdge = new Map();

              const step = (now) => {
                if (lastNow === null) lastNow = now;
                const dtSec = (now - lastNow) / 1000;
                lastNow = now;

                // Advance in-game calendar while the traveler animates.
                advanceGameTime(dtSec, travelSpeedFactor);

                const speedPxPerSec =
                  BASE_TRAVEL_SPEED_PX_PER_SEC * travelSpeedFactor;

                distAlong += dtSec * speedPxPerSec;
                if (distAlong > totalLen) distAlong = totalLen;

                let seg = null;
                let sInSeg = 0;
                let remaining = distAlong;
                for (const candidate of motionPaths) {
                  if (remaining <= candidate.len) {
                    seg = candidate;
                    sInSeg = remaining;
                    break;
                  }
                  remaining -= candidate.len;
                }
                if (!seg) return;

                const sClamped = Math.max(0, Math.min(seg.len, sInSeg));
                const travelLen = seg.forward ? sClamped : seg.len - sClamped;
                const pt = seg.el.getPointAtLength(travelLen);

                travelerDot.attr('cx', pt.x).attr('cy', pt.y);
                travelAnimCurrentXY = [pt.x, pt.y];

                // Road events can fire once per road segment, at a random point within that segment.
                if (player.active && seg.edgeIndex != null) {
                  let segState = roadEventSegStateByEdge.get(seg.edgeIndex);
                  if (!segState) {
                    segState = {
                      triggerRatio: 0.2 + Math.random() * 0.6, // 20%..80% into segment
                      done: false,
                    };
                    roadEventSegStateByEdge.set(seg.edgeIndex, segState);
                  }

                  if (!segState.done && !roadEventModalOpen && distAlong < totalLen) {
                    const segRatio = seg.len > 0 ? sClamped / seg.len : 1;
                    if (segRatio >= segState.triggerRatio) {
                      segState.done = true;
                      if (Math.random() < 0.15) {
                        const MAX_ATTEMPTS = 25;
                        let roadEventChosen = null;
                        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
                          const cand =
                            pickRandomRoadEventWeightedByCategory();
                          if (!cand) break;
                          const applied =
                            computeRoadEventAppliedSummary(cand);
                          if (roadEventAppliedHasAnyEffects(applied)) {
                            roadEventChosen = cand;
                            break;
                          }
                        }

                        if (roadEventChosen) {
                          roadEventModalOpen = true;
                          showRoadEventModal(roadEventChosen, () => {
                            const applied = applyRoadEventEffectsToPlayer(
                              roadEventChosen,
                              travelEndCity
                            );
                            pushRoadEventToLog(roadEventChosen, applied);
                            renderPlayerUi();
                            roadEventModalOpen = false;
                            lastNow = null;
                            travelAnimRafId = requestAnimationFrame(step);
                          });
                          return;
                        }
                      }
                    }
                  }
                }

                if (distAlong >= totalLen) {
                  travelAnimRafId = null;
                  travelAnimCurrentXY = null;
                  if (player.active && travelEndCityId != null) {
                    player.currentCityId = travelEndCityId;
                    renderPlayerUi();
                    syncPlayerCityHighlight();

                    selectedCityId = travelEndCityId;
                    selectedCity = null;
                    cityMarkers
                      .select('circle.dot')
                      .classed('dot--selected', (x) => String(x.id) === String(selectedCityId));

                    showCityDetailPanel(travelEndCity);
                  }
                  return;
                }
                travelAnimRafId = requestAnimationFrame(step);
              };

              travelAnimRafId = requestAnimationFrame(step);
            }
          } else {
            routeLayer.style('display', 'none');
            if (travelStatusEl) travelStatusEl.textContent = 'No road route found';
          }

          return;
        }

        // Default behavior (no character): two-step selection.
        // Two-step selection: first city = start, second city = destination.
        if (player.active && player.currentCityId == null) {
          player.currentCityId = d.id;
          renderPlayerUi();
          syncPlayerCityHighlight();
          selectedCityId = d.id;
          selectedCity = null;
          hideTooltip();

          // Open this city so trade buttons appear for the player.
          const city = cityById.get(String(d.id)) || d;
          showCityDetailPanel(city);
          return;
        }
        if (!travelStartCityId) {
          travelStartCityId = d.id;
          travelStartCity = cityById.get(String(d.id)) || d;
          travelEndCityId = null;
          travelEndCity = null;
          routeLayer.style('display', 'none');
          if (travelAnimRafId) {
            cancelAnimationFrame(travelAnimRafId);
            travelAnimRafId = null;
          }
          routeLayer.selectAll('*').remove();
          if (travelStatusEl) {
            travelStatusEl.textContent = `Start: ${travelStartCity.label}`;
          }
          selectedCityId = travelStartCityId;
          selectedCity = null;
          cityMarkers
            .select('circle.dot')
            .classed('dot--selected', (x) => String(x.id) === String(selectedCityId));
        } else if (!travelEndCityId) {
          travelEndCityId = d.id;
          travelEndCity = cityById.get(String(d.id)) || d;
          hideTooltip();

          const startId = travelStartCityId;
          const endId = travelEndCityId;
          const edgeSteps = dijkstraRoadPath(startId, endId);

          if (travelAnimRafId) {
            cancelAnimationFrame(travelAnimRafId);
            travelAnimRafId = null;
          }
          routeLayer.selectAll('*').remove();
          if (edgeSteps && edgeSteps.length) {
            const motionPaths = [];
            for (const step of edgeSteps) {
              const { edgeIndex, from, to } = step;
              const edge = roadEdges[edgeIndex];
              if (!edge?.d) continue;
              const pathSel = routeLayer
                .append('path')
                .attr('class', 'route-highlight')
                .attr('d', edge.d);
              const pathEl = pathSel.node();
              const len = pathEl?.getTotalLength?.() ?? 0;
              if (len > 0) {
                const fromCity = cityById.get(String(from));
                const fromXY = fromCity?.xy;
                let forward = true;
                if (fromXY) {
                  const p0 = pathEl.getPointAtLength(0);
                  const pEnd = pathEl.getPointAtLength(len);
                  const dist0 = Math.hypot(p0.x - fromXY[0], p0.y - fromXY[1]);
                  const distEnd = Math.hypot(
                    pEnd.x - fromXY[0],
                    pEnd.y - fromXY[1]
                  );
                  forward = dist0 <= distEnd;
                }

                motionPaths.push({
                  el: pathEl,
                  t: edge.t,
                  len,
                  forward,
                  from,
                  to,
                  edgeIndex,
                });
              }
            }

            routeLayer.style('display', 'block');
            if (travelStatusEl) {
              travelStatusEl.textContent = `Route: ${travelStartCity.label} -> ${travelEndCity.label} (${edgeSteps.length} segments)`;
            }

            if (motionPaths.length) {
              const totalLen = motionPaths.reduce((a, p) => a + p.len, 0);
              if (totalLen <= 0) return;

              const startPt = motionPaths[0].el.getPointAtLength(0);
              const travelerDot = routeLayer
                .append('circle')
                .attr('class', 'route-traveler-dot')
                .attr('r', 0.9)
                .attr('cx', startPt.x)
                .attr('cy', startPt.y);
              travelAnimCurrentXY = [startPt.x, startPt.y];

              let distAlong = 0;
              let lastNow = null;
              const roadEventSegStateByEdge = new Map();

              const step = (now) => {
                if (lastNow === null) lastNow = now;
                const dtSec = (now - lastNow) / 1000;
                lastNow = now;

                // Advance in-game calendar while the traveler animates.
                advanceGameTime(dtSec, travelSpeedFactor);

                const speedPxPerSec =
                  BASE_TRAVEL_SPEED_PX_PER_SEC * travelSpeedFactor;

                distAlong += dtSec * speedPxPerSec;
                if (distAlong > totalLen) distAlong = totalLen;

                let seg = null;
                let sInSeg = 0;
                let remaining = distAlong;
                for (const candidate of motionPaths) {
                  if (remaining <= candidate.len) {
                    seg = candidate;
                    sInSeg = remaining;
                    break;
                  }
                  remaining -= candidate.len;
                }
                if (!seg) return;

                const sClamped = Math.max(0, Math.min(seg.len, sInSeg));
                const travelLen = seg.forward ? sClamped : seg.len - sClamped;
                const pt = seg.el.getPointAtLength(travelLen);

                travelerDot.attr('cx', pt.x).attr('cy', pt.y);
                travelAnimCurrentXY = [pt.x, pt.y];

                // Road events can fire once per road segment, at a random point within that segment.
                if (player.active && seg.edgeIndex != null) {
                  let segState = roadEventSegStateByEdge.get(seg.edgeIndex);
                  if (!segState) {
                    segState = {
                      triggerRatio: 0.2 + Math.random() * 0.6, // 20%..80% into segment
                      done: false,
                    };
                    roadEventSegStateByEdge.set(seg.edgeIndex, segState);
                  }

                  if (!segState.done && !roadEventModalOpen && distAlong < totalLen) {
                    const segRatio = seg.len > 0 ? sClamped / seg.len : 1;
                    if (segRatio >= segState.triggerRatio) {
                      segState.done = true;
                      if (Math.random() < 0.15) {
                        const MAX_ATTEMPTS = 25;
                        let roadEventChosen = null;
                        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
                          const cand =
                            pickRandomRoadEventWeightedByCategory();
                          if (!cand) break;
                          const applied =
                            computeRoadEventAppliedSummary(cand);
                          if (roadEventAppliedHasAnyEffects(applied)) {
                            roadEventChosen = cand;
                            break;
                          }
                        }

                        if (roadEventChosen) {
                          roadEventModalOpen = true;
                          showRoadEventModal(roadEventChosen, () => {
                            const applied = applyRoadEventEffectsToPlayer(
                              roadEventChosen,
                              travelEndCity
                            );
                            pushRoadEventToLog(roadEventChosen, applied);
                            renderPlayerUi();
                            roadEventModalOpen = false;
                            lastNow = null;
                            travelAnimRafId = requestAnimationFrame(step);
                          });
                          return;
                        }
                      }
                    }
                  }
                }

                if (distAlong >= totalLen) {
                  travelAnimRafId = null;
                  travelAnimCurrentXY = null;
                  return;
                }
                travelAnimRafId = requestAnimationFrame(step);
              };

              travelAnimRafId = requestAnimationFrame(step);
            }
          } else {
            routeLayer.style('display', 'none');
            if (travelStatusEl) travelStatusEl.textContent = 'No road route found';
          }

          selectedCity = null;
        } else {
          // Restart selection if user clicks a third city.
          travelStartCityId = d.id;
          travelStartCity = cityById.get(String(d.id)) || d;
          travelEndCityId = null;
          travelEndCity = null;
          routeLayer.style('display', 'none');
          if (travelAnimRafId) {
            cancelAnimationFrame(travelAnimRafId);
            travelAnimRafId = null;
          }
          routeLayer.selectAll('*').remove();
          if (travelStatusEl) {
            travelStatusEl.textContent = `Start: ${travelStartCity.label}`;
          }
          selectedCityId = travelStartCityId;
          selectedCity = null;
          cityMarkers
            .select('circle.dot')
            .classed('dot--selected', (x) => String(x.id) === String(selectedCityId));
        }
        return;
      }

      // If the player has no starting city yet, the next city click sets it.
      if (player.active && player.currentCityId == null) {
        player.currentCityId = d.id;
        renderPlayerUi();
        syncPlayerCityHighlight();
        renderTradeStatus('Character starting location set. Use Travel mode and click destination city.');
      }

      selectedCityId = d.id;
      selectedCity = null;
      hideTooltip();
      {
        const city = cityById.get(String(d.id)) || d;
        showCityDetailPanel(city);
      }
      cityMarkers
        .select('circle.dot')
        .classed('dot--selected', (x) => String(x.id) === String(selectedCityId));
    });

  svg.on('click', () => {
    if (travelMode) {
      selectedCityId = null;
      selectedCity = null;
      hideTooltip();
      hideCityDetailPanel();
      pointsLayer.selectAll('g.city-hit circle.dot').classed('dot--selected', false);
      clearTravelSelection();
      return;
    }

    selectedCityId = null;
    selectedCity = null;
    hideTooltip();
    hideCityDetailPanel();
    pointsLayer.selectAll('g.city-hit circle.dot').classed('dot--selected', false);
  });
}

async function start() {
  try {
    statusEl.text('Loading Orbis cities + roads + events…');
    const [citiesRes, roadsRes, empireRes] = await Promise.all([
      fetch(CITIES_API_URL, { mode: 'same-origin' }),
      fetch(ROADS_API_URL, { mode: 'same-origin' }),
      fetch(EMPIRE_API_URL, { mode: 'same-origin' }),
    ]);
    if (!citiesRes.ok) throw new Error(`Cities HTTP ${citiesRes.status}`);
    if (!roadsRes.ok) throw new Error(`Roads HTTP ${roadsRes.status}`);
    if (!empireRes.ok) throw new Error(`Empire HTTP ${empireRes.status}`);

    citiesGeo = await citiesRes.json();
    roadsTopo = await roadsRes.json();
    empireGeo = await empireRes.json();
    empireContainsGeo = normalizeEmpireForContains(empireGeo);
    landContainsGeo = null;

    // Load road events after the first render-critical data is ready.
    // This preserves mechanics, but avoids blocking initial map draw.
    roadEvents = [];
    roadEventsByCategory = new Map();

    rebuildCheapestIndexFromGeo(citiesGeo);

    const routesCount =
      roadsTopo?.objects?.base_routes?.geometries?.length ?? 0;
    statusEl.text(`Loaded ${citiesGeo.features.length} cities and ${routesCount} route segments.`);

    const logWrap = document.getElementById('road-event-log');
    if (logWrap) {
      logWrap.innerHTML = `
        <div class="road-event-log-title">Recent road events</div>
        <div class="road-event-log-items"></div>
      `;
    }

    render();

    fetch(ROAD_EVENTS_JSON_URL, { mode: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error(`Road events HTTP ${res.status}`);
        return res.json();
      })
      .then((events) => {
        roadEvents = Array.isArray(events) ? events : [];
        roadEventsByCategory = new Map();
        for (const ev of roadEvents) {
          const cat = ev?.category;
          if (!cat) continue;
          if (!roadEventsByCategory.has(cat)) roadEventsByCategory.set(cat, []);
          roadEventsByCategory.get(cat).push(ev);
        }
      })
      .catch((err) => {
        console.warn('Failed to load road_events.json', err);
        roadEvents = [];
        roadEventsByCategory = new Map();
      });
  } catch (err) {
    console.error(err);
    statusEl.text('Failed to load Orbis datasets. Check server.py and refresh.');
    hideTooltip();
  }
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  // Debounce because `render()` rebuilds large structures.
  resizeTimer = setTimeout(() => render(), 120);
});

const goodSearchInput = document.getElementById('good-search');
const goodSearchResult = document.getElementById('good-search-result');
if (goodSearchInput && goodSearchResult) {
  goodSearchInput.addEventListener('input', () => {
    const q = goodSearchInput.value.trim().toLowerCase();
    if (!q) {
      goodSearchResult.textContent = '';
      if (cityMarkersSelection) {
        cityMarkersSelection.select('circle.dot').classed('dot--search', false);
      }
      return;
    }
    let hit = cheapestByGoodMap.get(q);
    if (!hit) {
      for (const [k, v] of cheapestByGoodMap) {
        if (k.includes(q)) {
          hit = v;
          break;
        }
      }
    }
    goodSearchResult.textContent = hit
      ? `Cheapest ${hit.goodName}: ${hit.label} — ${hit.price} denarii`
      : 'No match for that good.';

    // Highlight the cheapest city on the map.
    if (!hit && cityMarkersSelection) {
      cityMarkersSelection.select('circle.dot').classed('dot--search', false);
      return;
    }
    if (hit && cityById && cityMarkersSelection) {
      const city = cityById.get(String(hit.cityId));
      if (city) {
        cityMarkersSelection.select('circle.dot').classed('dot--search', false);
        cityMarkersSelection
          .select('circle.dot')
          .classed('dot--search', (d) => String(d.id) === String(city.id));

        // If user is not mid-travel, also set selection ring + open panel.
        if (!travelMode) {
          selectedCityId = city.id;
          selectedCity = null;
          hideTooltip();
          cityMarkersSelection
            .select('circle.dot')
            .classed('dot--selected', (d) => String(d.id) === String(selectedCityId));
          showCityDetailPanel(city);
        }
      }
    }
  });
}

const goodSearchInputExpensive = document.getElementById('good-search-expensive');
const goodSearchExpensiveResult = document.getElementById('good-search-expensive-result');
if (goodSearchInputExpensive && goodSearchExpensiveResult) {
  goodSearchInputExpensive.addEventListener('input', () => {
    const q = goodSearchInputExpensive.value.trim().toLowerCase();
    if (!q) {
      goodSearchExpensiveResult.textContent = '';
      if (cityMarkersSelection) {
        cityMarkersSelection.select('circle.dot').classed('dot--search', false);
      }
      return;
    }

    let hit = mostExpensiveByGoodMap.get(q);
    if (!hit) {
      for (const [k, v] of mostExpensiveByGoodMap) {
        if (k.includes(q)) {
          hit = v;
          break;
        }
      }
    }

    goodSearchExpensiveResult.textContent = hit
      ? `Most expensive ${hit.goodName}: ${hit.label} — ${hit.price} denarii`
      : 'No match for that good.';

    if (!hit && cityMarkersSelection) {
      cityMarkersSelection.select('circle.dot').classed('dot--search', false);
      return;
    }
    if (hit && cityById && cityMarkersSelection) {
      const city = cityById.get(String(hit.cityId));
      if (city) {
        cityMarkersSelection.select('circle.dot').classed('dot--search', false);
        cityMarkersSelection
          .select('circle.dot')
          .classed('dot--search', (d) => String(d.id) === String(city.id));

        if (!travelMode) {
          selectedCityId = city.id;
          selectedCity = null;
          hideTooltip();
          cityMarkersSelection
            .select('circle.dot')
            .classed('dot--selected', (d) => String(d.id) === String(selectedCityId));
          showCityDetailPanel(city);
        }
      }
    }
  });
}

renderPlayerUi();
updateGameTimeUi();

if (createCharacterBtn) {
  createCharacterBtn.addEventListener('click', (ev) => {
    // Prevent the click from being interpreted as a click on the map/cities.
    // This avoids unintended auto-spawn/zoom-like behavior.
    ev?.stopPropagation?.();
    ev?.preventDefault?.();
    suppressCityClickUntilTs = Date.now() + 350;
    if (player.active) return;

    player.active = true;
    player.money = STARTING_MONEY_D;
    // Always require an explicit city click for spawn location.
    player.currentCityId = null;
    player.inventory = new Map();

    // Clear any previous city selection/trade panel so it doesn't look like
    // you spawned somewhere random.
    selectedCityId = null;
    selectedCity = null;
    hideTooltip();
    hideCityDetailPanel();
    if (cityMarkersSelection) {
      cityMarkersSelection
        .select('circle.dot')
        .classed('dot--selected', false)
        .classed('dot--player', false);
    }
    clearTravelSelection();

    renderPlayerUi();

    if (player.currentCityId == null) {
      renderTradeStatus(
        'Character created with 20 d. Click a city to set your start. Then use Travel mode for city-to-city travel.'
      );
      syncPlayerCityHighlight();
      return;
    }

    renderTradeStatus('Character created. You can trade in your current city.');
    syncPlayerCityHighlight();

    // If the city panel is already open (or will be opened next), refresh it to show trade buttons.
    if (cityById) {
      const city = cityById.get(String(player.currentCityId));
      if (city) showCityDetailPanel(city);
    }
  });
}

start();

