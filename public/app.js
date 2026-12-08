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
    .filter((r) => r.status === ui.tab)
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

  const count = (st) => state.restaurants.filter((r) => r.status === st).length;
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

  const rows = visible();
  $('list').replaceChildren(...rows.map(card));
  const empty = $('empty');
  empty.hidden = rows.length > 0;
  if (!rows.length) {
    const filtered = ui.q || ui.prices.size;
    const copy = filtered ? ['Nothing matches', 'Clear the filters to see everything.']
      : ui.tab === 'want' ? ['Your list starts here', 'Paste an Instagram post, an article, or just a restaurant name above. I\'ll work out the place, the price, how far it is and how hard it is to get a table.']
      : ui.tab === 'been' ? ['Nowhere yet', 'When you\'ve eaten somewhere, tap “Been there” and rate it. The places you loved rise to the top here.']
      : ['No suggestions yet', state.ai ? 'Tap “Find trending spots” to scout what people are talking about near you.' : ''];
    empty.replaceChildren(h('h3', {}, copy[0]), h('p', {}, copy[1]));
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
       r.status === 'want' && h('button', { type: 'button', onclick: (e) => quick(e, r, { status: 'been' }, true) }, 'Been there')];
  return h('li', { class: 'card', tabindex: '0', onclick: () => openDetail(r.id), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) openDetail(r.id); } },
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
        h('button', { class: 'btn danger', type: 'button', onclick: async () => {
          if (!confirm(`Remove ${r.name} from your lists?`)) return;
          await api(`/restaurants/${id}`, { method: 'DELETE' });
          state.restaurants = state.restaurants.filter((x) => x.id !== id);
          dlg.close(); render();
        } }, 'Remove'),
        h('button', { class: 'btn ghost', type: 'button', onclick: async () => { await save(); runJob(`/restaurants/${id}/enrich`, 'enrich'); } },
          state.ai ? 'Refresh info' : 'Look up on map')),
      h('button', { class: 'btn', type: 'submit' }, 'Done')),
  ));
  dlg.showModal();
}

// ---------- settings sheet ---------------------------------------------------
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
      state.email || state.guest ? ' · ' : null,
      state.guest ? h('a', { href: '#', class: 'textlink', onclick: (e) => { e.preventDefault(); openSignIn(); } }, 'Sign in') : null,
      state.guest ? ' · ' : null,
      state.email || state.guest ? h('a', { href: '#', class: 'textlink', onclick: async (e) => { e.preventDefault(); await api('/auth/signout', { method: 'POST', body: {} }); location.reload(); } }, state.guest ? 'Leave guest mode' : 'Sign out') : null),
    h('div', { class: 'foot' }, h('span', {}), h('button', { class: 'btn', type: 'submit' }, 'Save')),
  ));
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
  Object.assign(state, { settings: data.settings, restaurants: data.restaurants, ai: data.ai, email: data.email, guest: Boolean(data.guest) });
  // Skip the redraw when nothing changed, so background checks don't make the list flicker.
  const seen = JSON.stringify([data.settings, data.restaurants, data.ai, data.guest]);
  if (seen !== lastSeen) { lastSeen = seen; render(); }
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
