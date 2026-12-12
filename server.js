/**
 * 摇奖器 · 双端实时摇一摇 PK
 * 开奖端(大屏): http(s)://<本机IP>:8443/
 * 摇奖端(手机): http(s)://<本机IP>:8443/m
 * 零依赖：Node 内置模块，SSE 下行 + HTTP 上行
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let HTTP_PORT = Number(process.env.PORT || 8080);
let HTTPS_PORT = Number(process.env.TLS_PORT || 8443);
const COUNTDOWN_MS = 3000;
const SHAKE_MS = 15000;
const RESULT_REVEAL_MS = 2600; // 结束后成绩上传缓冲
const PUB_DIR = path.join(__dirname, 'public');

/* ---------------- 局域网地址 ---------------- */
function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const it of ifs[name] || []) {
      if (it.family === 'IPv4' && !it.internal) out.push(it.address);
    }
  }
  return out;
}
let IPS = lanIPs();
let LAN_IP = IPS[0] || '127.0.0.1';
let BASE_URL = `https://${LAN_IP}:${HTTPS_PORT}`;

/* ---------------- 游戏状态 ---------------- */
// phase: lobby | countdown | shaking | reveal | result
const G = {
  phase: 'lobby',
  round: 0,
  startAt: 0,      // 摇奖开始时间(服务器时钟)
  endAt: 0,
  revealAt: 0,
  players: new Map(), // id -> {id,name,count,lastBurst,joinedAt,online}
  sseClients: new Set(),
  timers: [],
};

function now() { return Date.now(); }
function clearTimers() { G.timers.forEach(clearTimeout); G.timers = []; }
function later(fn, ms) { G.timers.push(setTimeout(fn, ms)); }

function sortedPlayers() {
  return [...G.players.values()].sort((a, b) => b.count - a.count || a.joinedAt - b.joinedAt);
}

function statePayload(role) {
  const base = {
    type: 'state',
    serverNow: now(),
    phase: G.phase,
    round: G.round,
    startAt: G.startAt,
    endAt: G.endAt,
    countdownMs: COUNTDOWN_MS,
    shakeMs: SHAKE_MS,
    playerCount: G.players.size,
    top: sortedPlayers().slice(0, 20).map(p => ({ id: p.id, name: p.name, count: p.count, online: p.online })),
  };
  // 手机端只需自己的信息，避免 150 人全场广播造成流量放大
  if (role && role !== 'host' && role.id) {
    const mp = G.players.get(role.id);
    base.me = mp ? { id: mp.id, name: mp.name, count: mp.count } : null;
    base.myRank = mp ? sortedPlayers().findIndex(p => p.id === role.id) + 1 : 0;
  } else {
    base.players = [...G.players.values()].map(p => ({ id: p.id, name: p.name, count: p.count, online: p.online }));
  }
  return base;
}

function broadcast() {
  for (const c of G.sseClients) {
    try { c.res.write(`data: ${JSON.stringify(statePayload(c.role))}\n\n`); } catch (_) {}
  }
}
function pushState() { broadcast(); }

/* ---------------- 阶段流转 ---------------- */
function startRound() {
  if (G.phase === 'countdown' || G.phase === 'shaking') return;
  clearTimers();
  for (const p of G.players.values()) { p.count = 0; p.lastBurst = 0; }
  G.round++;
  G.phase = 'countdown';
  G.startAt = now() + COUNTDOWN_MS;
  G.endAt = G.startAt + SHAKE_MS;
  pushState();
  later(() => { if (G.phase === 'countdown') { G.phase = 'shaking'; pushState(); } }, COUNTDOWN_MS);
  later(() => {
    if (G.phase === 'shaking') { G.phase = 'reveal'; G.revealAt = now() + RESULT_REVEAL_MS; pushState(); }
  }, COUNTDOWN_MS + SHAKE_MS);
  later(() => { if (G.phase === 'reveal') { G.phase = 'result'; pushState(); } }, COUNTDOWN_MS + SHAKE_MS + RESULT_REVEAL_MS);
}
function resetToLobby() {
  clearTimers();
  G.phase = 'lobby'; G.startAt = 0; G.endAt = 0;
  for (const p of G.players.values()) { p.count = 0; p.lastBurst = 0; }
  pushState();
}
function clearPlayers() {
  clearTimers();
  G.players.clear();
  G.phase = 'lobby'; G.round = 0; G.startAt = 0; G.endAt = 0;
  pushState();
}

/* ---------------- HTTP 工具 ---------------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = ''; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e5) { reject(new Error('too big')); req.destroy(); } buf += c; });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath === '/m' ? '/mobile.html' : urlPath;
  const file = path.normalize(path.join(PUB_DIR, rel));
  if (!file.startsWith(PUB_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}
// 静态资源缓存：150 人同时扫码入场时避免重复读盘
const staticCache = new Map();
function serveCached(req, res, urlPath) {
  const hit = staticCache.get(urlPath);
  if (hit) {
    res.writeHead(200, { 'Content-Type': hit.mime, 'Cache-Control': 'public, max-age=86400' });
    return res.end(hit.buf);
  }
  const file = path.normalize(path.join(PUB_DIR, urlPath));
  if (!file.startsWith(PUB_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) return serveStatic(req, res, urlPath);
    const mime = MIME[path.extname(file)] || 'application/octet-stream';
    staticCache.set(urlPath, { buf, mime });
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
    res.end(buf);
  });
}

/* ---------------- 请求处理 ---------------- */
async function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  // SSE 事件流（role=m 且带 id 时只推送精简数据）
  if (p === '/events' && req.method === 'GET') {
    const role = u.searchParams.get('role') === 'm' ? { id: u.searchParams.get('id') || null } : 'host';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    res.write(`data: ${JSON.stringify(statePayload(role))}\n\n`);
    const client = { res, role };
    G.sseClients.add(client);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(ping); G.sseClients.delete(client); });
    return;
  }

  if (p === '/api/info' && req.method === 'GET') {
    refreshUrls(req); // 云模式取公网域名；本地模式刷新 IP
    return json(res, 200, { baseUrl: BASE_URL, joinUrl: BASE_URL + '/m', ips: IPS, httpsPort: HTTPS_PORT, httpPort: HTTP_PORT });
  }

  if (req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (_) { return json(res, 400, { ok: false, error: 'bad body' }); }

    // 手机加入
    if (p === '/api/join') {
      const name = String(body.name || '').trim().slice(0, 12);
      if (!name) return json(res, 400, { ok: false, error: '请输入姓名' });
      let id = body.id && G.players.has(body.id) ? body.id : null;
      if (id) {
        const pl = G.players.get(id);
        pl.name = name; pl.online = true;
      } else {
        // 重名自动加序号
        let finalName = name, i = 2;
        const names = new Set([...G.players.values()].map(x => x.name));
        while (names.has(finalName)) finalName = `${name}${i++}`;
        id = crypto.randomBytes(6).toString('hex');
        G.players.set(id, { id, name: finalName, count: 0, lastBurst: 0, joinedAt: now(), online: true });
      }
      pushState();
      return json(res, 200, { ok: true, id, name: G.players.get(id).name });
    }

    // 摇动增量上报
    if (p === '/api/shake') {
      const pl = G.players.get(body.id);
      if (!pl) return json(res, 404, { ok: false, error: 'no player' });
      pl.online = true;
      const t = now();
      // 只在摇奖窗口内计数(留 800ms 网络余量)
      if (t >= G.startAt - 100 && t <= G.endAt + 800) {
        let delta = Math.max(0, Math.min(30, Math.floor(Number(body.delta) || 0)));
        // 服务端限速：每人每秒最多 16 次
        if (t - pl.lastBurst < 1000) delta = Math.min(delta, 16);
        pl.lastBurst = t;
        if (delta > 0) { pl.count += delta; scheduleShakePush(); }
      }
      return json(res, 200, { ok: true, count: pl.count, phase: G.phase, endAt: G.endAt, serverNow: t });
    }

    // 心跳
    if (p === '/api/ping') {
      const pl = G.players.get(body.id);
      if (pl) pl.online = true;
      return json(res, 200, { ok: true, phase: G.phase, serverNow: now() });
    }

    // 开奖端控制
    if (p === '/api/start') { startRound(); return json(res, 200, { ok: true, phase: G.phase }); }
    if (p === '/api/reset') { resetToLobby(); return json(res, 200, { ok: true }); }
    if (p === '/api/clear') { clearPlayers(); return json(res, 200, { ok: true }); }
    if (p === '/api/reveal') {
      if (G.phase === 'reveal' || G.phase === 'shaking') { clearTimers(); G.phase = 'result'; pushState(); }
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'GET') {
    if (p.startsWith('/vendor/')) return serveCached(req, res, p);
    return serveStatic(req, res, p);
  }
  res.writeHead(405); res.end();
}

// 摇奖期间节流推送排行榜(250ms)
let shakePushTimer = null;
function scheduleShakePush() {
  if (shakePushTimer) return;
  shakePushTimer = setTimeout(() => { shakePushTimer = null; pushState(); }, 250);
}

// 掉线标记：45s 无心跳视为离线(仅展示用)
setInterval(() => { pushState(); }, 5000);

/* ---------------- 启动（云模式单端口 / 本地双端口自动顺延） ---------------- */
const CLOUD = !!process.env.RENDER || !!process.env.PUBLIC_URL;
function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const host = req && (req.headers['x-forwarded-host'] || req.headers.host);
  if (CLOUD && host && !/^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.)/.test(host)) {
    const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
    return proto + '://' + host;
  }
  return null;
}
function refreshUrls(req) {
  const pub = publicBase(req);
  if (pub) {
    BASE_URL = pub;
  } else {
    IPS = lanIPs();
    LAN_IP = IPS[0] || '127.0.0.1';
    BASE_URL = (TLS_OK ? 'https://' : 'http://') + LAN_IP + ':' + (TLS_OK ? HTTPS_PORT : HTTP_PORT);
  }
  try {
    fs.writeFileSync(path.join(PUB_DIR, 'config.js'),
      `window.SHAKE_CONFIG=${JSON.stringify({ baseUrl: BASE_URL, joinUrl: BASE_URL + '/m', ips: IPS, httpsPort: HTTPS_PORT, httpPort: HTTP_PORT })};\n`, 'utf8');
  } catch (_) {}
}
let TLS_OK = false;

function tryListen(server, port, cb) {
  let p = port;
  const onError = e => {
    if (e.code === 'EADDRINUSE' && p < port + 20) { p++; server.listen(p); }
    else cb(e, p);
  };
  server.on('error', onError);
  server.listen(p, () => { server.removeListener('error', onError); cb(null, p); });
}

const httpServer = http.createServer(handler);
if (CLOUD) {
  // 云平台：只监听平台指定端口，HTTPS 由平台终止
  HTTP_PORT = Number(process.env.PORT || 10000);
  httpServer.listen(HTTP_PORT, () => {
    console.log(`[CLOUD] listening on :${HTTP_PORT}`);
    finishBoot();
  });
} else {
  tryListen(httpServer, HTTP_PORT, (err, p) => {
    if (err) { console.error('HTTP 端口启动失败:', err.message); process.exit(1); }
    HTTP_PORT = p;
    console.log(`[HTTP ] http://${LAN_IP}:${HTTP_PORT}/`);
    const certDir = path.join(__dirname, 'certs');
    if (fs.existsSync(path.join(certDir, 'cert.pem'))) {
      const httpsServer = https.createServer({
        key: fs.readFileSync(path.join(certDir, 'key.pem')),
        cert: fs.readFileSync(path.join(certDir, 'cert.pem')),
      }, handler);
      tryListen(httpsServer, HTTPS_PORT, (e2, p2) => {
        if (!e2) { HTTPS_PORT = p2; TLS_OK = true; console.log(`[HTTPS] https://${LAN_IP}:${HTTPS_PORT}/`); }
        else console.log('[HTTPS] 启动失败，改用 HTTP 模式（手机将使用点击模式）');
        finishBoot();
      });
    } else finishBoot();
  });
}

function finishBoot() {
  refreshUrls();
  console.log('==========================================');
  console.log('  摇奖器已启动');
  console.log(`  开奖端(大屏): ${BASE_URL}/`);
  console.log(`  摇奖端(手机): ${BASE_URL}/m`);
  console.log(CLOUD ? '  云模式：手机可用移动数据直接参与' : '  手机与电脑需连同一 Wi-Fi / 局域网');
  console.log('==========================================');
  // 自动打开开奖端大屏（仅本地模式）
  if (!process.env.NO_OPEN && !CLOUD) {
    try { require('child_process').exec(`rundll32 url.dll,FileProtocolHandler "${BASE_URL}/"`, { windowsHide: true }); } catch (_) {}
  }
}