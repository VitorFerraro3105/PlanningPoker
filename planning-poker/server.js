const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const DEFAULT_CARDS = ['2', '4', '8', '16', '24', '32', '40', '?'];
const ROOM_TTL = 12 * 60 * 60 * 1000;
const MAX_ROOMS = 500;
const MAX_PEOPLE = 60;
const rooms = new Map();

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const validKey = k => typeof k === 'string' && /^[a-f0-9]{32}$/.test(k);
const fail = (status, message) => Object.assign(new Error(message), { status });

function cleanCards(list) {
  if (!Array.isArray(list)) return DEFAULT_CARDS;
  const cards = [...new Set(list.map(c => text(c, 5)).filter(Boolean))].slice(0, 16);
  return cards.length >= 2 ? cards : DEFAULT_CARDS;
}

function newCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 6 }, () => abc[crypto.randomInt(abc.length)]).join('');
  while (rooms.has(code));
  return code;
}

function view(room, me) {
  return {
    code: room.code,
    story: room.story,
    cards: room.cards,
    revealed: room.revealed,
    final: room.final,
    round: room.round,
    history: room.history,
    you: { id: me.id, admin: me.key === room.admin, voter: me.voter, vote: me.vote },
    people: [...room.people.values()].map(p => ({
      id: p.id,
      name: p.name,
      voter: p.voter,
      admin: p.key === room.admin,
      online: p.conns.size > 0,
      voted: p.vote !== null,
      vote: room.revealed ? p.vote : null
    }))
  };
}

function broadcast(room) {
  room.touched = Date.now();
  for (const p of room.people.values()) {
    if (!p.conns.size) continue;
    const msg = `data: ${JSON.stringify(view(room, p))}\n\n`;
    for (const res of p.conns) res.write(msg);
  }
}

function addPerson(room, key, name) {
  let p = room.people.get(key);
  if (!p) {
    if (room.people.size >= MAX_PEOPLE) throw fail(409, 'Sala cheia.');
    p = { key, id: crypto.randomBytes(6).toString('hex'), voter: true, vote: null, conns: new Set() };
    room.people.set(key, p);
  }
  p.name = name;
  return p;
}

function dropPerson(room, p) {
  room.people.delete(p.key);
  for (const res of p.conns) {
    res.write('event: removed\ndata: 1\n\n');
    res.end();
  }
}

function pending(room) {
  return [...room.people.values()].filter(p => p.voter && p.conns.size && p.vote === null);
}

function clearVotes(room) {
  for (const p of room.people.values()) p.vote = null;
  room.revealed = false;
  room.final = null;
}

const everyone = {
  vote(room, me, b) {
    if (room.revealed) throw fail(409, 'Os votos já foram revelados.');
    if (!me.voter) throw fail(409, 'Você está só observando.');
    if (b.round !== room.round) throw fail(409, 'A rodada mudou. Vote de novo.');
    if (!room.cards.includes(b.card)) throw fail(400, 'Carta inválida.');
    me.vote = b.card;
  },
  voter(room, me, b) {
    if (room.revealed) throw fail(409, 'Espere a próxima rodada.');
    me.voter = !!b.on;
    if (!me.voter) me.vote = null;
  }
};

const adminOnly = {
  story(room, me, b) {
    room.story = text(b.story, 140);
  },
  reveal(room, me, b) {
    if (![...room.people.values()].some(p => p.vote !== null)) throw fail(409, 'Ninguém votou ainda.');
    if (pending(room).length && !b.force) throw fail(409, 'Ainda falta gente votar.');
    room.revealed = true;
  },
  final(room, me, b) {
    if (!room.revealed || !room.cards.includes(b.card)) throw fail(400, 'Escolha inválida.');
    room.final = b.card;
  },
  again(room) {
    clearVotes(room);
    room.round++;
  },
  next(room) {
    if (room.revealed) {
      room.history.push({
        story: room.story || `Rodada ${room.history.length + 1}`,
        final: room.final,
        votes: [...room.people.values()].filter(p => p.vote !== null).map(p => ({ name: p.name, vote: p.vote }))
      });
      room.history = room.history.slice(-100);
    }
    clearVotes(room);
    room.story = '';
    room.round++;
    for (const p of [...room.people.values()]) if (!p.conns.size && p.key !== room.admin) room.people.delete(p.key);
  },
  cards(room, me, b) {
    if (room.revealed) throw fail(409, 'Troque as cartas na próxima rodada.');
    room.cards = cleanCards(b.cards);
    clearVotes(room);
    room.round++;
  },
  remove(room, me, b) {
    const p = [...room.people.values()].find(x => x.id === b.id);
    if (p && p !== me) dropPerson(room, p);
  }
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 10000) {
        reject(fail(413, 'Requisição grande demais.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        if (!body || typeof body !== 'object') throw 0;
        resolve(body);
      } catch {
        reject(fail(400, 'JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function openStream(req, res, room, me) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  me.conns.add(res);
  broadcast(room);
  const beat = setInterval(() => res.write(':\n\n'), 20000);
  req.on('close', () => {
    clearInterval(beat);
    me.conns.delete(res);
    setTimeout(() => { if (!me.conns.size) broadcast(room); }, 3000);
  });
}

async function api(req, res, url) {
  const [, , first, action] = url.pathname.split('/');
  if (first === 'ping') return send(res, 200, { ok: true });

  if (req.method === 'POST' && first === 'rooms') {
    const b = await readBody(req);
    const name = text(b.name, 30);
    if (!name || !validKey(b.key)) throw fail(400, 'Informe seu nome.');
    if (rooms.size >= MAX_ROOMS) throw fail(503, 'Limite de salas atingido.');
    const wanted = /^[A-Z2-9]{6}$/.test(b.code || '') && !rooms.has(b.code) ? b.code : newCode();
    const room = {
      code: wanted, admin: b.key, cards: cleanCards(b.cards), story: '', revealed: false,
      final: null, round: 1, history: [], people: new Map(), touched: Date.now()
    };
    addPerson(room, b.key, name);
    rooms.set(room.code, room);
    return send(res, 201, { code: room.code });
  }

  const room = rooms.get(String(first || '').toUpperCase());
  if (!room) throw fail(404, 'Sala não encontrada.');

  if (req.method === 'GET' && action === 'events') {
    const me = room.people.get(url.searchParams.get('key'));
    if (!me) throw fail(403, 'Entre na sala primeiro.');
    return openStream(req, res, room, me);
  }

  if (req.method !== 'POST') throw fail(405, 'Método não permitido.');
  const b = await readBody(req);

  if (action === 'join') {
    const name = text(b.name, 30);
    if (!name || !validKey(b.key)) throw fail(400, 'Informe seu nome.');
    addPerson(room, b.key, name);
    broadcast(room);
    return send(res, 200, { code: room.code });
  }

  const me = room.people.get(b.key);
  if (!me) throw fail(403, 'Entre na sala primeiro.');
  if (action === 'leave') {
    dropPerson(room, me);
  } else if (Object.hasOwn(everyone, action)) {
    everyone[action](room, me, b);
  } else if (Object.hasOwn(adminOnly, action)) {
    if (me.key !== room.admin) throw fail(403, 'Só o adm pode fazer isso.');
    adminOnly[action](room, me, b);
  } else {
    throw fail(404, 'Ação desconhecida.');
  }
  broadcast(room);
  send(res, 200, { ok: true });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch(e => {
      if (!e.status) console.error(e);
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Erro no servidor.' });
    });
    return;
  }
  if (url.pathname !== '/') {
    res.writeHead(302, { Location: '/' });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(PAGE);
}).listen(PORT, () => console.log(`Planning poker em http://localhost:${PORT}`));

setInterval(() => {
  for (const [code, room] of rooms) {
    const online = [...room.people.values()].some(p => p.conns.size);
    if (!online && Date.now() - room.touched > ROOM_TTL) rooms.delete(code);
  }
}, 600000).unref();
