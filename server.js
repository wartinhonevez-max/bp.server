'use strict';
/* BATTLE PRIVS · servidor multiplayer em tempo real
   - serve o index.html
   - WebSocket no mesmo host/porta (o cliente usa location.host)
   - lobbies por modo, partidas com host de bots, relay validado */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const LOBBY_TIME = 15;      // segundos do lobby (igual ao cliente)
const MAX_PLAYERS = 12;     // máx. jogadores reais por partida
const RATE_PER_SEC = 150;   // limite de mensagens por socket

const num = v => typeof v === 'number' && Number.isFinite(v);
const ci = (v, a, b) => Math.min(b, Math.max(a, (v | 0)));
const V3 = a => Array.isArray(a) && a.length === 3 && a.every(v => num(v) && Math.abs(v) < 2000);
const cleanName = s => String(s == null ? 'Jogador' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12) || 'Jogador';

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/' || u === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (e, d) => {
      if (e) { res.writeHead(500); return res.end('index.html não encontrado'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(d);
    });
  } else if (u === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok ' + wss.clients.size + ' conectados');
  } else {
    res.writeHead(404); res.end('404');
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });
let nextId = 1, nextMatch = 1;
const lobbies = new Map(); // chave -> {key,m,du,dq,players:[],left}

const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

function bcastLobby(lb) {
  const o = { t: 'lobby', left: Math.max(0, lb.left), n: lb.players.length };
  for (const w of lb.players) send(w, o);
}

function leaveLobby(ws) {
  const lb = ws.lobby;
  if (!lb) return;
  ws.lobby = null;
  const i = lb.players.indexOf(ws);
  if (i >= 0) lb.players.splice(i, 1);
  if (lb.players.length) bcastLobby(lb); else lobbies.delete(lb.key);
}

function leaveMatch(ws) {
  const m = ws.match;
  if (!m) return;
  ws.match = null;
  m.players.delete(ws.id);
  if (!m.players.size) return;
  for (const w of m.players.values()) send(w, { t: 'left', id: ws.id });
  if (m.host === ws.id) {
    const nh = m.players.values().next().value;
    m.host = nh.id;
    for (const w of m.players.values()) send(w, { t: 'host', id: m.host });
  }
}

function others(ws, o) {
  const m = ws.match;
  if (!m) return;
  const s = JSON.stringify(o);
  for (const w of m.players.values()) if (w !== ws && w.readyState === 1) w.send(s);
}

function tryStart(lb) {
  const min = lb.m >= 3 ? 2 : 1, cap = lb.du ? 2 : MAX_PLAYERS;
  if (lb.players.length < min) { lb.left = LOBBY_TIME; bcastLobby(lb); return; }
  const take = lb.players.splice(0, cap);
  const match = { id: nextMatch++, host: take[0].id, players: new Map() };
  for (const w of take) { w.lobby = null; w.match = match; w.dead = 0; match.players.set(w.id, w); }
  const o = {
    t: 'start', seed: (Math.random() * 1e9) | 0,
    c: lb.m === 1 ? 1 : 0, du: lb.du ? 1 : 0, dq: lb.dq ? 1 : 0, host: match.host,
    ps: take.map(w => ({ id: w.id, n: w.name, skin: w.skin }))
  };
  for (const w of take) send(w, o);
  lb.left = LOBBY_TIME;
  if (lb.players.length) bcastLobby(lb); else lobbies.delete(lb.key);
}

setInterval(() => {
  for (const lb of [...lobbies.values()]) {
    if (!lb.players.length) { lobbies.delete(lb.key); continue; }
    if (lb.left > 0) lb.left--;
    bcastLobby(lb);
    if (lb.left <= 0) tryStart(lb);
  }
}, 1000);

function onJoin(ws, d) {
  leaveMatch(ws); leaveLobby(ws);
  ws.name = cleanName(d.n);
  ws.skin = ci(d.skin, 0, 9);
  const m = ci(d.m, 0, 4), du = m === 4, dq = m < 3 && !!d.dq;
  const key = m + '|' + (dq ? 1 : 0);
  let lb = lobbies.get(key);
  if (!lb) { lb = { key, m, du, dq, players: [], left: LOBBY_TIME }; lobbies.set(key, lb); }
  lb.players.push(ws); ws.lobby = lb;
  // acelera quando já há gente suficiente
  if (lb.players.length >= 2 && lb.m >= 3) lb.left = Math.min(lb.left, 6);
  if (lb.players.length >= MAX_PLAYERS) lb.left = Math.min(lb.left, 3);
  bcastLobby(lb);
}

function onGame(ws, d) {
  const m = ws.match;
  if (!m) return;
  switch (d.t) {
    case 'p':
      if (!num(d.x) || !num(d.y) || !num(d.z) || Math.abs(d.x) > 1000 || Math.abs(d.z) > 1000 || Math.abs(d.y) > 1000) return;
      others(ws, { t: 'p', id: ws.id, x: d.x, y: d.y, z: d.z, yaw: num(d.yaw) ? d.yaw : 0, w: ci(d.w, 0, 3), n: d.n ? 1 : 0, c: d.c ? 1 : 0 });
      break;
    case 'b': // só o host manda bots
      if (m.host !== ws.id || !Array.isArray(d.a)) return;
      others(ws, { t: 'b', a: d.a.slice(0, 40).filter(a => Array.isArray(a) && a.length >= 7 && a.length <= 8 && a.every(num)) });
      break;
    case 'f':
      if (!V3(d.a) || !V3(d.b)) return;
      others(ws, { t: 'f', a: d.a, b: d.b, w: num(d.w) ? ci(d.w, -1, 9) : -1 });
      break;
    case 'pk':
      if (!num(d.i)) return;
      others(ws, { t: 'pk', i: ci(d.i, 0, 5000) });
      break;
    case 'dmg': {
      const to = m.players.get(d.to);
      if (!to || to === ws || !num(d.d)) return;
      send(to, { t: 'dmg', from: ws.id, d: Math.min(100, Math.max(0, d.d)), bot: d.bot ? 1 : 0 });
      break;
    }
    case 'hit': {
      const host = m.players.get(m.host);
      if (!host || host === ws || !num(d.i) || !num(d.d)) return;
      send(host, { t: 'hit', i: ci(d.i, 0, 5000), d: Math.min(100, Math.max(0, d.d)), from: ws.id });
      break;
    }
    case 'd':
      ws.dead = 1;
      others(ws, { t: 'd', id: ws.id, by: num(d.by) ? d.by : 0 });
      break;
  }
}

wss.on('connection', ws => {
  ws.id = nextId++; ws.isAlive = true; ws.lobby = null; ws.match = null;
  ws.tk = 200; ws.tl = Date.now(); ws.name = 'Jogador'; ws.skin = 0;
  send(ws, { t: 'hi', id: ws.id });
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    const now = Date.now();
    ws.tk = Math.min(200, ws.tk + (now - ws.tl) * RATE_PER_SEC / 1000); ws.tl = now;
    if (ws.tk < 1) return;
    ws.tk--;
    let d;
    try { d = JSON.parse(raw); } catch (e) { return; }
    if (!d || typeof d.t !== 'string') return;
    if (d.t === 'join') onJoin(ws, d);
    else if (d.t === 'leave') { leaveLobby(ws); leaveMatch(ws); }
    else onGame(ws, d);
  });
  const bye = () => { leaveLobby(ws); leaveMatch(ws); };
  ws.on('close', bye);
  ws.on('error', bye);
});

// derruba conexões mortas (e mantém vivas atrás de proxies)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 25000);

server.listen(PORT, () => console.log('Battle Privs rodando na porta ' + PORT));
