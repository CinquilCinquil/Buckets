// Buckets — game server.
// Serves the client (public/ and assets/) and runs the game over WebSockets.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

// ---- Settings -------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const START_COINS = 1;    // coins each player starts with
const WIN_COINS = 32;     // first to reach this wins

// Bucket upgrades. Every coin a player puts in a bucket counts toward its lifetime
// total (doubling and bonus coins don't). Past SILVER_AT it becomes silver, past
// GOLD_AT golden. Upgraded buckets get bonus coins added every round, which stay in
// the bucket like any other coins until someone picks it.
const TIERS = ['normal', 'silver', 'golden'];
const SILVER_AT = 10;     // more than 10 coins put in -> silver
const GOLD_AT = 30;       // more than 30 in total (10 + 20 more) -> golden
const TIER_BONUS = [0, 3, 5];   // coins added each round: normal, silver, golden

// The dragon: once any player reaches DRAGON_AT coins it appears for the rest of the
// game. Each round it sits on a random bucket (everyone can see which) and at the end
// of the round takes every coin in that bucket, so whoever picks it gets nothing.
const DRAGON_AT = 20;
// The dragon hunt: while the dragon is alive, players can also pay coins into a shared
// hunt fund. When the fund reaches HUNT_GOAL at the end of a round, the dragon is
// killed (before it eats, so its bucket is safe that round) and never comes back this
// game. A round that falls short halves the fund (rounded down).
const HUNT_GOAL = 12;
const BUCKETS = 3;
const SYMBOLS = ['square', 'triangle', 'circle'];

// ---- Static file server ---------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};
const ROOTS = {
  '/assets/': path.join(__dirname, 'assets'),
  '/': path.join(__dirname, 'public'),
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const prefix = urlPath.startsWith('/assets/') ? '/assets/' : '/';
  const root = ROOTS[prefix];
  const file = path.normalize(path.join(root, urlPath.slice(prefix.length)));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---- Rooms ----------------------------------------------------------------
// Each room is an independent match of 3 players, joined with a short code.
const rooms = new Map();          // code -> Room
const ROOM_IDLE_MS = 2 * 60 * 1000; // a room with nobody connected is removed after this
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O, they look like 1 and 0

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

class Room {
  constructor(code) {
    this.code = code;
    // seats[i] = { id, ws, coins } ; seat index i is the player's symbol index.
    this.seats = [null, null, null];
    this.phase = 'lobby';              // 'lobby' | 'betting' | 'collecting'
    this.roundCoins = [0, 0, 0];       // coins at the start of the round (public info)
    this.bets = [null, null, null];    // { bucket, amount } — secret
    this.order = [];                   // collect order (seat indexes)
    this.turn = 0;                     // index into order
    this.picks = [null, null, null];   // bucket chosen to collect from — public
    this.buckets = [0, 0, 0];          // coins sitting in each bucket — secret, carried over
    this.lastPicks = [null, null, null]; // bucket each player collected from last round
    this.results = null;               // last round's results
    this.resultsSeq = 0;
    this.idleTimer = null;
    this.hostId = null;                // the room's creator: can add / remove bots
    this.streak = [0, 0, 0];           // rounds in a row nobody collected each bucket (public)
    this.deposited = [0, 0, 0];        // coins players have put in each bucket, ever (secret)
    this.tiers = [0, 0, 0];            // 0 normal, 1 silver, 2 golden (public)
    this.dragonOn = false;             // has the dragon appeared this game?
    this.dragonDead = false;           // was it hunted down?
    this.huntFund = 0;                 // coins raised for the hunt so far (public)
    this.dragon = null;                // bucket the dragon sits on this round (public)
    this.botTimers = new Set();
  }

  // ---- seating ----
  join(ws, id) {
    let i = this.seats.findIndex(s => s && s.id === id);
    if (i >= 0) {                                  // rejoining the same seat
      if (this.seats[i].ws && this.seats[i].ws !== ws) this.seats[i].ws.close();
      this.seats[i].ws = ws;
    } else {
      if (this.phase !== 'lobby') return 'That match has already started.';
      i = this.seats.findIndex(s => !s);
      if (i < 0) return 'That room is full.';
      this.seats[i] = { id, ws, coins: START_COINS };
    }
    if (!this.hostId) this.hostId = id;
    ws.room = this;
    ws.seat = i;
    clearTimeout(this.idleTimer);
    if (this.phase === 'lobby' && this.seats.every(Boolean)) this.startGame();
    this.broadcast();
    return null;
  }

  leave(ws) {   // explicit "Leave" — only allowed in the lobby
    const i = ws.seat;
    if (this.phase !== 'lobby' || !this.seats[i] || this.seats[i].ws !== ws) return;
    this.seats[i] = null;
    ws.room = null;
    ws.seat = null;
    this.passHost();
    this.checkEmpty();
    this.broadcast();
  }

  disconnect(ws) {
    const i = ws.seat;
    if (!this.seats[i] || this.seats[i].ws !== ws) return;
    this.seats[i].ws = null;
    if (this.phase === 'lobby') {                  // free the seat before the game starts
      this.seats[i] = null;
      this.passHost();
    }
    this.checkEmpty();
    this.broadcast();
  }

  passHost() {   // if the host left the lobby, the next human in the room becomes host
    if (this.seats.some(s => s && s.id === this.hostId)) return;
    const next = this.seats.find(s => s && !s.bot);
    this.hostId = next ? next.id : null;
  }

  checkEmpty() {   // only humans keep a room alive
    if (this.seats.some(s => s && s.ws)) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), ROOM_IDLE_MS);
  }

  close() {
    for (const t of this.botTimers) clearTimeout(t);
    this.botTimers.clear();
    rooms.delete(this.code);
  }

  // ---- bots ----
  addBot(ws) {
    if (this.phase !== 'lobby' || !this.isHost(ws)) return;
    const i = this.seats.findIndex(s => !s);
    if (i < 0) return;
    this.seats[i] = { id: 'bot-' + Math.random().toString(36).slice(2), ws: null, bot: true, coins: START_COINS };
    if (this.seats.every(Boolean)) this.startGame();
    this.broadcast();
  }

  removeBot(ws, seat) {
    const s = this.seats[seat];
    if (this.phase !== 'lobby' || !this.isHost(ws) || !s || !s.bot) return;
    this.seats[seat] = null;
    this.broadcast();
  }

  isHost(ws) {
    const s = this.seats[ws.seat];
    return !!s && s.ws === ws && s.id === this.hostId;
  }

  later(ms, fn) {   // a bot "thinks" for a moment before acting
    const t = setTimeout(() => { this.botTimers.delete(t); fn(); }, ms);
    this.botTimers.add(t);
  }

  // Called after every change: lets any bot whose move it is take it.
  driveBots() {
    this.seats.forEach((s, i) => {
      if (!s || !s.bot || s.busy) return;
      const ready = (this.phase === 'betting' && !this.bets[i]) ||
                    (this.phase === 'collecting' && this.order[this.turn] === i);
      if (!ready) return;
      s.busy = true;
      this.later(800 + Math.random() * 1400, () => {
        s.busy = false;
        if (this.phase === 'betting') this.bet(i, this.botBet(i));
        else if (this.phase === 'collecting') this.collect(i, { bucket: this.botCollect(i) });
      });
    });
  }

  // Bots only use what a human in their seat would know: their own bet, everyone's
  // coins at the start of the round, the public picks and which buckets went uncollected.
  botBet(i) {
    const coins = this.seats[i].coins;
    const amount = coins === 0 ? 0 : Math.max(1, Math.round(coins * (0.3 + Math.random() * 0.5)));
    const choices = [0, 1, 2].filter(k => k !== this.dragon);   // never feed the dragon
    let hunt = 0;
    if (this.dragon != null && coins - amount >= 2 && Math.random() < 0.5) {
      hunt = Math.max(1, Math.floor((coins - amount) * 0.3));   // chip in for the hunt
    }
    return { bucket: choices[Math.floor(Math.random() * choices.length)], amount, hunt };
  }

  botCollect(i) {
    const others = [0, 1, 2].filter(j => j !== i);
    const guessOthers = others.reduce((sum, j) => sum + this.roundCoins[j] * 0.5, 0) / BUCKETS; // per bucket
    let best = null, bestScore = -Infinity;
    for (let k = 0; k < BUCKETS; k++) {
      if (k === this.lastPicks[i]) continue;
      if (k === this.dragon) { if (best == null) best = k; continue; }   // only if nothing else
      const own = this.bets[i].bucket === k ? this.bets[i].amount : 0;
      const bonus = TIER_BONUS[this.tiers[k]] * (1 + this.streak[k]);   // public bonus coins
      const carry = this.streak[k] * guessOthers * 1.5 + bonus;          // plus left-overs
      const sharing = 1 + this.picks.filter(p => p === k).length;
      const score = ((own + guessOthers + carry) * 2) / sharing * (0.75 + Math.random() * 0.5);
      if (score > bestScore) { bestScore = score; best = k; }
    }
    return best;
  }

  // ---- game flow ----
  startGame() {
    for (const s of this.seats) s.coins = START_COINS;
    this.buckets = [0, 0, 0];
    this.lastPicks = [null, null, null];
    this.streak = [0, 0, 0];
    this.deposited = [0, 0, 0];
    this.tiers = [0, 0, 0];
    this.dragonOn = false;
    this.dragonDead = false;
    this.huntFund = 0;
    this.newRound();
  }

  newRound() {
    this.phase = 'betting';
    this.roundCoins = this.seats.map(s => s.coins);
    this.bets = [null, null, null];
    this.picks = [null, null, null];
    this.order = [];
    this.turn = 0;
    this.dragon = this.dragonOn && !this.dragonDead ? Math.floor(Math.random() * BUCKETS) : null;
  }

  startCollecting() {
    this.phase = 'collecting';
    // Richest (at the start of the round) goes first; ties are broken randomly.
    const shuffled = [0, 1, 2].sort(() => Math.random() - 0.5);
    this.order = shuffled.sort((a, b) => this.roundCoins[b] - this.roundCoins[a]);
    this.turn = 0;
  }

  resolveRound() {
    // This round's bets join whatever was left in the buckets, then every bucket doubles.
    const tiers = this.tiers.slice();   // the buckets as they were this round
    this.bets.forEach(b => {
      this.buckets[b.bucket] += b.amount;
      this.deposited[b.bucket] += b.amount;
    });
    // silver and golden buckets come with bonus coins every round
    for (let k = 0; k < BUCKETS; k++) this.buckets[k] += TIER_BONUS[tiers[k]];
    // What was in each chosen bucket before doubling (shown to everyone after the shake).
    // Buckets nobody chose stay secret.
    const amounts = this.buckets.map((n, k) => (this.picks.includes(k) ? n : null));
    this.buckets = this.buckets.map(n => n * 2);

    const dragonAt = this.dragon;   // where the dragon sat this round
    let hunt = null;
    if (dragonAt != null) {
      const contrib = this.bets.map(b => b.hunt || 0);
      const fundBefore = this.huntFund;
      const total = fundBefore + contrib.reduce((a, b) => a + b, 0);
      const killed = total >= HUNT_GOAL;
      this.huntFund = killed ? 0 : Math.floor(total / 2);
      if (killed) this.dragonDead = true;
      hunt = { contrib, fundBefore, total, goal: HUNT_GOAL, killed, fundAfter: this.huntFund };
    }
    const dragon = hunt && hunt.killed ? null : dragonAt;   // a slain dragon eats nothing
    if (dragon != null) {           // the dragon takes everything in its bucket
      this.buckets[dragon] = 0;
      this.streak[dragon] = -1;      // (becomes 0 below: the bucket is empty now)
    }

    const gains = [0, 0, 0];
    for (let k = 0; k < BUCKETS; k++) {
      const takers = [0, 1, 2].filter(i => this.picks[i] === k);
      if (!takers.length) continue;                 // nobody picked it: coins stay for next round
      const share = Math.floor(this.buckets[k] / takers.length); // leftovers removed
      takers.forEach(i => { gains[i] = share; });
      this.buckets[k] = 0;
    }
    this.lastPicks = this.picks.slice();
    // upgrades take effect from the next round
    for (let k = 0; k < BUCKETS; k++) {
      const d = this.deposited[k];
      this.tiers[k] = d > GOLD_AT ? 2 : d > SILVER_AT ? 1 : 0;
    }
    const upgraded = [0, 1, 2].filter(k => this.tiers[k] > tiers[k]);
    for (let k = 0; k < BUCKETS; k++) this.streak[k] = this.picks.includes(k) ? 0 : this.streak[k] + 1;
    this.seats.forEach((s, i) => { s.coins += gains[i]; });

    const coins = this.seats.map(s => s.coins);
    let winners = [];
    const best = Math.max(...coins);
    if (best >= WIN_COINS) winners = [0, 1, 2].filter(i => coins[i] === best);

    // someone reached DRAGON_AT: the dragon appears from the next round on
    let dragonSpawned = false;
    if (!this.dragonOn && !winners.length && best >= DRAGON_AT) {
      this.dragonOn = true;
      dragonSpawned = true;
    }

    this.results = {
      seq: ++this.resultsSeq,
      before: this.roundCoins.slice(),        // coins at the start of the round (public)
      coins,
      gains,
      amounts,
      tiers,                       // bucket types during the round that just ended
      upgraded,                    // buckets that went up a level at the end of it
      newTiers: this.tiers.slice(), // bucket types from the next round on
      dragon,                      // bucket the dragon emptied this round (or null)
      dragonAt,                    // bucket the dragon sat on this round (or null)
      hunt,                        // everyone's hunt contributions and the fund (or null)
      dragonSpawned,               // the dragon appears from the next round
      spent: this.bets.map(b => b.amount),   // trimmed to your own bet in stateFor
      bets: this.bets.slice(),               // only your own is sent, as myBet
      picks: this.picks.slice(),
      winners,
      winCoins: WIN_COINS,
    };

    if (winners.length) this.startGame();  // game over: everyone resets for a new game
    else this.newRound();
  }

  bet(i, msg) {
    if (this.phase !== 'betting' || this.bets[i]) return;
    const bucket = Number(msg.bucket), amount = Number(msg.amount);
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= BUCKETS) return;
    const hunt = this.dragon != null ? Number(msg.hunt || 0) : 0;   // only while the dragon is alive
    if (!Number.isInteger(amount) || amount < 0) return;
    if (!Number.isInteger(hunt) || hunt < 0 || amount + hunt > this.seats[i].coins) return;
    this.seats[i].coins -= amount + hunt;
    this.bets[i] = { bucket, amount, hunt };
    if (this.bets.every(Boolean)) this.startCollecting();
    this.broadcast();
  }

  collect(i, msg) {
    if (this.phase !== 'collecting' || this.order[this.turn] !== i) return;
    const bucket = Number(msg.bucket);
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= BUCKETS) return;
    if (bucket === this.lastPicks[i]) return;      // can't collect from the same bucket twice in a row
    this.picks[i] = bucket;
    this.turn++;
    if (this.turn >= this.order.length) this.resolveRound();
    this.broadcast();
  }

  // ---- messages ----
  stateFor(i) {
    const r = this.results;
    return {
      type: 'state',
      room: this.code,
      phase: this.phase,
      seat: i,
      symbol: SYMBOLS[i],
      isHost: !!this.seats[i] && this.seats[i].id === this.hostId,
      coins: this.seats[i] ? this.seats[i].coins : 0,
      startCoins: START_COINS,
      winCoins: WIN_COINS,
      players: this.seats.map((s, k) => ({
        symbol: SYMBOLS[k],
        present: !!s,
        bot: !!(s && s.bot),
        connected: !!(s && (s.ws || s.bot)),
        coins: this.roundCoins[k],    // round-start coins only, so bets stay secret
      })),
      myBet: this.bets[i],
      blocked: this.lastPicks[i],     // bucket this player can't collect from this round
      betDone: this.bets.map(b => !!b),
      order: this.order,
      current: this.phase === 'collecting' ? this.order[this.turn] : null,
      picks: this.picks,
      tiers: this.tiers,
      tierBonus: TIER_BONUS,
      dragon: this.dragon,
      huntFund: this.huntFund,
      huntGoal: HUNT_GOAL,
      results: r && {
        ...r,
        bets: undefined,
        myBet: r.bets[i],
        spent: r.spent.map((n, k) => (k === i ? n : null)),
      },
    };
  }

  broadcast() {
    this.seats.forEach((s, i) => {
      if (s && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify(this.stateFor(i)));
    });
    this.driveBots();
  }
}

// ---- Connections ----------------------------------------------------------
function handle(ws, msg) {
  const id = String(msg.id || '').slice(0, 64);
  const fail = message => ws.send(JSON.stringify({ type: 'error', message, code: msg.code }));

  if (msg.type === 'create') {
    if (ws.room) ws.room.disconnect(ws);
    const room = new Room(newCode());
    rooms.set(room.code, room);
    return room.join(ws, id);
  }

  if (msg.type === 'join') {
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(`No room with the code ${code || '…'}.`);
    if (ws.room && ws.room !== room) ws.room.disconnect(ws);
    const err = room.join(ws, id);
    if (err) fail(err);
    return;
  }

  const room = ws.room;
  if (!room) return;
  if (msg.type === 'leave') return room.leave(ws);
  if (msg.type === 'addBot') return room.addBot(ws);
  if (msg.type === 'removeBot') return room.removeBot(ws, Number(msg.seat));
  if (msg.type === 'bet') return room.bet(ws.seat, msg);
  if (msg.type === 'collect') return room.collect(ws.seat, msg);
}

const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  ws.on('message', data => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    handle(ws, msg);
  });
  ws.on('close', () => { if (ws.room) ws.room.disconnect(ws); });
});

server.listen(PORT, () => {
  console.log(`Buckets running on http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  on your network: http://${a.address}:${PORT}`);
    }
  }
});
