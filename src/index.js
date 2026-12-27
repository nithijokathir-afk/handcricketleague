import { DurableObject } from 'cloudflare:workers';
export default { fetch: (req, env) => env.HUB.get(env.HUB.idFromName('main')).fetch(req) };
const rnd = n => Math.floor(Math.random() * n);
const num = () => 1 + rnd(10);
const json = (d, status = 200) => Response.json(d, { status });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function hash(pw, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
const pub = ({ pw, salt, ...u }) => u;

export class Hub extends DurableObject {
  rooms = new Map();
  get db() { return this.ctx.storage; }
  async auth(token) { const n = token && await this.db.get('t:' + token); return n && this.db.get('u:' + n); }

  async fetch(req) {
    const url = new URL(req.url), path = url.pathname;
    if (path === '/api/ws') {
      const u = await this.auth(url.searchParams.get('token'));
      if (!u) return json({ error: 'Log in again' }, 401);
      const [client, ws] = Object.values(new WebSocketPair());
      ws.accept();
      ws.addEventListener('message', e => { try { this.message(u, ws, JSON.parse(e.data)); } catch (err) { console.error(err); } });
      ws.addEventListener('close', () => this.drop(ws));
      const r = this.roomOf(u.name);
      if (r) { r.seats.find(s => s?.name === u.name).ws = ws; this.send(r); }
      return new Response(null, { status: 101, webSocket: client });
    }
    if (path === '/api/register' || path === '/api/login') {
      const b = await req.json().catch(() => ({}));
      const name = String(b.name || '').toLowerCase(), pass = String(b.password || '');
      if (!/^[a-z0-9_]{3,16}$/.test(name) || pass.length < 8) return json({ error: 'Username: 3–16 letters, digits or _. Password: at least 8 characters.' }, 400);
      const f = (this.fails ||= new Map()).get(name);
      if (f?.n >= 5 && Date.now() - f.at < 60000) return json({ error: 'Too many tries. Wait a minute.' }, 429);
      let u = await this.db.get('u:' + name);
      if (path === '/api/register') {
        const salt = crypto.randomUUID(), pw = await hash(pass, salt);
        if (await this.db.get('u:' + name)) return json({ error: 'That username is taken' }, 409);
        u = { name, salt, pw, id: 'OE-' + salt.slice(0, 8).toUpperCase(), avatar: '🏏', zlo: 1000, points: 0, matches: 0, wins: 0, losses: 0, draws: 0, high: 0 };
        await this.db.put('u:' + name, u);
      } else if (!u || await hash(pass, u.salt) !== u.pw) {
        this.fails.set(name, { n: (f?.n || 0) + 1, at: Date.now() });
        return json({ error: 'Wrong username or password' }, 401);
      }
      const token = crypto.randomUUID();
      await this.db.put('t:' + token, name);
      return json({ token, user: pub(u) });
    }
    const me = await this.auth(req.headers.get('authorization'));
    if (!me) return json({ error: 'Log in again' }, 401);
    if (path === '/api/me') {
      if (req.method === 'POST') { const { avatar } = await req.json(); const v = String(avatar); me.avatar = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,8000}$/.test(v) ? v : v.slice(0, 4); await this.db.put('u:' + me.name, me); }
      return json({ user: pub(me), history: await this.db.get('h:' + me.name) || [] });
    }
    if (path === '/api/tournament') {
      let T = await this.db.get('tour');
      if (req.method === 'POST') {
        const name = String((await req.json()).team || '').trim().slice(0, 20);
        if (!name) return json({ error: 'Enter a team name' }, 400);
        if (!T || T.champion) T = { teams: [], rounds: [], last: T?.champion };
        if (T.rounds.length || T.teams.some(x => x.players.includes(me.name))) return json({ error: 'Already registered, or the tournament has started' }, 409);
        const team = T.teams.find(x => x.name === name);
        if (team?.players.length === 1) team.players.push(me.name);
        else if (!team && T.teams.length < 4) T.teams.push({ name, players: [me.name] });
        else return json({ error: 'That team is full, or all 4 places are taken' }, 409);
        if (T.teams.length === 4 && T.teams.every(x => x.players.length === 2)) T.rounds = [[{ a: 0, b: 1 }, { a: 2, b: 3 }]];
        await this.db.put('tour', T);
      }
      return json(T || { teams: [], rounds: [] });
    }
    if (path === '/api/players') return json([...(await this.db.list({ prefix: 'u:' })).values()].map(pub));
    return json({ error: 'Not found' }, 404);
  }

  roomOf(name) { return [...this.rooms.values()].find(r => r.phase !== 'over' && r.seats.some(s => s?.name === name)); }

  message(u, ws, m) {
    let r = this.roomOf(u.name);
    if (m.type === 'tmatch') return r ? this.send(r) : this.playTournament(u, ws);
    if (['bot', 'quick', 'create', 'join'].includes(m.type)) {
      if (r) return this.send(r);
      const size = [1, 2, 4, 6].includes(m.size) ? m.size : 1;
      if (m.type === 'join') { r = this.rooms.get(String(m.code).toUpperCase()); if (r?.tour) r = null; }
      if (m.type === 'quick') r = [...this.rooms.values()]
        .filter(x => x.open && x.phase === 'lobby' && x.size === size && x.seats.includes(null))
        .sort((a, b) => Math.abs(a.host.zlo - u.zlo) - Math.abs(b.host.zlo - u.zlo))[0];
      if (!r && m.type === 'join') return ws.send(JSON.stringify({ error: 'No room with that code' }));
      if (!r) {
        r = { code: crypto.randomUUID().slice(0, 5).toUpperCase(), size, open: m.type === 'quick', host: u, phase: 'lobby', seats: Array(size * 2).fill(null), level: ['easy', 'medium', 'hard', 'expert'].includes(m.level) ? m.level : 'medium', hist: {}, log: '' };
        this.rooms.set(r.code, r);
      }
      // seats alternate teams: even = team 0, odd = team 1
      const i = r.seats.indexOf(null);
      if (r.phase !== 'lobby' || i < 0) return ws.send(JSON.stringify({ error: 'That match is full or started' }));
      r.seats[i] = { name: u.name, avatar: u.avatar, zlo: u.zlo, ws };
      if (m.type === 'bot' || (r.open && !r.seats.includes(null))) return this.start(r);
      return this.send(r);
    }
    if (!r) return;
    const i = r.seats.findIndex(s => s?.name === u.name);
    if (m.type === 'start' && r.phase === 'lobby' && r.host.name === u.name) return this.start(r);
    if (m.type === 'switch' && r.phase === 'lobby' && !r.tour) {
      const j = r.seats.findIndex((s, k) => !s && k % 2 !== i % 2);
      if (j >= 0) { r.seats[j] = r.seats[i]; r.seats[i] = null; }
      return this.send(r);
    }
    if (m.type === 'leave') {
      if (r.phase === 'lobby') r.seats[i] = null; else r.seats[i] = { ...r.seats[i], name: r.seats[i].name + ' (left)', bot: true, ws: null };
      ws.send(JSON.stringify({ left: true }));
      if (!r.seats.some(s => s && !s.bot)) { clearTimeout(r.timer); this.rooms.delete(r.code); return; }
      if (r.need?.includes(i)) this.submit(r, i, this.auto(r, i));
      return this.send(r);
    }
    if (m.type === 'reball' && r.phase === 'play' && r.need.includes(i) && !r.seats[i].reballUsed) { r.seats[i].reball = r.seats[i].reballUsed = true; return this.send(r); }
    if (m.type === 'act' && m.turn === r.turn) this.submit(r, i, m);
  }

  drop(ws) { for (const r of this.rooms.values()) for (const [i, s] of r.seats.entries()) if (s?.ws === ws) { s.ws = null; if (r.phase === 'lobby') { r.seats[i] = null; this.send(r); } } }

  start(r) {
    r.seats = r.seats.map((s, i) => s || { name: `${r.level} bot ${i + 1}`, avatar: '🤖', zlo: 1000, bot: true });
    for (const s of r.seats) Object.assign(s, { runs: 0, lost: 0, bonus: 0, tens: 0 });
    Object.assign(r, { runs: [0, 0], wk: [0, 0], balls: [0, 0], queue: [], innings: 0, bat: undefined });
    this.phase(r, 'toss', [0, 1]);
  }
  team(r, t) { return r.seats.map((s, i) => i).filter(i => i % 2 === t); }
  left(r, i) { return 3 + r.seats[i].bonus - r.seats[i].lost; }
  // a batter stays in until their own wickets are gone
  striker(r) {
    if (r.cur === undefined || r.cur % 2 !== r.bat || this.left(r, r.cur) < 1) r.cur = this.team(r, r.bat).find(i => this.left(r, i) > 0);
    return r.cur;
  }
  bowler(r) { return this.team(r, 1 - r.bat)[Math.floor(r.balls[r.bat] / 6) % r.size]; }
  phase(r, phase, need) {
    clearTimeout(r.timer);
    Object.assign(r, { phase, need, acts: {}, turn: (r.turn || 0) + 1, deadline: Date.now() + 15000 });
    const turn = r.turn;
    r.timer = setTimeout(() => { for (const i of [...need]) if (r.turn === turn && !r.acts[i]) this.submit(r, i, this.auto(r, i)); }, 15000);
    // bots choose now, from earlier balls only, never from this ball
    for (const i of need) if (r.seats[i].bot) r.acts[i] = this.auto(r, i);
    if (need.every(i => r.acts[i])) { clearTimeout(r.timer); r.timer = setTimeout(() => this.resolve(r), 1800); }
    this.send(r);
  }

  auto(r, i) {
    const m = { n: num(), call: rnd(2) ? 'odd' : 'even', choice: rnd(2) ? 'bat' : 'bowl', drs: true };
    if (r.phase === 'hat') m.choice = this.left(r, i) < 2 ? 'latrick' : 'bonus', m.n = 10;
    if (r.phase === 'lock') m.drs = rnd(100) < { easy: 30, medium: 55, hard: 80, expert: 100 }[r.level];
    if (r.phase !== 'play' || !r.seats[i].bot || r.level === 'easy') return m;
    const batting = i === this.striker(r), other = batting ? this.bowler(r) : this.striker(r);
    const h = r.hist[other] || [];
    let guess = h.at(-1);
    if (r.level !== 'medium' && h.length) {
      // expert: what usually follows their last pick; hard: their favourite pick
      let pool = r.level === 'expert' ? h.filter((_, k) => k && h[k - 1] === h.at(-1)) : h;
      if (!pool.length) pool = h;
      guess = pool.reduce((a, b) => pool.filter(x => x === b).length >= pool.filter(x => x === a).length ? b : a);
    }
    if (guess && !batting && rnd(100) < { medium: 25, hard: 40, expert: 55 }[r.level]) m.n = guess;
    if (batting) { do m.n = rnd(3) ? 6 + rnd(5) : num(); while (m.n === guess); }
    return m;
  }

  submit(r, i, m) {
    if (!r.need.includes(i) || r.acts[i]) return;
    const n = Number.isInteger(m.n) && m.n >= 1 && m.n <= 10 ? m.n : null;
    if (['toss', 'play', 'drs'].includes(r.phase) && !n) return;
    r.acts[i] = { n, call: m.call === 'odd' ? 'odd' : 'even', choice: m.choice, drs: !!m.drs };
    if (r.need.every(k => r.acts[k])) this.resolve(r); else this.send(r);
  }

  resolve(r) {
    const a = r.acts, p = r.phase;
    r.reveal = null; r.fx = '';
    if (p === 'toss' || p === 'drs') {
      const [x, y] = r.need, parity = (a[x].n + a[y].n) % 2 ? 'odd' : 'even', won = parity === a[x].call;
      r.reveal = { [x]: a[x].n, [y]: a[y].n };
      if (p === 'toss') { r.winner = won ? x : y; r.log = `${parity.toUpperCase()}: ${r.seats[r.winner].name} wins the toss`; return this.phase(r, 'choose', [r.winner]); }
      r.fx = 'DRS';
      if (won) r.log = `DRS: ${parity}. NOT OUT!`; else { r.log = `DRS: ${parity}. Still OUT`; this.out(r, r.need[0]); }
      return this.next(r);
    }
    if (p === 'choose') {
      r.bat = a[r.winner].choice === 'bowl' ? 1 - r.winner % 2 : r.winner % 2;
      r.log = `Team ${r.bat + 1} bats first`;
      return this.next(r);
    }
    if (p === 'drsq') {
      const i = r.need[0];
      if (a[i].drs) { r.seats[i].drsUsed = true; return this.phase(r, 'drs', [i, this.bowler(r)]); }
      this.out(r, r.need[0]); r.log = 'Wicket stands';
      return this.next(r);
    }
    if (p === 'hat') {
      const i = r.need[0], item = { type: 'hat', i, choice: a[i].choice, v: a[i].n || 10 };
      // Bowler Lock only targets a batter's reward
      if (i % 2 === r.bat) { r.queue.unshift({ ...item, chosen: true }); return this.next(r); }
      this.reward(r, item);
      return this.next(r);
    }
    if (p === 'lock') {
      if (a[r.need[0]].drs) { r.fx = 'BOWLER LOCK'; r.log = `Bowler Lock! ${r.seats[r.item.i].name} gets no reward`; }
      else this.reward(r, r.item);
      return this.next(r);
    }
    const s = this.striker(r), b = this.bowler(r), t = r.bat, out = a[s].n === a[b].n;
    r.reveal = { [s]: a[s].n, [b]: a[b].n };
    for (const i of [s, b]) {
      const h = r.hist[i] ||= []; h.push(a[i].n);
      const P = r.seats[i];
      P.tens = a[i].n === 10 ? (P.tens || 0) + 1 : 0;
      if (P.tens === 3) { P.tens = 0; r.queue.push({ type: 'hat', i }); }
    }
    // Reball: an armed player replays a ball that went against them
    const replay = (out && r.seats[s].reball) || (!out && r.seats[b].reball);
    r.seats[s].reball = r.seats[b].reball = false;
    if (replay) { r.log = 'Reball Lock! That ball is replayed'; r.fx = 'REBALL'; return this.next(r); }
    r.balls[t]++;
    if (!out) { r.log = `${a[s].n} run${a[s].n > 1 ? 's' : ''}`; this.score(r, s, a[s].n); return this.next(r); }
    r.fx = 'OUT'; r.log = `${r.seats[s].name} is OUT`;
    if (!r.seats[s].drsUsed) return this.phase(r, 'drsq', [s]);
    this.out(r, s);
    this.next(r);
  }

  out(r, i) { r.seats[i].lost++; r.wk[i % 2]++; }
  // exact scores only: 51, 101, 151 ... crossing one earns nothing
  score(r, i, n) {
    const P = r.seats[i]; P.runs += n; r.runs[i % 2] += n;
    if (P.runs >= 51 && (P.runs - 51) % 50 === 0) r.queue.unshift({ type: 'ws', i });
  }
  reward(r, x) {
    const P = r.seats[x.i];
    if (x.type === 'ws') { P.bonus++; r.fx = 'BONUS WS'; r.log = `${P.name}: exactly ${P.runs}, bonus wicket`; return; }
    r.fx = 'HAT-TRICK';
    if (x.choice === 'latrick') { P.bonus++; r.log = 'Latrick! One extra wicket'; }
    else { r.log = `Bowler Hat-trick! ${x.v} × ${x.v} = ${x.v * x.v} bonus runs`; this.score(r, x.i, x.v * x.v); }
  }

  next(r) {
    const x = r.queue.shift();
    if (x) {
      if (x.type === 'hat' && !x.chosen) return this.phase(r, 'hat', [x.i]);
      r.item = x;
      if (x.i % 2 === r.bat) return this.phase(r, 'lock', [this.bowler(r)]);
      this.reward(r, x); return this.next(r);
    }
    const t = r.bat, done = this.striker(r) === undefined;
    if (r.innings === 1 && (r.runs[t] > r.runs[1 - t] || done)) return this.finish(r);
    if (done) { r.innings = 1; r.bat = 1 - t; r.fx ||= 'INNINGS'; r.log += ` · Target ${r.runs[t] + 1}`; }
    this.phase(r, 'play', [this.striker(r), this.bowler(r)]);
  }

  async finish(r) {
    clearTimeout(r.timer);
    r.phase = 'over'; r.need = [];
    const [x, y] = r.runs, win = x === y ? -1 : x > y ? 0 : 1;
    r.fx = 'MATCH OVER'; r.log = win < 0 ? 'Match drawn' : `Team ${win + 1} wins`;
    this.send(r);
    this.rooms.delete(r.code);
    if (r.tour) await this.result(r, win);
    // ZLO changes only when both teams have a human, so bots can't be farmed
    const ranked = [0, 1].every(t => this.team(r, t).some(i => !r.seats[i].bot));
    const avg = t => this.team(r, t).reduce((s, i) => s + r.seats[i].zlo, 0) / r.size;
    for (const [i, s] of r.seats.entries()) {
      if (s.bot) continue;
      const u = await this.db.get('u:' + s.name), t = i % 2;
      const score = win < 0 ? 0.5 : win === t ? 1 : 0;
      const delta = ranked ? Math.round(32 * (score - 1 / (1 + 10 ** ((avg(1 - t) - avg(t)) / 400)))) : 0;
      u.zlo += delta; u.matches++;
      u[score === 1 ? 'wins' : score ? 'draws' : 'losses']++;
      u.points += score === 1 ? 10 : score ? 5 : 2;
      u.high = Math.max(u.high, s.runs);
      const h = await this.db.get('h:' + u.name) || [];
      h.unshift({ at: Date.now(), mode: `${r.size}v${r.size}`, score: `${r.runs[t]}–${r.runs[1 - t]}`, result: score === 1 ? 'Won' : score ? 'Draw' : 'Lost', delta });
      await this.db.put({ ['u:' + u.name]: u, ['h:' + u.name]: h.slice(0, 30) });
    }
  }

  async result(r, win) {
    const T = await this.db.get('tour'), round = T.rounds.at(-1), m = round[r.tour.m];
    m.score = `${r.runs[0]}–${r.runs[1]}`;
    if (win >= 0) m.winner = win ? m.b : m.a; // a draw is replayed
    if (round.every(x => x.winner !== undefined)) {
      if (round.length > 1) T.rounds.push([{ a: round[0].winner, b: round[1].winner }]);
      else {
        T.champion = T.teams[m.winner].name;
        for (const n of T.teams[m.winner].players) { const u = await this.db.get('u:' + n); u.titles = (u.titles || 0) + 1; await this.db.put('u:' + n, u); }
      }
    }
    await this.db.put('tour', T);
  }

  async playTournament(u, ws) {
    const T = await this.db.get('tour'), t = T?.teams.findIndex(x => x.players.includes(u.name));
    const round = T?.rounds.at(-1), m = round?.findIndex(x => x.winner === undefined && (x.a === t || x.b === t));
    if (!(m >= 0)) return ws.send(JSON.stringify({ error: 'You have no tournament match to play' }));
    const x = round[m], code = `T${T.rounds.length}${m}`;
    let r = this.rooms.get(code);
    if (!r) this.rooms.set(code, r = { code, size: 2, host: { name: '' }, tour: { m }, phase: 'lobby', seats: Array(4).fill(null), level: 'medium', hist: {}, log: '' });
    const side = x.a === t ? 0 : 1, i = side + 2 * T.teams[t].players.indexOf(u.name);
    r.seats[i] = { name: u.name, avatar: u.avatar, zlo: u.zlo, ws };
    if (r.seats.every(Boolean)) this.start(r); else this.send(r);
  }

  send(r) {
    const { seats, timer, acts, hist, host, ...v } = r;
    v.players = seats.map((s, i) => s && { name: s.name, avatar: s.avatar, runs: s.runs, left: s.runs === undefined ? 3 : this.left(r, i) });
    if (seats.length && r.bat !== undefined) { v.striker = this.striker(r); v.bowler = this.bowler(r); }
    seats.forEach((s, i) => s?.ws?.readyState === 1 && s.ws.send(JSON.stringify({ room: { ...v, you: i, host: host.name === s.name, acted: !!acts?.[i], reball: !!s.reball, reballUsed: !!s.reballUsed } })));
  }
}
