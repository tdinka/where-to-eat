// Where to Eat — client. All ranking happens here so the list re-sorts
// instantly when you change location, filters, or how much you want to go.

const $ = (id) => document.getElementById(id);

// Tiny DOM builder. Text always goes through textContent, so names, notes and
// anything pulled from the web can never inject markup.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const api = async (path, opts = {}) => {
  const res = await fetch(`/api${path}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    keepalive: opts.keepalive || undefined, // lets a request finish while the page is closing
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) openSignIn();
  if (!res.ok) throw new Error(json.error || 'Something went wrong.');
  return json;
};

const state = { settings: {}, restaurants: [], ai: false, email: null, guest: false };
const ui = { tab: 'want', sort: 'best', prices: new Set(), q: '' };
try { Object.assign(ui, JSON.parse(localStorage.getItem('wte-ui') || '{}'), { prices: new Set(), q: '' }); } catch { /* fresh start */ }
const saveUi = () => { try { localStorage.setItem('wte-ui', JSON.stringify({ tab: ui.tab, sort: ui.sort })); } catch { /* private mode */ } };

// ---------- ranking ----------------------------------------------------------
const DEMAND = { 1: 'Walk right in', 2: 'Easy to book', 3: 'Book ahead', 4: 'Hard to book', 5: 'Very hard to book' };
const demandClass = (d) => (d <= 2 ? 'd-easy' : d === 3 ? 'd-mid' : 'd-hard');
const price = (n) => (n ? '$'.repeat(n) : null);

function miles(r) {
  const s = state.settings;
  if (s.lat == null || s.lng == null || r.lat == null || r.lng == null) return null;
  const rad = (x) => (x * Math.PI) / 180;
  const a = Math.sin(rad(r.lat - s.lat) / 2) ** 2 + Math.cos(rad(s.lat)) * Math.cos(rad(r.lat)) * Math.sin(rad(r.lng - s.lng) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(a));
}
function distLabel(mi) {
  if (mi === null) return null;
  const v = state.settings.units === 'km' ? mi * 1.609 : mi;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${state.settings.units === 'km' ? 'km' : 'mi'}`;
}

function score(r) {
  const s = state.settings;
  const mi = miles(r);
  const travelMi = (s.units === 'km' ? s.travel / 1.609 : s.travel) || 5;
  const near = mi === null ? 0.5 : Math.exp(-mi / (travelMi * 1.5));
  const over = r.price_level ? Math.max(0, r.price_level - (s.maxPrice || 3)) : null;
  const priceFit = over === null ? 0.7 : over === 0 ? 1 : over === 1 ? 0.45 : 0.15;
  const buzz = r.buzz == null ? 0.4 : r.buzz / 100;
  let parts;
  if (r.status === 'been') {
    const days = r.last_visited ? (Date.now() - new Date(r.last_visited).getTime()) / 864e5 : 120;
    parts = [
      ['How much you liked it', (r.my_rating ?? 3) / 5 * (r.would_return ? 1 : 0.2), 0.45],
      ['Close to you', near, 0.25],
      ['Time since last visit', Math.min(1, Math.max(0, days) / 180), 0.2],
      ['Fits your budget', priceFit, 0.1],
    ];
  } else if (r.status === 'suggested') {
    parts = [['Buzz right now', buzz, 0.5], ['Close to you', near, 0.3], ['Fits your budget', priceFit, 0.2]];
  } else {
    parts = [
      ['How much you want it', (r.interest - 1) / 4, 0.4],
      ['Close to you', near, 0.22],
      ['Buzz right now', buzz, 0.2],
      ['Fits your budget', priceFit, 0.1],
      ['Times you saved it', Math.min(3, r.sources.length) / 3, 0.08],
    ];
  }
  const total = Math.round(100 * parts.reduce((t, [, v, w]) => t + v * w, 0));
  return { total, parts, mi, near };
}

const SORTS = {
  best: (a, b) => b._s.total - a._s.total,
  tonight: (a, b) => tonight(b) - tonight(a),
  near: (a, b) => (a._s.mi ?? 1e9) - (b._s.mi ?? 1e9),
  cheap: (a, b) => (a.price_level ?? 9) - (b.price_level ?? 9) || b._s.total - a._s.total,
  plan: (a, b) => (b.demand ?? 0) - (a.demand ?? 0) || b._s.total - a._s.total,
  new: (a, b) => (a.created_at < b.created_at ? 1 : -1),
};
const tonight = (r) => r._s.near * 0.6 + (r.demand ? 1 - (r.demand - 1) / 4 : 0.5) * 0.4;

function visible() {
  const q = ui.q.toLowerCase();
  return state.restaurants
    .filter((r) => (ui.tab === 'map' ? r.status === 'want' || r.status === 'been' : r.status === ui.tab))
    .filter((r) => !ui.prices.size || ui.prices.has(r.price_level))
    .filter((r) => !q || [r.name, r.cuisine, r.neighborhood, r.city, r.notes].some((v) => v && v.toLowerCase().includes(q)))
    .map((r) => ({ ...r, _s: score(r) }))
    .sort(SORTS[ui.sort] || SORTS.best);
}

// ---------- links ------------------------------------------------------------
const enc = encodeURIComponent;
const placeText = (r) => [r.name, r.address || r.neighborhood, r.city || (r.address ? '' : state.settings.locationLabel)].filter(Boolean).join(' ');
const mapUrl = (r) => `https://www.google.com/maps/search/?api=1&query=${enc(placeText(r))}`;
const reserveUrl = (r) => r.booking_url || `https://www.google.com/search?q=${enc(`${placeText(r)} reservations`)}`;
const openTableUrl = (r) => `https://www.opentable.com/s?term=${enc(r.name)}&covers=${state.settings.partySize || 2}`;
const link = (href, text, cls) => h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls, onclick: (e) => e.stopPropagation() }, text);

// ---------- render -----------------------------------------------------------
function render() {
  const s = state.settings;
  const loc = $('locBtn');
  loc.textContent = s.locationLabel || 'Set your location';
  loc.classList.toggle('unset', !s.locationLabel);
  const gb = $('guestBar');
  gb.hidden = !state.guest;
  if (state.guest && !gb.firstChild) {
    gb.append('You\'re trying a guest copy: change anything, it\'s yours alone and is cleared after a week. ',
      h('a', { href: '#', class: 'textlink', onclick: (e) => { e.preventDefault(); openSignIn(); } }, 'Sign in'));
  }

  const count = (st) => state.restaurants.filter((r) => r.status === st && !removing.has(r.id)).length;
  $('nWant').textContent = count('want') || '';
  $('nBeen').textContent = count('been') || '';
  $('nSug').textContent = count('suggested') || '';
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === ui.tab)));
  $('sort').value = ui.sort;
  document.querySelectorAll('#priceChips button').forEach((b) => b.setAttribute('aria-pressed', String(ui.prices.has(Number(b.dataset.p)))));

  const bar = $('discoverBar');
  bar.hidden = ui.tab !== 'suggested';
  if (!bar.hidden) {
    bar.replaceChildren(
      h('p', {}, state.ai
        ? (s.locationLabel ? `Search the web for what's trending near ${s.locationLabel}, tuned to what you've saved.` : 'Set your location, then I can scout what\'s trending nearby.')
        : 'Trend scouting needs an Anthropic API key. Add ANTHROPIC_API_KEY to the .env file and restart.'),
      h('button', { class: 'btn', type: 'button', disabled: !state.ai || !s.locationLabel || busy.has('discover'), onclick: discover }, 'Find trending spots'),
    );
  }

  // Places just removed stay in their spot as a short "Undo" strip until it closes.
  const all = visible();
  const rows = all.filter((r) => !removing.has(r.id));
  const onMap = ui.tab === 'map';
  $('list').hidden = onMap && rows.length === all.length;
  $('map').hidden = !onMap || !rows.length;
  $('mapNote').hidden = !onMap || !rows.length;
  document.querySelector('.select').hidden = onMap;
  if (onMap) { $('list').replaceChildren(...all.filter((r) => removing.has(r.id)).map(removedStrip)); if (rows.length) drawMap(rows); }
  else { let n = 0; $('list').replaceChildren(...all.map((r) => (removing.has(r.id) ? removedStrip(r) : card(r, n++)))); }
  const empty = $('empty');
  empty.hidden = all.length > 0;
  if (!all.length) {
    const filtered = ui.q || ui.prices.size;
    const copy = filtered ? ['Nothing matches', 'Clear the filters to see everything.']
      : onMap ? ['Nothing to map yet', 'Places you save show up here as pins. Tap one to read more.']
      : ui.tab === 'want' ? ['Your list starts here', 'Paste an Instagram post, an article, or just a restaurant name above. I\'ll work out the place, the price, how far it is and how hard it is to get a table.']
      : ui.tab === 'been' ? ['Nowhere yet', 'When you\'ve eaten somewhere, tap “Been there” and rate it. The places you loved rise to the top here.']
      : ['No suggestions yet', state.ai ? 'Tap “Find trending spots” to scout what people are talking about near you.' : ''];
    empty.replaceChildren(h('h3', {}, copy[0]), h('p', {}, copy[1]));
  }
}

// ---------- map --------------------------------------------------------------
// Pins for everything saved (To try filled, Been there outlined). Tapping a pin
// opens a small card; "Details" on it opens the full sheet.
let map, pins, pinsKey = '', fitKey = '';
const directionsUrl = (r) => `https://www.google.com/maps/dir/?api=1&destination=${enc(r.lat != null ? `${r.lat},${r.lng}` : placeText(r))}`;
function popCard(r) {
  const d = distLabel(r._s.mi);
  return h('div', { class: 'pop' },
    h('h3', {}, r.name),
    h('div', { class: 'sub' }, [price(r.price_level), r.cuisine, r.neighborhood || r.city].filter(Boolean).join(' | ') || (r.status === 'been' ? 'Been there' : 'To try')),
    h('div', { class: 'facts' },
      r.status === 'been' && r.my_rating && h('span', { class: 'tag stars' }, '★'.repeat(r.my_rating) + '☆'.repeat(5 - r.my_rating)),
      h('span', { class: 'tag' }, `Match ${s10(r._s.total)}`),
      d && h('span', { class: 'tag' }, d),
      r.demand && h('span', { class: `tag ${demandClass(r.demand)}` }, DEMAND[r.demand])),
    h('div', { class: 'actions' },
      h('button', { class: 'primary', type: 'button', onclick: () => openDetail(r.id) }, 'Details'),
      link(directionsUrl(r), 'Directions')));
}
function drawMap(rows) {
  const el = $('map');
  const note = $('mapNote');
  const L = window.L;
  if (!L) { note.textContent = 'The map couldn\'t load. Check your connection and reload the page.'; return; }
  const s = state.settings;
  if (!map) {
    map = L.map(el, { scrollWheelZoom: true });
    // Mapbox Streets when a token is set, otherwise OpenStreetMap; both are greyed out in styles.css.
    const token = state.mapboxToken;
    el.classList.toggle('osm', !token);
    if (token) {
      L.tileLayer('https://api.mapbox.com/styles/v1/mapbox/streets-v12/tiles/512/{z}/{x}/{y}{r}?access_token=' + encodeURIComponent(token), {
        tileSize: 512, zoomOffset: -1, maxZoom: 20,
        attribution: '© <a href="https://www.mapbox.com/about/maps/" target="_blank" rel="noopener">Mapbox</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> <a href="https://www.mapbox.com/map-feedback/" target="_blank" rel="noopener">Improve this map</a>',
      }).addTo(map);
      // Mapbox's terms ask for its logo on the map, unstyled, as well as the text credit.
      el.append(h('a', { class: 'mapbox-logo', href: 'https://www.mapbox.com/', target: '_blank', rel: 'noopener', 'aria-label': 'Mapbox' }));
    } else {
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    }
    map.attributionControl.setPrefix(false);
    pins = L.layerGroup().addTo(map);
  }
  map.invalidateSize();
  const placed = rows.filter((r) => r.lat != null && r.lng != null);
  const missing = rows.length - placed.length;
  note.textContent = `Filled pins are places to try, outlined pins are places you've been; the number is the match score.${missing ? ` ${missing} place${missing === 1 ? ' isn\'t' : 's aren\'t'} shown because ${missing === 1 ? 'its address isn\'t' : 'their addresses aren\'t'} known yet.` : ''}`;

  // Redraw only when something on the map changed, so background refreshes don't close an open card.
  const key = JSON.stringify([placed.map((r) => [r.id, r.lat, r.lng, r._s.total, r.status, r.name, r.price_level, r.demand]), s.lat, s.lng]);
  if (key !== pinsKey) {
    pinsKey = key;
    pins.clearLayers();
    if (s.lat != null && s.lng != null) {
      L.marker([s.lat, s.lng], { icon: L.divIcon({ className: '', html: h('div', { class: 'pin home' }), iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false, keyboard: false }).addTo(pins);
    }
    for (const r of placed) {
      L.marker([r.lat, r.lng], {
        icon: L.divIcon({ className: '', html: h('div', { class: `pin ${r.status === 'been' ? 'been' : ''}` }, s10(r._s.total)), iconSize: [34, 34], iconAnchor: [17, 17], popupAnchor: [0, -14] }),
        title: r.name, alt: r.name, zIndexOffset: r._s.total,
      }).bindPopup(() => popCard(r), { maxWidth: 280 }).addTo(pins);
    }
  }
  // Frame the pins when the set of places changes. Far-away places (a trip
  // you saved) don't zoom the map out if there are places near you.
  const fit = JSON.stringify([placed.map((r) => r.id).sort(), s.lat, s.lng]);
  if (fit !== fitKey) {
    fitKey = fit;
    const local = placed.filter((r) => r._s.mi !== null && r._s.mi <= 60);
    const pts = (local.length ? local : placed).map((r) => [r.lat, r.lng]);
    if (pts.length) map.fitBounds(pts, { padding: [36, 36], maxZoom: 15 });
    else if (s.lat != null) map.setView([s.lat, s.lng], 12);
    else map.setView([39.5, -98.35], 4);
  }
}

// Scores are computed 0–100 and shown out of 10, in a ring coloured by tier.
const s10 = (t) => (t / 10).toFixed(1);
const skel = (width, cls = '') => h('span', { class: `skel ${cls}`, 'aria-hidden': 'true', style: `width:${typeof width === 'number' ? `${width}px` : width}` });
const scoreRing = (t, pending) => h('div', {
  class: `score ${pending ? 'pending' : t >= 70 ? 's-hi' : t >= 45 ? 's-mid' : 's-lo'}`, title: 'Match score out of 10', role: 'img', 'aria-label': `Match score ${s10(t)} out of 10`,
}, s10(t));

function card(r, i) {
  const d = distLabel(r._s.mi);
  const facts = [
    r.status === 'been' && r.my_rating && h('span', { class: 'tag stars' }, '★'.repeat(r.my_rating) + '☆'.repeat(5 - r.my_rating)),
    r.status === 'want' && r.interest >= 4 && h('span', { class: 'tag keen' }, r.interest === 5 ? 'Must go' : 'Keen'),
    r.buzz >= 70 && h('span', { class: 'tag buzz' }, 'Trending'),
    d && h('span', { class: 'tag' }, d),
    r.demand && h('span', { class: `tag ${demandClass(r.demand)}` }, DEMAND[r.demand]),
    r.price_note && h('span', { class: 'tag note', title: r.price_note }, r.price_note),
    !r.researching && !r.price_level && !r.demand && !r.enriched_at && h('span', { class: 'tag dim' }, 'Details not looked up yet'),
    // Placeholders for what the background research is still fetching.
    r.researching && h('span', { class: 'sr' }, 'Looking up details'),
    r.researching && !r.demand && skel(88),
    r.researching && !r.price_note && skel(64),
  ];
  const actions = r.status === 'suggested'
    ? [h('button', { class: 'primary', type: 'button', onclick: (e) => quick(e, r, { status: 'want' }) }, 'Save to my list'),
       h('button', { type: 'button', onclick: (e) => quick(e, r, { status: 'dismissed' }) }, 'Not for me'),
       link(mapUrl(r), 'Map')]
    : [link(reserveUrl(r), r.booking_platform && r.booking_url ? `Reserve on ${r.booking_platform}` : 'Reserve', 'primary'),
       link(mapUrl(r), 'Map'),
       r.status === 'want' && h('button', { type: 'button', onclick: (e) => quick(e, r, { status: 'been' }, true) }, 'Been there'),
       h('button', { class: 'remove', type: 'button', 'aria-label': `Remove ${r.name}`, onclick: (e) => { e.stopPropagation(); removeRestaurant(r); } }, 'Remove')];
  return h('li', { class: 'card', 'data-id': r.id, tabindex: '0', onclick: () => openDetail(r.id), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) openDetail(r.id); } },
    h('div', { class: 'main' },
      h('h2', {}, h('span', { class: 'rank' }, `${i + 1}.`), ' ', r.name),
      h('div', { class: 'sub' }, [price(r.price_level), r.cuisine, r.neighborhood || r.city].filter(Boolean).join(' | ') || (r.researching ? 'Looking up details…' : 'Tap to add details')),
      h('div', { class: 'facts' }, facts)),
    scoreRing(r._s.total, r.researching),
    h('div', { class: 'actions' }, actions),
  );
}

async function quick(e, r, patch, thenOpen) {
  e.stopPropagation();
  await patchRestaurant(r.id, patch);
  if (thenOpen) openDetail(r.id); // straight to rating
}
// One tap removes a place. Its card shrinks to a short strip with "Undo", in the same spot, for a
// few seconds. The place is only deleted for good once the strip closes (or the page is closed),
// so undo brings it back untouched.
const removing = new Map(); // id -> { finish, undo }
function removeRestaurant(r) {
  if (removing.has(r.id)) return;
  const drop = () => { state.restaurants = state.restaurants.filter((x) => x.id !== r.id); render(); };
  const finish = async (leaving) => {
    if (!removing.has(r.id)) return;
    clearTimeout(timer);
    if (!leaving) {
      // Fold the strip away before the list closes up.
      document.querySelector(`.removed[data-id="${r.id}"]`)?.classList.add('gone');
      await new Promise((done) => setTimeout(done, 260));
      if (!removing.has(r.id)) return; // undone while folding
    }
    removing.delete(r.id);
    drop();
    try { await api(`/restaurants/${r.id}`, { method: 'DELETE', keepalive: Boolean(leaving) }); }
    catch (err) {
      if (leaving) return;
      notice(`Couldn't remove ${r.name}: ${err.message}`, false);
      state.restaurants = [...state.restaurants, r]; render();
    }
  };
  const timer = setTimeout(finish, 8000);
  removing.set(r.id, { finish, undo: () => { clearTimeout(timer); removing.delete(r.id); render(); } });
  // Shrink smoothly from the card's height to the strip's, fading the strip's words in.
  const from = document.querySelector(`.card[data-id="${r.id}"]`)?.offsetHeight;
  render();
  const strip = document.querySelector(`.removed[data-id="${r.id}"]`);
  if (strip && from) {
    strip.classList.add('fresh');
    strip.style.height = `${from}px`;
    strip.offsetHeight; // make the browser take in the starting height before it changes
    strip.classList.remove('fresh');
    strip.style.height = '';
  }
}
const removedStrip = (r) => h('li', { class: 'removed', 'data-id': r.id, role: 'status' },
  h('span', {}, 'Removed ', h('b', {}, r.name)),
  h('button', { type: 'button', onclick: () => removing.get(r.id)?.undo() }, 'Undo'));
// Closing or leaving the page finishes any removals still waiting.
window.addEventListener('pagehide', () => [...removing.values()].forEach((x) => x.finish(true)));
async function patchRestaurant(id, patch) {
  try {
    const { restaurant } = await api(`/restaurants/${id}`, { method: 'PATCH', body: patch });
    state.restaurants = state.restaurants.map((x) => (x.id === id ? restaurant : x));
  } catch (err) { notice(err.message, false); }
  render();
}

// ---------- detail sheet -----------------------------------------------------
function seg(name, options, current, onPick) {
  // Buttons are made once and only their pressed state changes. Rebuilding them
  // mid-tap made phones treat the tap as a tap on the label, which picks the first option.
  const wrap = h('div', { class: 'seg', role: 'group' });
  const mark = (val) => [...wrap.children].forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === val)));
  wrap.append(...options.map(([v, label]) => h('button', { type: 'button', onclick: () => { onPick(v); mark(v); } }, label)));
  mark(current);
  return wrap;
}
// A <label> around a group of buttons would send taps to its first button, so groups get a plain wrapper.
const field = (label, control) => (control.classList?.contains('seg')
  ? h('div', { class: 'field' }, h('span', {}, label), control)
  : h('label', { class: 'field' }, label, control));

function openDetail(id) {
  const r = state.restaurants.find((x) => x.id === id);
  if (!r) return;
  const dlg = $('detail');
  const draft = {};
  const set = (k) => (v) => { draft[k] = v; };
  const input = (k, props = {}) => h('input', { value: r[k] ?? '', oninput: (e) => { draft[k] = e.target.value; }, ...props });
  const s = score(r);
  const been = () => (draft.status ?? r.status) === 'been';

  const visitBox = h('div', {});
  const drawVisit = () => visitBox.replaceChildren(...(been() ? [
    field('Your rating', seg('my_rating', [1, 2, 3, 4, 5].map((n) => [n, '★'.repeat(n)]), draft.my_rating ?? r.my_rating, set('my_rating'))),
    h('div', { style: 'height:12px' }),
    field('Would you go back?', seg('would_return', [[1, 'Yes'], [0, 'No']], draft.would_return ?? r.would_return, set('would_return'))),
  ] : [
    field('How much do you want to go?', seg('interest', [[1, 'Meh'], [2, 'Maybe'], [3, 'Yes'], [4, 'Keen'], [5, 'Must']], draft.interest ?? r.interest, set('interest'))),
  ]));
  drawVisit();

  const info = [
    r.summary && h('div', {}, r.summary),
    (r.price_level || r.price_note) && h('div', {}, h('b', {}, 'Price: '), [price(r.price_level), r.price_note].filter(Boolean).join(' · ')),
    r.demand && h('div', {}, h('b', {}, 'Getting a table: '), DEMAND[r.demand], r.reservation_note ? ` — ${r.reservation_note}` : ''),
    r.buzz != null && h('div', {}, h('b', {}, 'Buzz: '), `${r.buzz}/100`, r.buzz_note ? ` — ${r.buzz_note}` : ''),
    distLabel(s.mi) && h('div', {}, h('b', {}, 'Distance: '), `${distLabel(s.mi)} from ${state.settings.locationLabel}`),
    r.enriched_at && h('div', { class: 'hint' }, `Researched ${new Date(r.enriched_at).toLocaleDateString()}. Prices and availability change — check before you go.`),
  ].filter(Boolean);

  const save = async (close = true) => {
    for (const k of Object.keys(draft)) if (draft[k] === (r[k] ?? '')) delete draft[k];
    if (Object.keys(draft).length) await patchRestaurant(id, draft);
    if (close) dlg.close();
  };

  dlg.replaceChildren(h('form', { method: 'dialog', onsubmit: (e) => { e.preventDefault(); save(); } },
    h('header', {},
      // The name takes the first focus, so the close button doesn't open with a ring around it.
      h('div', {}, h('h2', { tabindex: '-1', autofocus: true }, r.name), h('div', { class: 'sub' }, [price(r.price_level), r.cuisine, r.address || r.neighborhood || r.city].filter(Boolean).join(' | ')),
        h('div', { class: 'match' }, scoreRing(s.total), h('span', { 'aria-hidden': 'true' }, 'Match score'))),
      h('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
    h('div', { class: 'actions', style: 'margin:0' },
      link(reserveUrl(r), r.booking_platform && r.booking_url ? `Reserve on ${r.booking_platform}` : 'Find a reservation', 'primary'),
      link(openTableUrl(r), 'OpenTable'), link(mapUrl(r), 'Map'), r.website && link(r.website, 'Website')),
    r.researching ? h('div', { class: 'info' }, h('div', { class: 'hint' }, 'Looking up price, booking and buzz…'), skel('90%', 'line'), skel('70%', 'line'), skel('80%', 'line'))
      : info.length ? h('div', { class: 'info' }, info) : null,
    field('List', seg('status', [['want', 'To try'], ['been', 'Been there']], r.status === 'been' ? 'been' : 'want', (v) => { draft.status = v; drawVisit(); })),
    visitBox,
    field('Your notes', h('textarea', { placeholder: 'What to order, who recommended it, who to take…', oninput: (e) => { draft.notes = e.target.value; } }, r.notes || '')),
    h('details', {}, h('summary', {}, 'Edit details'),
      h('div', { style: 'display:grid;gap:12px;margin-top:12px' },
        field('Name', input('name', { required: true })),
        h('div', { class: 'row' }, field('Cuisine', input('cuisine')), field('Neighborhood', input('neighborhood'))),
        field('Address', input('address')),
        h('div', { class: 'row' },
          field('Price', seg('price_level', [1, 2, 3, 4].map((n) => [n, '$'.repeat(n)]), r.price_level, set('price_level'))),
          field('Price detail', input('price_note', { placeholder: 'e.g. Mains $20–30' }))),
        field('How hard is it to get a table?', seg('demand', [[1, 'Walk in'], [2, 'Easy'], [3, 'Ahead'], [4, 'Hard'], [5, 'V. hard']], r.demand, set('demand'))),
        field('Booking tip', input('reservation_note', { placeholder: 'e.g. Resy opens 14 days out at 10am' })),
        field('Booking link', input('booking_url', { type: 'url', placeholder: 'https://…' })))),
    h('details', {}, h('summary', {}, `Why it scores ${s10(s.total)}`),
      h('div', { class: 'why', style: 'margin-top:10px' }, s.parts.map(([label, v, w]) =>
        h('div', {}, label, h('span', { class: 'bar' }, h('i', { style: `width:${Math.round(v * 100)}%` })), `×${Math.round(w * 100)}%`)))),
    r.sources.length ? h('div', { class: 'field' }, 'Saved from',
      h('ul', { class: 'sources' }, r.sources.map((src) => h('li', {}, src.url ? link(src.url, src.title || src.url) : (src.title || src.kind))))) : null,
    h('div', { class: 'foot' },
      h('div', {},
        h('button', { class: 'btn danger', type: 'button', onclick: () => { dlg.close(); removeRestaurant(r); } }, 'Remove'),
        h('button', { class: 'btn ghost', type: 'button', onclick: async () => { await save(); runJob(`/restaurants/${id}/enrich`, 'enrich'); } },
          state.ai ? 'Refresh info' : 'Look up on map')),
      h('button', { class: 'btn', type: 'submit' }, 'Done')),
  ));
  dlg.showModal();
}

// ---------- settings sheet ---------------------------------------------------
let onListChange = null; // set while Settings is open, called when the list changes
function openSettings() {
  const s = state.settings;
  const dlg = $('settings');
  const draft = {};
  const err = h('p', { class: 'err' });
  const locInput = h('input', { value: s.locationLabel || '', placeholder: 'Neighborhood, city, or zip code', autocomplete: 'off' });
  const submit = async (body) => {
    err.textContent = '';
    try {
      state.settings = (await api('/settings', { method: 'PUT', body })).settings;
      dlg.close(); render();
    } catch (e) { err.textContent = e.message; }
  };
  // "Look up everything": one AI lookup per place that has never been researched.
  const lookupAll = h('div', { class: 'lookup-all' });
  let asking = false;
  const drawLookup = (ask = false) => {
    asking = ask;
    const mine = state.restaurants.filter((r) => r.status === 'want' || r.status === 'been');
    const busyNow = mine.filter((r) => r.researching).length;
    const todo = mine.filter((r) => !r.enriched_at && !r.researching).length;
    const places = (n) => `${n} place${n === 1 ? '' : 's'}`;
    const call = async (path) => { err.textContent = ''; try { const out = await api(path, { method: 'POST' }); await load(); drawLookup(); return out; } catch (e) { err.textContent = e.message; return null; } };
    lookupAll.hidden = !state.bulkLookup || (!busyNow && !todo);
    if (busyNow) {
      lookupAll.replaceChildren(h('span', {}, `Looking up ${places(busyNow)} in the background, three at a time. You can close this.`),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => call('/enrich-all/stop') }, 'Stop'));
    } else if (asking) {
      const n = Math.min(todo, 200);
      lookupAll.replaceChildren(h('span', {}, `This runs ${n} AI lookup${n === 1 ? '' : 's'} on your Anthropic credit, one per place${todo > n ? ` (the first ${n} of ${todo}; run it again for the rest)` : ''}.`),
        h('button', { class: 'btn', type: 'button', onclick: () => call('/enrich-all') }, 'Start'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => drawLookup() }, 'Cancel'));
    } else {
      lookupAll.replaceChildren(h('span', {}, `${places(todo)} ${todo === 1 ? 'has' : 'have'} no price, booking or buzz details yet.`),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => drawLookup(true) }, 'Look them all up'));
    }
  };
  drawLookup();
  // Keep the count current while lookups run in the background.
  onListChange = () => { if (dlg.open) drawLookup(asking); };
  const bookmarklet = `javascript:location.href='${location.origin}/?url='+encodeURIComponent(location.href)`;
  dlg.replaceChildren(h('form', { method: 'dialog', onsubmit: (e) => {
      e.preventDefault();
      const q = locInput.value.trim();
      submit({ ...draft, ...(q && q !== s.locationLabel ? { locationQuery: q } : {}) });
    } },
    h('header', {}, h('h2', {}, 'Your location & preferences'), h('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
    field('Where are you eating from?', locInput),
    h('div', {}, h('button', { class: 'btn ghost', type: 'button', onclick: () => {
      if (!navigator.geolocation) { err.textContent = 'This browser can\'t share its location. Type it instead.'; return; }
      navigator.geolocation.getCurrentPosition(
        (p) => submit({ ...draft, useCoords: true, lat: p.coords.latitude, lng: p.coords.longitude }),
        () => { err.textContent = 'Couldn\'t get your location. Type a neighborhood or city instead.'; },
        { timeout: 10000 });
    } }, 'Use my current location')),
    err,
    h('div', { class: 'row' },
      field(`How far you'll usually travel (${s.units})`, h('input', { type: 'number', min: '0.5', max: '100', step: '0.5', value: s.travel, oninput: (e) => { draft.travel = e.target.value; } })),
      field('Units', seg('units', [['mi', 'Miles'], ['km', 'Km']], s.units, (v) => { draft.units = v; }))),
    h('div', { class: 'row' },
      field('Most you usually spend', seg('maxPrice', [1, 2, 3, 4].map((n) => [n, '$'.repeat(n)]), s.maxPrice, (v) => { draft.maxPrice = v; })),
      field('Usual party size', h('input', { type: 'number', min: '1', max: '20', value: s.partySize, oninput: (e) => { draft.partySize = e.target.value; } }))),
    h('details', {}, h('summary', {}, 'Save from anywhere'),
      h('p', { class: 'hint', style: 'margin-top:8px' }, 'Phone: in Instagram or your browser tap Share → Copy link, then paste it into the box at the top. On Android, install this app (browser menu → Add to Home screen) and “Where to Eat” appears in the share menu.'),
      h('p', { class: 'hint' }, 'Computer: bookmark this as a button to save the page you\'re on — ', h('code', {}, bookmarklet))),
    lookupAll,
    h('p', { class: 'hint' }, state.ai ? 'AI research is on: links are read for you, and price, booking difficulty and buzz are looked up on the web.' : 'AI research is off. Add ANTHROPIC_API_KEY to the .env file and restart to have links read and prices, booking difficulty and trends looked up automatically.'),
    h('p', { class: 'hint' },
      state.email ? `Signed in as ${state.email}. ` : null,
      state.guest ? 'You\'re using a guest copy. It\'s cleared after a week. ' : null,
      h('a', { href: '/api/export', class: 'textlink' }, 'Download a backup'), state.guest ? null : ' · ',
      state.guest ? null : h('label', { class: 'textlink', style: 'cursor:pointer' }, 'Restore from a backup',
        h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: async (e) => {
          const file = e.target.files[0];
          if (!file) return;
          try {
            const { added } = await api('/import', { method: 'POST', body: JSON.parse(await file.text()) });
            dlg.close(); await load();
            notice(added ? `Added ${added} place${added === 1 ? '' : 's'} from your backup.` : 'Everything in that backup is already on your list.');
          } catch (ex) { err.textContent = ex instanceof SyntaxError ? 'That file isn\'t a Where to Eat backup.' : ex.message; }
        } })),
      state.guest ? null : ' · ',
      state.guest ? null : h('a', { href: '#', class: 'textlink', onclick: (e) => { e.preventDefault(); openImport(); } }, 'Import from Google Maps'),
      state.email || state.guest ? ' · ' : null,
      state.guest ? h('a', { href: '#', class: 'textlink', onclick: (e) => { e.preventDefault(); openSignIn(); } }, 'Sign in') : null,
      state.guest ? ' · ' : null,
      state.email || state.guest ? h('a', { href: '#', class: 'textlink', onclick: async (e) => { e.preventDefault(); await api('/auth/signout', { method: 'POST', body: {} }); location.reload(); } }, state.guest ? 'Leave guest mode' : 'Sign out') : null),
    h('div', { class: 'foot' }, h('span', {}), h('button', { class: 'btn', type: 'submit' }, 'Save')),
  ));
  dlg.showModal();
}

// ---------- import from Google Maps -------------------------------------------
// Google Takeout gives one CSV per saved list (Title, Note, URL, …) and a
// GeoJSON file for starred places. Both are read here, in the browser.
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  const t = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim()));
}
const coordsIn = (url) => { const m = String(url || '').match(/(?:\/search\/|@|[?&]q=)(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/); return m ? { lat: Number(m[1]), lng: Number(m[2]) } : {}; };
const nameInUrl = (url) => { const m = String(url || '').match(/\/maps\/place\/([^/@?]+)/); try { return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')).trim() : ''; } catch { return ''; } };
const isCoords = (v) => /^-?\d{1,3}\.\d+,\s*-?\d{1,3}\.\d+$/.test(v);
function placesFromCsv(text, list) {
  const rows = parseCsv(text);
  const at = rows.slice(0, 6).findIndex((r) => r.some((v) => /^(title|name)$/i.test(v.trim())));
  const head = at >= 0 ? rows[at].map((v) => v.trim().toLowerCase()) : ['title', 'note', 'url'];
  const col = (...names) => head.findIndex((v) => names.includes(v));
  const [ti, ni, ui_, ci] = [col('title', 'name'), col('note', 'notes'), col('url', 'link'), col('comment', 'comments')];
  return rows.slice(at + 1).map((r) => {
    const url = (r[ui_] || '').trim();
    let name = (r[ti] || '').trim();
    if (!name || isCoords(name) || /^https?:/i.test(name)) name = nameInUrl(url);
    return { name, url: /^https?:/i.test(url) ? url : null, notes: [r[ni], r[ci]].map((v) => (v || '').trim()).filter(Boolean).join(' — ') || null, list, ...coordsIn(url) };
  }).filter((p) => p.name);
}
function placesFromJson(data, list) {
  const feats = Array.isArray(data?.features) ? data.features : [];
  return feats.map((f) => {
    const p = f.properties || {};
    const loc = p.location || p.Location || {};
    const [lng, lat] = Array.isArray(f.geometry?.coordinates) ? f.geometry.coordinates.map(Number) : [];
    const url = p.google_maps_url || p['Google Maps URL'] || null;
    const ok = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0);
    return {
      name: String(loc.name || loc['Business Name'] || p.Title || p.name || nameInUrl(url) || '').trim(),
      address: loc.address || loc.Address || null, url, notes: p.Comment || p.comment || null, list,
      ...(ok ? { lat, lng } : coordsIn(url)),
    };
  }).filter((p) => p.name && !isCoords(p.name));
}

// KML is what Google My Maps and Google Earth export: one Placemark per place, with exact coordinates.
function placesFromKml(text, list) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return [];
  const kids = (el, tag) => [...el.children].filter((c) => c.localName === tag);
  const val = (el, tag) => (kids(el, tag)[0]?.textContent || '').trim();
  const plain = (v) => v.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return [...doc.getElementsByTagNameNS('*', 'Placemark')].map((pm) => {
    const point = [...pm.getElementsByTagNameNS('*', 'Point')][0];
    const [lng, lat] = point ? val(point, 'coordinates').split(',').map(Number) : [];
    const ok = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
    const address = val(pm, 'address') || null;
    if (!ok && !address) return null; // a line or a shape, not a place
    const folder = pm.parentElement?.localName === 'Folder' ? val(pm.parentElement, 'name') : '';
    return { name: val(pm, 'name'), address, notes: plain(val(pm, 'description')).slice(0, 300) || null, url: null, list: folder || list, ...(ok ? { lat, lng } : {}) };
  }).filter((p) => p && p.name && !isCoords(p.name));
}
// A .kmz file is a zip with a .kml file inside. This reads just enough of the zip format to pull that file out.
async function kmlFromKmz(buf) {
  const v = new DataView(buf);
  let end = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i -= 1) if (v.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('not a zip');
  const count = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  let pick = null;
  for (let n = 0; n < count && at + 46 <= buf.byteLength; n += 1) {
    if (v.getUint32(at, true) !== 0x02014b50) break;
    const [method, size, nameLen, extraLen, noteLen, offset] = [v.getUint16(at + 10, true), v.getUint32(at + 20, true), v.getUint16(at + 28, true), v.getUint16(at + 30, true), v.getUint16(at + 32, true), v.getUint32(at + 42, true)];
    const name = new TextDecoder().decode(new Uint8Array(buf, at + 46, nameLen));
    if (/\.kml$/i.test(name) && (!pick || /(^|\/)doc\.kml$/i.test(name))) pick = { method, size, offset };
    at += 46 + nameLen + extraLen + noteLen;
  }
  if (!pick) throw new Error('no kml inside');
  const start = pick.offset + 30 + v.getUint16(pick.offset + 26, true) + v.getUint16(pick.offset + 28, true);
  const bytes = new Uint8Array(buf, start, pick.size);
  if (pick.method === 0) return new TextDecoder().decode(bytes);
  if (pick.method !== 8) throw new Error('unsupported zip');
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
}

function openImport() {
  const dlg = $('import');
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  const err = h('p', { class: 'err' });
  const head = (title) => h('header', {}, h('h2', {}, title), h('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '×'));
  const max = state.importResearch || 30;

  const pick = (places) => {
    const boxes = new Map();
    const count = h('span', {});
    const go = h('button', { class: 'btn', type: 'submit' });
    const chosen = () => places.filter((p) => boxes.get(p).checked);
    const sync = () => { const n = chosen().length; go.textContent = `Add ${n} place${n === 1 ? '' : 's'}`; go.disabled = !n; count.textContent = `${n} of ${places.length} selected`; };
    const lists = [...new Set(places.map((p) => p.list))];
    const research = state.ai ? h('input', { type: 'checkbox' }) : null;
    if (research) research.checked = true;
    dlg.replaceChildren(h('form', { method: 'dialog', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; go.disabled = true;
      try {
        const out = await api('/import-places', { method: 'POST', body: { places: chosen(), research: Boolean(research?.checked) } });
        dlg.close(); ui.tab = 'want'; await load();
        notice([`Added ${out.added} place${out.added === 1 ? '' : 's'} from Google Maps.`,
          out.existing ? `${out.existing} ${out.existing === 1 ? 'was' : 'were'} already on your list.` : '',
          out.researching ? `Looking up details for ${out.researching}.` : '',
          out.locating ? `Finding ${out.locating} on the map, about a second each.` : ''].filter(Boolean).join(' '));
      } catch (ex) { err.textContent = ex.message; go.disabled = false; }
    } },
      head('Choose what to add'),
      h('p', { class: 'hint' }, 'Untick anything that isn\'t somewhere to eat. ', count, '. ',
        h('a', { href: '#', class: 'textlink', onclick: (e) => { e.preventDefault(); const on = chosen().length < places.length; boxes.forEach((b) => { b.checked = on; }); sync(); } }, 'Select all / none')),
      h('div', { class: 'picklist' }, lists.flatMap((list) => [
        lists.length > 1 || list ? h('h4', {}, list) : null,
        ...places.filter((p) => p.list === list).map((p) => {
          const box = h('input', { type: 'checkbox', onchange: sync });
          box.checked = true; boxes.set(p, box);
          return h('label', {}, box, h('span', {}, p.name, p.address || p.notes ? h('small', {}, p.address || p.notes) : null));
        })])),
      research ? h('label', { class: 'check' }, research, h('span', {}, `Look up price, booking and buzz for the first ${max} (uses your AI credit). The rest are only placed on the map; open one and tap “Refresh info” to look it up.`)) : null,
      err,
      h('div', { class: 'foot' }, h('button', { class: 'btn ghost', type: 'button', onclick: start }, 'Back'), go)));
    sync();
  };

  function start() {
    err.textContent = '';
    const file = h('input', { type: 'file', accept: '.csv,.json,.kml,.kmz,text/csv,application/json,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz', multiple: true, hidden: true, onchange: async (e) => {
      err.textContent = '';
      const found = [];
      let linkOnly = false;
      for (const f of [...e.target.files].slice(0, 40)) {
        const list = f.name.replace(/\.(csv|json|kml|kmz)$/i, '');
        try {
          if (f.size > 25e6) continue;
          const text = /\.kmz$/i.test(f.name) ? await kmlFromKmz(await f.arrayBuffer()) : await f.text();
          if (/\.km[lz]$/i.test(f.name) || /^\s*<(\?xml|kml)/i.test(text)) {
            const got = placesFromKml(text, list);
            if (!got.length && /<NetworkLink/i.test(text)) linkOnly = true;
            found.push(...got);
          } else found.push(.../\.json$/i.test(f.name) || /^\s*\{/.test(text) ? placesFromJson(JSON.parse(text), list) : placesFromCsv(text, list));
        } catch { /* not a file we can read: skip it */ }
      }
      const seen = new Set();
      const places = found.filter((p) => { const k = p.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 500);
      if (!places.length) {
        err.textContent = linkOnly
          ? 'That file only links to a map online and holds no places. In Google My Maps, export again with “Keep data up to date with network link KML” unticked.'
          : 'No places found in that. Choose the .csv files from the “Saved” folder of your Google export, or a .kml or .kmz file from Google My Maps.';
        return;
      }
      pick(places);
    } });
    dlg.replaceChildren(h('form', { method: 'dialog', onsubmit: (e) => e.preventDefault() },
      head('Import from Google Maps'),
      h('ol', { class: 'steps' },
        h('li', {}, 'Open ', link('https://takeout.google.com', 'takeout.google.com', 'textlink'), ' and tap “Deselect all”.'),
        h('li', {}, 'Tick “Saved” (your lists, like Want to go and Favorites). For starred places, also tick “Maps (your places)”.'),
        h('li', {}, 'Create the export, download it when Google emails you, and unzip it.'),
        h('li', {}, 'Choose the list files here: one .csv per list in the “Saved” folder, or “Saved Places.json”.')),
      h('p', { class: 'hint' }, 'A .kml or .kmz file from Google My Maps or Google Earth works too. You\'ll see everything that was found and can untick places before anything is added.'),
      err,
      h('div', { class: 'foot' }, h('span', {}), h('label', { class: 'btn', style: 'cursor:pointer' }, 'Choose files', file))));
  }
  start();
  dlg.showModal();
}

// ---------- sign-in ----------------------------------------------------------
function openSignIn() {
  const dlg = $('signin');
  if (dlg.open) return;
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  let email = '';
  let guestAccess = false;
  const err = h('p', { class: 'err' });
  const startGuest = async (e) => {
    e.target.disabled = true; err.textContent = '';
    try { await api('/auth/guest', { method: 'POST', body: {} }); location.replace('/'); }
    catch (ex) { err.textContent = ex.message; e.target.disabled = false; }
  };
  const step = (body, onsubmit) => dlg.replaceChildren(h('form', { method: 'dialog', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try { await onsubmit(); } catch (ex) { err.textContent = ex.message; }
    btn.disabled = false;
  } }, ...body, err));
  const askCode = () => {
    const box = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', placeholder: '6-digit code', required: true });
    step([
      h('header', {}, h('h2', {}, 'Check your email')),
      h('p', { class: 'hint' }, `If ${email} can use this app, a 6-digit code is on its way. It works for 10 minutes.`),
      field('Code', box),
      h('div', { class: 'foot' },
        h('button', { class: 'btn ghost', type: 'button', onclick: askEmail }, 'Use a different email'),
        h('button', { class: 'btn', type: 'submit' }, 'Sign in')),
    ], async () => { await api('/auth/verify', { method: 'POST', body: { email, code: box.value } }); location.reload(); });
    box.focus();
  };
  const askEmail = () => {
    const box = h('input', { type: 'email', autocomplete: 'email', placeholder: 'you@example.com', required: true, value: email });
    step([
      h('header', {}, h('h2', {}, 'Sign in to Where to Eat')),
      h('p', { class: 'hint' }, 'Enter your email and we\'ll send you a code. No password needed.'),
      field('Email', box),
      h('div', { class: 'foot' },
        state.guest ? h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'Back to the guest list')
          : guestAccess ? h('button', { class: 'btn ghost', type: 'button', onclick: startGuest }, 'Try it as a guest') : h('span', {}),
        h('button', { class: 'btn', type: 'submit' }, 'Email me a code')),
      guestAccess && !state.guest ? h('p', { class: 'hint' }, 'No account needed as a guest: you get a sample list to play with, cleared after a week.') : null,
    ], async () => { email = box.value.trim(); await api('/auth/request-code', { method: 'POST', body: { email } }); askCode(); });
    box.focus();
  };
  dlg.showModal();
  askEmail();
  // Offer guest access when the site has it turned on.
  if (!state.guest) api('/session').then((s) => { if (s.guestAccess && dlg.open && !email) { guestAccess = true; email = dlg.querySelector('input')?.value || ''; askEmail(); } }).catch(() => {});
}
$('signin').addEventListener('cancel', (e) => e.preventDefault());

// ---------- jobs & notices ---------------------------------------------------
const busy = new Set();
function notice(text, ok = true, spinning = false) {
  const el = h('div', { class: `job ${spinning ? '' : ok ? 'ok' : 'bad'}` });
  const label = h('span', {}, text);
  el.append(spinning ? h('i', { class: 'spin' }) : '', label);
  if (!spinning) el.append(h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: () => el.remove() }, '×'));
  $('jobs').prepend(el);
  if (!spinning && ok) setTimeout(() => el.remove(), 9000);
  return { el, label };
}
async function track(job, key) {
  const n = notice(job.progress || job.label, true, true);
  try {
    while (job.status === 'running') {
      await new Promise((r) => setTimeout(r, 1500));
      job = (await api(`/jobs/${job.id}`)).job;
      n.label.textContent = job.progress || job.label;
    }
    n.el.remove();
    notice(job.message || 'Done.', job.ok);
  } catch (err) { n.el.remove(); notice(err.message, false); }
  busy.delete(key);
  await load();
}
async function runJob(path, key, body) {
  if (busy.has(key)) return;
  busy.add(key); render();
  try { track((await api(path, { method: 'POST', body: body || {} })).job, key); }
  catch (err) { busy.delete(key); notice(err.message, false); render(); }
}
const discover = () => runJob('/discover', 'discover');
function ingest(input) {
  ui.tab = 'want';
  runJob('/ingest', `ingest-${Date.now()}`, { input });
}

// ---------- wiring -----------------------------------------------------------
let lastSeen = '';
let researchTimer;
async function load() {
  const data = await api('/state');
  Object.assign(state, { settings: data.settings, restaurants: data.restaurants, ai: data.ai, email: data.email, guest: Boolean(data.guest), importResearch: data.importResearch, bulkLookup: Boolean(data.bulkLookup), mapboxToken: data.mapboxToken || null });
  // Skip the redraw when nothing changed, so background checks don't make the list flicker.
  const seen = JSON.stringify([data.settings, data.restaurants, data.ai, data.guest]);
  if (seen !== lastSeen) { lastSeen = seen; render(); onListChange?.(); }
  // While details are still being researched, check back every few seconds.
  clearTimeout(researchTimer);
  if (data.restaurants.some((r) => r.researching)) researchTimer = setTimeout(() => load().catch(() => {}), 2500);
  return data;
}

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const box = $('addInput');
  const v = box.value.trim();
  if (!v) return box.focus();
  box.value = ''; box.style.height = '';
  ingest(v);
});
$('addInput').addEventListener('input', (e) => { e.target.style.height = 'auto'; e.target.style.height = `${e.target.scrollHeight}px`; });
$('addInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('addForm').requestSubmit(); } });
$('locBtn').addEventListener('click', openSettings);
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { ui.tab = b.dataset.tab; saveUi(); render(); }));
$('sort').addEventListener('change', (e) => { ui.sort = e.target.value; saveUi(); render(); });
$('search').addEventListener('input', (e) => { ui.q = e.target.value; render(); });
document.querySelectorAll('#priceChips button').forEach((b) => b.addEventListener('click', () => {
  const p = Number(b.dataset.p);
  ui.prices.has(p) ? ui.prices.delete(p) : ui.prices.add(p);
  render();
}));
document.querySelectorAll('dialog:not(#signin)').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));

// A link ending in ?guest drops visitors straight into guest mode.
if (new URLSearchParams(location.search).has('guest')) {
  const s = await api('/session').catch(() => ({}));
  if (s.guestAccess && !s.email && !s.guest) await api('/auth/guest', { method: 'POST', body: {} }).catch(() => {});
  history.replaceState(null, '', '/');
}
const first = await load().catch(() => null);
if (first) boot(first);

function boot(first) {
first.jobs.forEach((j) => track(j, `job-${j.id}`));

// Shared into the app (Android share sheet, bookmarklet, or a ?url= link).
const params = new URLSearchParams(location.search);
const shared = [params.get('url'), params.get('text'), params.get('title')].filter(Boolean);
if (shared.length) {
  history.replaceState(null, '', '/');
  const hasUrl = shared.find((x) => /https?:\/\//.test(x));
  ingest(hasUrl ? [...new Set(shared)].filter((x) => x === hasUrl || !hasUrl.includes(x)).slice(0, 2).join('\n') : shared.join('\n'));
} else if (!state.settings.locationLabel && !state.restaurants.length) {
  openSettings();
}
}
