// Buckets — browser client.

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const NAMES = { square: 'Square', triangle: 'Triangle', circle: 'Circle' };

// ---- Fit the 600x800 stage to the screen ----------------------------------
// On tall phones the stage grows taller than 800 so it fills the screen, and each
// screen's content is centred in it (the coin bar and badge stay at the top).
let extraHeight = 0;
function fit() {
  const s = Math.min(innerWidth / 600, innerHeight / 800);
  const stage = $('#stage');
  extraHeight = Math.max(0, innerHeight / s - 800);
  stage.style.height = 800 + extraHeight + 'px';
  stage.style.setProperty('--shift', extraHeight / 2 + 'px');
  stage.style.transform = `translateX(-50%) scale(${s})`;
}
addEventListener('resize', fit);
fit();

// ---- Cut the three player icons out of assets/player_icons.png ------------
// Each icon: its box in the sheet, and the areas inside that box that belong
// to other icons (the triangle's box overlaps the other two).
const ICON_BOXES = {
  square:   { x: 0,  y: 0,  w: 17, h: 17 },
  circle:   { x: 30, y: 0,  w: 18, h: 18 },
  triangle: { x: 15, y: 14, w: 18, h: 18, skip: (x, y) => (x < 17 && y < 17) || (x >= 30 && y < 18) },
};
const iconUrl = {};
const sheet = new Image();
sheet.onload = () => {
  for (const [name, b] of Object.entries(ICON_BOXES)) {
    const c = document.createElement('canvas');
    c.width = b.w; c.height = b.h;
    const g = c.getContext('2d');
    g.drawImage(sheet, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
    if (b.skip) {
      const d = g.getImageData(0, 0, b.w, b.h);
      for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
        if (b.skip(b.x + x, b.y + y)) d.data[(y * b.w + x) * 4 + 3] = 0;
      }
      g.putImageData(d, 0, 0);
    }
    iconUrl[name] = c.toDataURL();
  }
  render();
};
sheet.src = '/assets/player_icons.png';

function icon(symbol, cls = '') {
  const el = document.createElement('span');
  el.className = 'icon ' + cls;
  if (iconUrl[symbol]) el.style.backgroundImage = `url(${iconUrl[symbol]})`;
  el.title = NAMES[symbol] || '';
  return el;
}

// ---- Connection -----------------------------------------------------------
// One id per browser tab, so a reload rejoins the same seat.
let myId = sessionStorage.getItem('buckets-id');
if (!myId) {
  myId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  sessionStorage.setItem('buckets-id', myId);
}

let ws = null;
let state = null;
let connected = false;
let myRoom = sessionStorage.getItem('buckets-room');  // room to rejoin after a reload
let homeError = '';

function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws.onopen = () => {
    connected = true;
    if (myRoom) send({ type: 'join', id: myId, code: myRoom });
    render();
  };
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'error') return onError(msg);
    if (msg.type === 'state') onState(msg);
  };
  ws.onclose = () => { connected = false; render(); setTimeout(connect, 1000); };
}
function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

function setRoom(code) {
  myRoom = code;
  if (code) sessionStorage.setItem('buckets-room', code);
  else sessionStorage.removeItem('buckets-room');
}

function onError(msg) {
  // couldn't (re)join: back to the home screen with the reason
  if (!state || msg.code === myRoom) { state = null; setRoom(null); }
  homeError = msg.message;
  render();
}

// ---- Local UI state -------------------------------------------------------
let sel = 0;                       // selected bucket
let betAmount = 1;                 // coins to put in, changed with the -1/+1/-5/+5 buttons
let seen = JSON.parse(sessionStorage.getItem('buckets-seen') || 'null') || { room: null, seq: 0 };
let lastPhaseKey = '';

function onState(s) {
  if (!state || state.room !== s.room) resetRoundUI();   // new room: its round numbers start over
  state = s;
  setRoom(s.room);
  homeError = '';
  // first state in a room: don't replay results from before we arrived
  if (seen.room !== s.room) markSeen(s.results ? s.results.seq : 0);
  if (upgradeShown < 0) upgradeShown = seen.seq;
  if (dragonShown < 0) dragonShown = seen.seq;
  const key = s.room + ':' + s.phase + ':' + (s.results ? s.results.seq : 0);
  if (key !== lastPhaseKey) {      // new phase: reset bucket selection / input
    lastPhaseKey = key;
    sel = 0;
    if (s.phase === 'collecting') {
      // start on the bucket you put your coins in, unless you can't pick it this round
      const mine = s.myBet ? s.myBet.bucket : null;
      if (mine != null && mine !== s.blocked) sel = mine;
      else if (s.blocked === 0) sel = 1;
    }
    if (s.phase === 'betting') betAmount = Math.min(1, s.coins);
  }
  render();
}

function markSeen(seq) {
  seen = { room: state.room, seq };
  sessionStorage.setItem('buckets-seen', JSON.stringify(seen));
}

// ---- Rendering ------------------------------------------------------------
function show(id) {
  for (const sc of $$('.screen')) sc.classList.toggle('hidden', sc.id !== id);
}

function render() {
  const badge = $('#badge');
  const notice = $('#notice');
  notice.classList.add('hidden');

  if (!connected) {
    notice.textContent = 'Connecting…';
    notice.classList.remove('hidden');
  }

  if (!state) {
    badge.classList.add('hidden');
    show('screen-home');
    $('#home-error').textContent = homeError;
    $('#create').disabled = $('#join').disabled = !connected || !!myRoom;
    return;
  }

  badge.classList.remove('hidden');
  $('#topbar').classList.add('hidden');
  $('#badge-icon').replaceWith(Object.assign(icon(state.symbol, 'big'), { id: 'badge-icon' }));

  if (connected) {
    const gone = state.players.filter(p => p.present && !p.connected);
    if (state.phase !== 'lobby' && gone.length) {
      notice.textContent = `Waiting for ${gone.map(p => NAMES[p.symbol]).join(', ')} to reconnect…`;
      notice.classList.remove('hidden');
    }
  }

  const r = state.results;
  if (r && r.seq > seen.seq) return r.seq > revealed ? renderReveal() : renderResults();
  if (r && r.seq > upgradeShown && (r.upgraded || []).length && !r.winners.length) return renderUpgrade();
  if (r && r.seq > dragonShown && r.dragonSpawned && !r.winners.length) return renderDragon();
  if (state.phase === 'lobby') return renderLobby();
  renderPlay();
}

// Everyone's coins along the top. Others show what they had at the start of the
// round (so bets stay secret); you see your own coins as they are now.
function renderTopbar(coinsOf) {
  $('#badge').classList.add('hidden');
  const bar = $('#topbar');
  bar.classList.remove('hidden');
  bar.replaceChildren(...state.players.map((p, i) => {
    const item = document.createElement('div');
    item.className = 'tb-item' + (i === state.seat ? ' me' : '');
    const coin = document.createElement('img');
    coin.src = '/assets/point.png';
    item.append(icon(p.symbol), String(coinsOf(i)), coin);
    return item;
  }));
}

function coinSprite() {
  const img = document.createElement('img');
  img.src = '/assets/point.png';
  img.className = 'inline-coin';
  img.alt = 'coins';
  return img;
}

// Bucket types: 0 normal, 1 silver, 2 golden.
const BUCKET_SPRITES = ['/assets/bucket.png', '/assets/silver_bucket.png', '/assets/golden_bucket.png'];
const tiersNow = () => (state && state.tiers) || [0, 0, 0];

// Show each big bucket as its type, with its bonus ("+3") when it has one.
// Buckets listed in `pop` bounce as they change (an upgrade).
function setBucketTiers(tiers, pop = []) {
  const bonus = (state && state.tierBonus) || [0, 3, 5];
  for (const b of $$('.bucket')) {
    const k = Number(b.dataset.b);
    const img = b.querySelector('img');
    const src = BUCKET_SPRITES[tiers[k] || 0];
    if (img.getAttribute('src') !== src) {
      img.setAttribute('src', src);
      if (pop.includes(k)) {
        b.querySelector('.art').animate(
          [{ transform: 'scale(1)' }, { transform: 'scale(1.25)' }, { transform: 'scale(.95)' }, { transform: 'scale(1)' }],
          { duration: 600, easing: 'ease-out' }
        );
      }
    }
    const tag = b.querySelector('.bonus');
    tag.textContent = bonus[tiers[k] || 0] ? `+${bonus[tiers[k]]}` : '';
    tag.classList.toggle('hidden', !bonus[tiers[k] || 0]);
  }
}

// A small bucket with its number on it, used in text instead of "bucket 2".
function miniBucket(b, tiers = tiersNow()) {
  const el = document.createElement('span');
  el.className = 'mini-bucket';
  const img = document.createElement('img');
  img.src = BUCKET_SPRITES[tiers[b] || 0];
  img.alt = `bucket ${b + 1}`;
  const n = document.createElement('span');
  n.textContent = b + 1;
  el.append(img, n);
  return el;
}

// "You put 3 (coin) in (bucket 2)"
function youPutNodes(bet, tiers) {
  if (!bet) return [];
  return [`You put ${bet.amount} `, coinSprite(), ' in ', miniBucket(bet.bucket, tiers)];
}

function renderLobby() {
  show('screen-lobby');
  $('#lobby-code').textContent = state.room;
  const n = state.players.filter(p => p.present).length;
  $('#lobby-text').textContent = `Waiting for players… ${n}/3`;
  $('#lobby-players').replaceChildren(...state.players.map((p, i) => {
    const slot = document.createElement('div');
    slot.className = 'slot';
    slot.append(icon(p.symbol, p.present ? '' : 'empty'));
    const tag = document.createElement('div');
    tag.className = 'slot-tag';
    if (i === state.seat) tag.textContent = 'you';
    else if (p.bot) tag.textContent = state.isHost ? 'bot ✕' : 'bot';
    slot.append(tag);
    if (p.bot && state.isHost) {          // the host can tap a bot to remove it
      slot.classList.add('removable');
      slot.onclick = () => send({ type: 'removeBot', seat: i });
    }
    return slot;
  }));
  $('#add-bot').classList.toggle('hidden', !state.isHost || n >= 3);
  $('#lobby-hint').textContent = state.isHost
    ? 'Share the code, or fill empty seats with bots'
    : 'Share the code with a friend';
}

// Show the dragon: waiting in the corner (k = null) or flying to / sitting on bucket k.
function setDragon(present, k = null) {
  const d = $('#dragon');
  d.classList.toggle('hidden', !present);
  d.classList.toggle('landed', k != null);
  d.style.left = k != null ? [150, 300, 450][k] - 47 + 'px' : '';
}

function renderPlay() {
  show('screen-play');
  setDragon(!!state.dragonOn);
  setBucketTiers(tiersNow());
  renderTopbar(i => (i === state.seat ? state.coins : state.players[i].coins));
  for (const b of $$('.bucket')) b.classList.remove('shake');
  for (const a of $$('.amount')) { a.replaceChildren(); delete a.dataset.seq; }
  const youPut = $('#you-put');
  youPut.replaceChildren(...youPutNodes(state.myBet));
  youPut.classList.toggle('hidden', state.phase !== 'collecting');
  const betting = state.phase === 'betting';
  const myTurn = state.phase === 'collecting' && state.current === state.seat;
  const placed = betting && !!state.myBet;
  const canChoose = (betting && !placed) || myTurn;

  // bucket selection
  for (const b of $$('.bucket')) {
    const k = Number(b.dataset.b);
    b.classList.toggle('sel', canChoose && k === sel);
    b.classList.toggle('blocked', state.phase === 'collecting' && k === state.blocked);
  }

  // who collects from which bucket (public during the collect phase)
  for (const p of $$('.picks')) {
    const b = Number(p.dataset.b);
    const icons = state.phase === 'collecting'
      ? state.players.filter((_, i) => state.picks[i] === b).map(pl => icon(pl.symbol))
      : [];
    if (betting && state.blocked === b) {   // remind you which bucket you can't collect from next
      const tag = document.createElement('span');
      tag.className = 'last-picked';
      tag.textContent = 'last picked';
      icons.push(tag);
    }
    p.replaceChildren(...icons);
  }

  const status = $('#status');
  status.classList.remove('warn');
  $('#put').classList.remove('over');
  const put = $('#put');
  const action = $('#action');

  if (betting) {
    put.classList.toggle('hidden', placed);
    betAmount = Math.max(0, Math.min(betAmount, state.coins));
    $('#amount').textContent = betAmount;
    $('#have').textContent = state.coins;
    for (const b of $$('.step')) {
      const d = Number(b.dataset.step);
      b.classList.toggle('hidden', placed);
      b.disabled = d < 0 ? betAmount <= 0 : betAmount >= state.coins;
    }
    action.textContent = 'Place';
    action.disabled = placed;
    if (placed) {
      const waiting = state.players.filter((_, i) => !state.betDone[i]);
      status.replaceChildren(
        ...youPutNodes(state.myBet), '. Waiting for ',
        ...waiting.map(p => icon(p.symbol))
      );
    } else {
      // warn when your coins alone (plus the bucket's bonus) are more than it can hold
      const tier = tiersNow()[sel] || 0;
      const cap = (state.tierCapacity || [10, 15, 20])[tier];
      const bonus = (state.tierBonus || [0, 3, 5])[tier];
      const over = betAmount + bonus > cap;
      status.classList.toggle('warn', over);
      $('#put').classList.toggle('over', over);
      status.replaceChildren(...(over
        ? ['\u26a0', miniBucket(sel), `only holds ${cap}`, coinSprite(), bonus ? `(+${bonus} bonus) \u2014 extra coins will spill` : '\u2014 extra coins will spill']
        : ['Tap a bucket, then choose how much to put in it']));
    }
  } else {
    put.classList.add('hidden');
    for (const b of $$('.step')) b.classList.add('hidden');
    action.textContent = 'Pick';
    action.disabled = !myTurn;
    if (myTurn) {
      status.replaceChildren(...(state.blocked != null
        ? ['Your turn — tap any bucket but', miniBucket(state.blocked), 'to pick']
        : ['Your turn — tap a bucket to pick']));
    } else if (state.picks[state.seat] != null) {
      status.replaceChildren('Waiting for ', icon(state.players[state.current].symbol), ' to pick…');
    } else {
      const ahead = state.order.indexOf(state.seat) - state.order.indexOf(state.current);
      status.replaceChildren(
        'Waiting for ', icon(state.players[state.current].symbol),
        ahead === 1 ? ' — you\'re next' : ' — you\'re last'
      );
    }
  }
}

// After the last pick: show everyone's choice with the buckets shaking, then the leaderboard.
let revealed = 0;       // results seq whose reveal has finished
let revealTimer = null;
// shake, then spill (if a bucket overflowed), then dragon (if it has a bucket to rob), then amounts
let revealStage = { seq: 0, spill: false, dragon: false, amounts: false };
const SPILL_MS = 1900;
const DRAGON_MS = 1300;   // flight to the bucket plus a short pause
let chompSeq = 0;         // results seq whose chomp has played
const SHAKE_MS = 2000;

// The yellow button turns into "Continue" once the amounts are showing.
function inRevealAmounts() {
  const r = state && state.results;
  return !!r && r.seq > seen.seq && r.seq > revealed && revealStage.seq === r.seq && revealStage.amounts;
}

function renderReveal() {
  const r = state.results;
  show('screen-play');
  renderTopbar(i => (i === state.seat ? r.before[i] - r.spent[i] : r.before[i]));
  if (revealStage.seq !== r.seq) revealStage = { seq: r.seq, spill: false, dragon: false, amounts: false };
  const showAmounts = revealStage.amounts;
  const dragonFlying = revealStage.dragon && !showAmounts;
  const spilling = revealStage.spill && !revealStage.dragon && !showAmounts;
  const spill = r.spill || [0, 0, 0];
  const roundTiers = r.tiers || [0, 0, 0];
  setBucketTiers(roundTiers);   // upgrades are shown on their own screen after the leaderboard
  setDragon(!!r.dragonActive, revealStage.dragon ? r.dragon : null);
  if (showAmounts && r.dragon != null && chompSeq !== r.seq) {   // it has landed: chomp
    chompSeq = r.seq;
    $('#dragon').animate([
      { transform: 'translateY(0) scale(1)' }, { transform: 'translateY(18px) scale(1.2)' },
      { transform: 'translateY(0) scale(1)' }, { transform: 'translateY(18px) scale(1.2)' },
      { transform: 'translateY(0) scale(1)' },
    ], { duration: 900, easing: 'ease-in-out' });
  }
  for (const b of $$('.bucket')) {
    b.classList.remove('sel', 'blocked');
    b.classList.toggle('shake', !showAmounts && !spilling && !dragonFlying);
  }
  for (const a of $$('.amount')) {
    const n = r.amounts[Number(a.dataset.b)];
    if (spilling) {
      const lost = spill[Number(a.dataset.b)];
      if (lost > 0 && a.dataset.seq !== 'spill' + r.seq) {     // "-4 (coin)" for chosen buckets
        a.dataset.seq = 'spill' + r.seq;
        const coin = document.createElement('img');
        coin.src = '/assets/point.png';
        a.classList.add('lost');
        a.classList.remove('eaten');
        a.replaceChildren(`−${lost}`, coin);
        a.animate([{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 400, delay: 300, fill: 'backwards' });
      } else if (!(lost > 0)) a.replaceChildren();
      continue;
    }
    a.classList.remove('lost');
    if (!showAmounts || n == null) { a.replaceChildren(); continue; }   // not chosen: nothing shown
    if (a.dataset.seq === String(r.seq)) continue;                      // already showing
    a.dataset.seq = r.seq;
    const coin = document.createElement('img');
    coin.src = '/assets/point.png';
    const x2 = document.createElement('span');
    x2.className = 'x2';
    x2.textContent = '×2';
    a.replaceChildren(String(n), coin, x2);
    const eaten = Number(a.dataset.b) === r.dragon;   // the dragon took this bucket
    a.classList.toggle('eaten', eaten);
    a.animate([{ transform: 'scale(.3)', opacity: 0 }, { transform: 'scale(1.15)', opacity: 1, offset: .7 }, { transform: 'scale(1)' }],
      { duration: 350, delay: Number(a.dataset.b) * 120, easing: 'ease-out', fill: 'backwards' });
  }
  for (const p of $$('.picks')) {
    const b = Number(p.dataset.b);
    p.replaceChildren(...state.players.filter((_, i) => r.picks[i] === b).map(pl => icon(pl.symbol)));
  }
  $('#put').classList.add('hidden');
  for (const b of $$('.step')) b.classList.add('hidden');
  $('#status').classList.remove('warn');
  $('#status').replaceChildren(showAmounts || dragonFlying ? '' : spilling ? 'Overflow!' : 'Everyone has chosen!');
  if (spilling && spilledSeq !== r.seq) {          // coins pour out of the overfull buckets
    spilledSeq = r.seq;
    spill.forEach((lost, k) => { if (lost) spillCoins(k, lost > 0 ? lost : 5, (r.tierCapacity || state.tierCapacity || [10, 15, 20])[roundTiers[k]]); });
  }
  $('#you-put').replaceChildren(...youPutNodes(r.myBet, roundTiers));
  $('#you-put').classList.remove('hidden');
  $('#action').textContent = showAmounts ? 'Continue' : 'Pick';
  $('#action').disabled = !showAmounts;

  if (!revealTimer && !showAmounts) {
    const seq = r.seq;
    const overflowed = spill.some(Boolean);
    const robbed = r.dragon != null;
    revealTimer = setTimeout(() => {   // on to the next stage that applies
      revealTimer = null;
      if (overflowed && !revealStage.spill) revealStage = { seq, spill: true, dragon: false, amounts: false };
      else if (robbed && !revealStage.dragon) revealStage = { seq, spill: overflowed, dragon: true, amounts: false };
      else revealStage = { seq, spill: overflowed, dragon: robbed, amounts: true };
      render();
    }, revealStage.dragon ? DRAGON_MS : revealStage.spill ? SPILL_MS : SHAKE_MS);
  }
}

let animatedSeq = 0;
let stackAnim = null;

// Overflow: coins jump out of bucket k's mouth, fall past it and fade into the void.
// A small "max N" shows the bucket's capacity while it happens.
let spilledSeq = 0;
function spillCoins(k, count, capacity) {
  const fx = $('#fx');
  const cx = [150, 300, 450][k], mouthY = 198 + extraHeight / 2;
  const n = Math.min(count, 10);
  for (let i = 0; i < n; i++) {
    const img = document.createElement('img');
    img.src = '/assets/point.png';
    fx.appendChild(img);
    const side = i % 2 ? 1 : -1;
    const x0 = cx - 23 + (Math.random() - 0.5) * 30, y0 = mouthY - 23;
    const x1 = x0 + side * (30 + Math.random() * 30), y1 = y0 - 40 - Math.random() * 30;
    const x2 = x1 + side * (30 + Math.random() * 50), y2 = y0 + 230 + Math.random() * 60;
    const anim = img.animate([
      { transform: `translate(${x0}px, ${y0}px) scale(.6) rotate(0)`, opacity: 1 },
      { transform: `translate(${x1}px, ${y1}px) scale(.75) rotate(${side * 90}deg)`, opacity: 1, offset: .3 },
      { transform: `translate(${x2}px, ${y2}px) scale(.55) rotate(${side * 300}deg)`, opacity: 0 },
    ], { duration: 1100, delay: i * 110, easing: 'cubic-bezier(.3,0,.7,1)', fill: 'backwards' });
    anim.onfinish = () => img.remove();
  }
  const art = $(`.bucket[data-b="${k}"] .art`);
  art.animate([                                  // the bucket tips as it overflows
    { transform: 'rotate(0)' }, { transform: 'rotate(-7deg)' }, { transform: 'rotate(6deg)' },
    { transform: 'rotate(-4deg)' }, { transform: 'rotate(0)' },
  ], { duration: 900 + n * 110, easing: 'ease-in-out' });
  const cap = document.createElement('div');      // "max 10"
  cap.className = 'cap-tag';
  cap.textContent = `max ${capacity}`;
  cap.style.left = cx - 50 + 'px';
  cap.style.top = 122 + extraHeight / 2 + 'px';
  fx.appendChild(cap);
  cap.animate([{ opacity: 0 }, { opacity: 1, offset: .15 }, { opacity: 1, offset: .8 }, { opacity: 0 }],
    { duration: SPILL_MS, fill: 'forwards' }).onfinish = () => cap.remove();
}

// ---- Dragon intro: shown once, after the round in which someone reached 20 ---
let dragonShown = -1;        // results seq whose dragon intro was dismissed
let dragonIntroSeq = 0;      // results seq whose intro animation has started
let dragonTimer = null;

function renderDragon() {
  const r = state.results;
  show('screen-dragon');
  if (dragonIntroSeq !== r.seq) {
    dragonIntroSeq = r.seq;
    $('#dragon-continue').disabled = true;
    $('#dragon-big').animate([                       // swoops down and lands
      { transform: 'translate(260px, -260px) scale(.2) rotate(25deg)', opacity: 0 },
      { transform: 'translate(-30px, 20px) scale(1.1) rotate(-8deg)', opacity: 1, offset: .7 },
      { transform: 'translate(0, 0) scale(1) rotate(0)' },
    ], { duration: 1100, easing: 'ease-out' });
    $('#dragon-text').animate([{ opacity: 0 }, { opacity: 0, offset: .6 }, { opacity: 1 }], { duration: 1600 });
    clearTimeout(dragonTimer);
    dragonTimer = setTimeout(() => { $('#dragon-continue').disabled = false; }, 1300);
  }
}

// ---- Upgrade screen: the bucket shakes, then turns into its new type ------
const TIER_NAMES = ['normal', 'silver', 'golden'];
let upgradeShown = -1;                    // results seq whose upgrade screen was dismissed
let upgradeAnim = { seq: 0, done: false };
let upgradeTimer = null;
const UPGRADE_SHAKE_MS = 1800;

function renderUpgrade() {
  const r = state.results;
  show('screen-upgrade');
  if (upgradeAnim.seq !== r.seq) {
    upgradeAnim = { seq: r.seq, done: false };
    clearTimeout(upgradeTimer);
    const big = r.upgraded.length === 1;
    $('#up-row').replaceChildren(...r.upgraded.map(k => {
      const art = document.createElement('div');
      art.className = 'up-art shake' + (big ? ' big' : '');
      art.dataset.b = k;
      const img = document.createElement('img');
      img.src = BUCKET_SPRITES[r.tiers[k]];          // what it was this round
      const n = document.createElement('span');
      n.className = 'num';
      n.textContent = k + 1;
      art.append(img, n);
      return art;
    }));
    $('#up-text').replaceChildren();
    upgradeTimer = setTimeout(() => {
      upgradeTimer = null;
      const bonus = state.tierBonus || [0, 3, 5];
      for (const art of $$('#up-row .up-art')) {
        const k = Number(art.dataset.b);
        art.classList.remove('shake');
        art.querySelector('img').src = BUCKET_SPRITES[r.newTiers[k]];   // what it is now
        art.animate([
          { transform: 'scale(1)', filter: 'brightness(1)' },
          { transform: 'scale(1.3)', filter: 'brightness(2.2)', offset: .35 },
          { transform: 'scale(.95)', filter: 'brightness(1)', offset: .75 },
          { transform: 'scale(1)' },
        ], { duration: 700, easing: 'ease-out' });
      }
      $('#up-text').replaceChildren(...r.upgraded.map(k => {
        const line = document.createElement('div');
        const t = r.newTiers[k];
        const cap = state.tierCapacity || [10, 15, 20];
        line.append(miniBucket(k, r.newTiers), `is now ${TIER_NAMES[t]}! Holds ${cap[t]}`, coinSprite(), `· +${bonus[t]}`, coinSprite(), 'every round');
        return line;
      }));
      upgradeAnim.done = true;
      render();
    }, UPGRADE_SHAKE_MS);
  }
  $('#up-continue').disabled = !upgradeAnim.done;
}

// Forget which rounds were revealed / animated. Round numbers restart in every room,
// so without this a second room in the same tab would skip its reveals.
function resetRoundUI() {
  revealed = 0;
  upgradeShown = -1;
  dragonShown = -1;
  dragonIntroSeq = 0;
  clearTimeout(dragonTimer);
  upgradeAnim = { seq: 0, done: false };
  clearTimeout(upgradeTimer);
  upgradeTimer = null;
  animatedSeq = 0;
  revealStage = { seq: 0, spill: false, dragon: false, amounts: false };
  chompSeq = 0;
  clearTimeout(revealTimer);
  revealTimer = null;
  clearTimeout(stackAnim);
  stackAnim = null;
}

function renderResults() {
  show('screen-results');
  const r = state.results;
  const BASE = 537, COIN = 46;
  const max = Math.max(r.winCoins, ...r.coins, ...r.before);
  const step = Math.min(14, (BASE - 50 - COIN) / Math.max(1, max - 1)); // keep tall stacks on screen
  const lineY = BASE - (COIN + step * (r.winCoins - 1));
  $('#win-line').style.top = lineY + 'px';
  $('#win-label').style.top = (lineY - 14) + 'px';

  const centers = [147, 285, 422];
  const draw = values => {
    const nodes = [];
    values.forEach((n, i) => {
      const sym = state.players[i].symbol;
      const height = n > 0 ? COIN + step * (n - 1) : 0;
      const stack = document.createElement('div');
      stack.className = 'stack';
      stack.style.left = centers[i] - COIN / 2 + 'px';
      stack.style.top = BASE - height + 'px';
      stack.style.height = height + 'px';
      for (let k = 0; k < n; k++) {   // bottom coin first, so upper coins draw on top
        const img = document.createElement('img');
        img.src = '/assets/point.png';
        img.style.top = height - COIN - k * step + 'px';
        stack.appendChild(img);
      }
      const ic = icon(sym);
      ic.style.top = -42 + 'px';
      stack.appendChild(ic);
      nodes.push(stack);

      const count = document.createElement('div');
      count.className = 'count';
      count.style.left = centers[i] - 50 + 'px';
      count.textContent = n;
      nodes.push(count);

      const gain = document.createElement('div');
      gain.className = 'gain';
      gain.style.left = centers[i] - 80 + 'px';
      gain.textContent = r.spent[i] == null ? '' : `you put ${r.spent[i]}, got ${r.gains[i]}`;
      nodes.push(gain);
    });
    $('#stacks').replaceChildren(...nodes);
  };

  // Stacks grow / shrink from the start of the round to the new totals (once per round).
  if (animatedSeq !== r.seq) {
    animatedSeq = r.seq;
    clearTimeout(stackAnim);
    const from = r.before, to = r.coins;
    const DELAY = 250, DURATION = 1300;
    const t0 = performance.now();
    let last = '';
    draw(from);
    const tick = () => {
      const now = performance.now();
      const t = Math.min(1, Math.max(0, (now - t0 - DELAY) / DURATION));
      const e = 1 - Math.pow(1 - t, 3);                        // ease out
      const vals = from.map((a, i) => Math.round(a + (to[i] - a) * e));
      const key = vals.join();
      if (key !== last) { last = key; draw(vals); }
      stackAnim = t < 1 ? setTimeout(tick, 30) : null;
    };
    stackAnim = setTimeout(tick, 30);
  } else if (!stackAnim) {
    draw(r.coins);
  }

  const title = $('#win-title');
  if (r.winners.length) {
    const me = r.winners.includes(state.seat);
    title.replaceChildren(
      ...r.winners.map(i => icon(state.players[i].symbol, 'big')),
      me ? (r.winners.length > 1 ? ' You tied for the win!' : ' You win!') : ' wins!'
    );
    title.classList.remove('hidden');
    $('#continue').textContent = 'Play again';
  } else {
    title.classList.add('hidden');
    $('#continue').textContent = 'Continue';
  }
}

// ---- Input ----------------------------------------------------------------
function canChooseNow() {
  if (!state) return false;
  if (state.phase === 'betting') return !state.myBet;
  return state.phase === 'collecting' && state.current === state.seat;
}
function isBlocked(b) {
  return state.phase === 'collecting' && b === state.blocked;
}
function pick(b) {
  if (!canChooseNow() || isBlocked(b)) return;
  sel = b;
  render();
}
for (const b of $$('.bucket')) b.onclick = () => pick(Number(b.dataset.b));

for (const b of $$('.step')) b.onclick = () => {
  if (!state || state.phase !== 'betting' || state.myBet) return;
  betAmount = Math.max(0, Math.min(state.coins, betAmount + Number(b.dataset.step)));
  render();
};

$('#action').onclick = () => {
  if (!state) return;
  if (inRevealAmounts()) {          // after the reveal: on to the leaderboard
    revealed = state.results.seq;
    render();
    return;
  }
  if (state.phase === 'betting' && !state.myBet) {
    const amount = betAmount;
    if (amount < 0 || amount > state.coins) { flash($('#put')); return; }
    send({ type: 'bet', bucket: sel, amount });
    flyCoins(amount, sel);
  } else if (state.phase === 'collecting' && state.current === state.seat && !isBlocked(sel)) {
    send({ type: 'collect', bucket: sel });
  }
};

$('#dragon-continue').onclick = () => {
  if (state && state.results) dragonShown = state.results.seq;
  render();
};

$('#up-continue').onclick = () => {
  if (state && state.results) upgradeShown = state.results.seq;
  render();
};

$('#continue').onclick = () => {
  if (state && state.results) markSeen(state.results.seq);
  render();
};

// Coins fly from the "Put" box into the chosen bucket.
function flyCoins(amount, bucket) {
  const fx = $('#fx');
  // start at the coin in the pink box (measured, since the box's text width varies)
  const coinBox = $('#put .coin').getBoundingClientRect();
  const stageBox = $('#stage').getBoundingClientRect();
  const k = 600 / stageBox.width;   // screen pixels -> stage pixels
  const from = {
    x: (coinBox.left + coinBox.width / 2 - stageBox.left) * k - 23,
    y: (coinBox.top + coinBox.height / 2 - stageBox.top) * k - 23 - extraHeight / 2,
  };
  const to = { x: [150, 300, 450][bucket] - 23, y: 198 - 23 };   // the bucket's mouth
  from.y += extraHeight / 2;   // screens are shifted down on tall phones
  to.y += extraHeight / 2;
  const count = Math.min(amount, 12);
  for (let k = 0; k < count; k++) {
    const img = document.createElement('img');
    img.src = '/assets/point.png';
    fx.appendChild(img);
    const midX = (from.x + to.x) / 2 + (Math.random() - 0.5) * 40;
    const anim = img.animate([
      { transform: `translate(${from.x}px, ${from.y}px) scale(1)`, opacity: 1 },
      { transform: `translate(${midX}px, ${to.y - 55}px) scale(.85)`, opacity: 1, offset: 0.55 },
      { transform: `translate(${to.x}px, ${to.y}px) scale(.45)`, opacity: 1, offset: 0.92 },
      { transform: `translate(${to.x}px, ${to.y + 12}px) scale(.35)`, opacity: 0 },
    ], { duration: 650, delay: k * 90, easing: 'ease-in', fill: 'backwards' });
    anim.onfinish = () => img.remove();
  }
  const b = $(`.bucket[data-b="${bucket}"] .art`);
  for (let k = 0; k < count; k++) {   // the bucket bounces as each coin lands
    b.animate(
      [{ transform: 'translateY(0)' }, { transform: 'translateY(5px) scaleY(.95)' }, { transform: 'translateY(0)' }],
      { duration: 150, delay: 600 + k * 90, easing: 'ease-out' }
    );
  }
}

function flash(el) {
  el.animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(0)' }],
    { duration: 250 }
  );
}

// Home screen
$('#create').onclick = () => { homeError = ''; send({ type: 'create', id: myId }); };
$('#join').onclick = () => {
  const code = $('#code').value.trim().toUpperCase();
  if (code.length !== 4) { homeError = 'Room codes have 4 letters.'; flash($('.home-code')); return render(); }
  homeError = '';
  send({ type: 'join', id: myId, code });
};
$('#code').addEventListener('keydown', e => { if (e.key === 'Enter') $('#join').click(); });
$('#code').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); });
$('#add-bot').onclick = () => send({ type: 'addBot' });
$('#leave').onclick = () => {
  send({ type: 'leave' });
  state = null;
  setRoom(null);
  render();
};

// A shared link like http://host:3000/?room=ABCD fills in the code.
const linkCode = new URLSearchParams(location.search).get('room');
if (linkCode) $('#code').value = linkCode.toUpperCase().slice(0, 4);

render();
connect();
