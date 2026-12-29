import http from 'node:http';
import { join, dirname, parse, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  existsSync,
  statSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-generator';
import { Engine, Problem, norm } from './codex.mjs';
import { protect, Tunnel } from './tunnel.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const token = () => randomBytes(32).toString('base64url');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const code = (n) => String(randomInt(10 ** n)).padStart(n, '0');
const day = 86400000;
const mobileCookie = '__Host-pocket';
const listen = (srv, port) =>
  new Promise((ok, no) => {
    srv.once('error', no);
    srv.listen(port, '127.0.0.1', () => ok(srv.address().port));
  });
function agentLabel(ua = '') {
  return /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Windows/i.test(ua)
          ? 'Windows'
          : '浏览器';
}
async function body(req) {
  if (
    !/^application\/json\b/i.test(req.headers['content-type'] || '') ||
    req.headers['x-pocket'] !== '1'
  )
    throw new Problem('请求格式不正确', 403);
  let size = 0,
    parts = [];
  for await (const b of req) {
    if ((size += b.length) > 70000) throw new Problem('请求过大', 413);
    parts.push(b);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new Problem('无效请求');
}
function send(res, o, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(o));
}
function secure(res, origin) {
  res.setHeader('Cache-Control', 'no-store, private');
  const wsOrigin = origin?.replace(/^http/, 'ws') || '';
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; connect-src 'self' " +
      wsOrigin +
      "; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}
function files(res, path, admin) {
  const table = new Map([
    ['/', admin ? 'admin.html' : 'index.html'],
    ['/styles.css', 'styles.css'],
    ['/app.js', 'app.js'],
    ['/icon.svg', 'icon.svg'],
  ]);
  if (admin) {
    table.set('/admin.js', 'admin.js');
    table.set('/phone', 'index.html');
  }
  const f = table.get(path);
  if (!f) throw new Problem('页面不存在', 404);
  const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }[
    f.split('.').pop()
  ];
  const data = readFileSync(join(here, 'public', f));
  res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
  res.end(data);
}
function qrImage(value) {
  const q = qrcode(0, 'M');
  q.addData(value);
  q.make();
  return q.createDataURL(6, 24);
}
export const DEFAULT_PORT = 17655;
const appData = join(process.env.LOCALAPPDATA, 'PocketCodexCommunity');
export async function start({
  port = DEFAULT_PORT,
  folder = join(appData, 'state'),
  workspace = join(appData, '手机任务'),
  EngineClass = Engine,
} = {}) {
  mkdirSync(folder, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const path = join(folder, 'state.json');
  const config = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : { projects: [], devices: [] };
  const save = () => {
    writeFileSync(path + '.new', JSON.stringify(config));
    renameSync(path + '.new', path);
  };
  config.projects = [
    { id: 'default', path: realpathSync(workspace) },
    ...config.projects.filter((p) => p.id !== 'default'),
  ];
  config.history ??= false;
  config.devices = config.devices.filter((x) => x.until > Date.now());
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  let tunnel,
    local,
    pair = null,
    pending = null;
  const valid = (client) =>
    client.local ||
    config.devices.some((x) => x.id === client.id && x.until > Date.now() && x.host === tunnel.url);
  function notify(msg) {
    const json = JSON.stringify(msg);
    for (const c of ws.clients) {
      if (!valid(c) || c.bufferedAmount > 2000000) {
        c.terminate();
        continue;
      }
      if (c.readyState === 1) c.send(json);
    }
  }
  const protectedDir = (dir) =>
    dir === parse(dir).root ||
    [here, folder, join(process.env.USERPROFILE, '.codex')].some(
      (s) =>
        norm(s) === norm(dir) ||
        norm(s).startsWith(norm(dir) + sep) ||
        norm(dir).startsWith(norm(s) + sep),
    );
  const engine = new EngineClass(
    () => config.projects,
    notify,
    () => config.history,
    protectedDir,
  );
  function auth(req, admin) {
    if (admin) return { local: true };
    const cookie = (req.headers.cookie || '')
      .split(/;\s*/)
      .find((s) => s.startsWith(mobileCookie + '='));
    if (!cookie) return null;
    const key = hash(cookie.slice(mobileCookie.length + 1));
    return config.devices.find((d) => d.key === key && d.until > Date.now() && d.host === tunnel.url);
  }
  function clearExpired() {
    if (pair?.expires < Date.now()) pair = null;
    if (pending?.expires < Date.now()) pending = null;
  }
  function begin() {
    if (!tunnel.url) throw new Problem('请先连接 ngrok。');
    pending = null;
    const ticket = token();
    pair = {
      pin: code(8),
      expires: Date.now() + 300000,
      attempts: 0,
      ticket,
      qr: qrImage(tunnel.url + '/#p=' + ticket),
    };
  }
  function pairRequest(req, res, b) {
    clearExpired();
    if (!pair || !tunnel.url) throw new Problem('请在电脑管理页点击「配对新手机」，再扫码。', 403);
    if (b.pin !== pair.pin && b.ticket !== pair.ticket) {
      if (++pair.attempts >= 6) pair = null;
      throw new Problem('配对码不正确或已失效。', 403);
    }
    pair = null;
    pending = {
      id: randomUUID(),
      code: code(6),
      name: agentLabel(req.headers['user-agent']),
      secret: token(),
      expires: Date.now() + 120000,
    };
    send(res, { secret: pending.secret, code: pending.code, expires: pending.expires });
  }
  function checkPair(res, b) {
    clearExpired();
    if (!pending || b.secret !== pending.secret || !tunnel.url)
      throw new Problem('此次配对已取消或超时，请重新扫码。', 403);
    if (!pending.approved) return send(res, { ok: false });
    const key = token();
    config.devices.push({
      id: pending.id,
      name: pending.name,
      host: tunnel.url,
      key: hash(key),
      since: Date.now(),
      until: Date.now() + 30 * day,
    });
    pending = null;
    save();
    res.setHeader(
      'Set-Cookie',
      mobileCookie + '=' + key + '; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Strict',
    );
    send(res, { ok: true });
  }
  async function manage(route, b) {
    clearExpired();
    switch (route) {
      case '/control/state':
        return {
          engine: engine.account,
          error: engine.error,
          phase: tunnel.phase,
          url: tunnel.url,
          info: tunnel.message,
          saved: !!config.sealed,
          history: config.history,
          projects: config.projects,
          devices: config.devices
            .filter((d) => d.until > Date.now())
            .map(({ id, name, since, until }) => ({ id, name, since, until })),
          active: [...engine.live.values()].filter((r) => r.turn).length,
          pending:
            pending && !pending.approved
              ? { id: pending.id, code: pending.code, name: pending.name }
              : null,
          pair: pair ? { pin: pair.pin, qr: pair.qr, expires: pair.expires } : null,
        };
      case '/control/reconnect':
        await engine.ready();
        return {};
      case '/control/online': {
        const v = typeof b.token === 'string' ? b.token.trim() : '';
        if (v && !/^[a-z0-9_-]{20,240}$/i.test(v))
          throw new Problem('只需粘贴 Authtoken 本身，请勿粘贴整行命令。');
        if (!v && !config.sealed) throw new Problem('请先填写 ngrok Authtoken。');
        const secret = v || protect(config.sealed, true);
        if (v && config.sealed) {
          config.sealed = null;
          config.devices = [];
          config.resume = false;
          save();
        }
        tunnel.start(secret, b.remember === true);
        return {};
      }
      case '/control/off':
        config.resume = false;
        tunnel.stop();
        save();
        return {};
      case '/control/forget':
        tunnel.stop();
        config.devices = [];
        config.sealed = null;
        config.resume = false;
        save();
        return {};
      case '/control/pair':
        begin();
        return {};
      case '/control/cancel':
        pending = null;
        pair = null;
        return {};
      case '/control/approve':
        if (!pending || pending.id !== b.id) throw new Problem('配对已过期。');
        pending.approved = true;
        return {};
      case '/control/revoke':
        config.devices = config.devices.filter((d) => d.id !== b.id);
        save();
        notify({ type: 'sync' });
        return {};
      case '/control/recent':
        return { paths: await engine.recent() };
      case '/control/history': {
        if (engine.sending || [...engine.live.values()].some((r) => r.project === 'history' && r.turn))
          throw new Problem('请先停止正在执行的历史任务。');
        config.history = b.enabled === true;
        save();
        notify({ type: 'sync' });
        return {};
      }
      case '/control/add': {
        if (typeof b.path !== 'string' || !isAbsolute(b.path) || !/^([a-z]:[\\/])/i.test(b.path))
          throw new Problem('请填写本机项目文件夹的完整路径。');
        let dir;
        try {
          dir = realpathSync(b.path);
          if (!statSync(dir).isDirectory()) throw 0;
        } catch {
          throw new Problem('找不到这个文件夹。');
        }
        if (protectedDir(dir)) throw new Problem('请选择单独的工作目录，避开程序及配置文件夹。');
        if (config.projects.some((p) => norm(p.path) === norm(dir)))
          throw new Problem('此项目已经开放。');
        if (config.projects.length >= 30) throw new Problem('最多开放 30 个项目。');
        config.projects.push({ id: randomUUID(), path: dir });
        save();
        notify({ type: 'sync' });
        return {};
      }
      case '/control/remove':
        if (b.id === 'default') throw new Problem('默认目录不可移除。');
        if (engine.sending || [...engine.live.values()].some((r) => r.project === b.id && r.turn))
          throw new Problem('请先停止该项目中的任务。');
        config.projects = config.projects.filter((p) => p.id !== b.id);
        save();
        notify({ type: 'sync' });
        return {};
      case '/control/shutdown':
        if (engine.sending || [...engine.live.values()].some((r) => r.turn))
          throw new Problem('请先停止正在运行的任务。');
        setTimeout(() => {
          shutdown();
          process.exit(0);
        }, 250);
        return {};
      default:
        throw new Problem('无此操作', 404);
    }
  }
  const dedup = new Map();
  async function api(route, b, user, res) {
    switch (route) {
      case '/api/list': {
        const [result, catalog] = await Promise.all([
          engine.list(b.archived === true),
          engine.models().catch(() => null),
        ]);
        return { ...result, catalog };
      }
      case '/api/read':
        return engine.read(b.id, typeof b.cursor === 'string' ? b.cursor : null);
      case '/api/restore':
        return engine.restore(b.id);
      case '/api/send': {
        if (typeof b.request !== 'string' || !/^[a-f0-9-]{36}$/i.test(b.request))
          throw new Problem('无效的请求编号。');
        const key = (user.id || 'local') + b.request;
        if (!dedup.has(key)) {
          const job = engine.send(b, () => valid(user));
          dedup.set(key, job);
          setTimeout(() => dedup.delete(key), 120000).unref();
        }
        return dedup.get(key);
      }
      case '/api/stop':
        return engine.stop(b.id, b.turn);
      case '/api/answer':
        return engine.answer(b.id, b.key, b.values);
      case '/api/logout':
        if (!user.local) {
          config.devices = config.devices.filter((x) => x.id !== user.id);
          save();
          res.setHeader(
            'Set-Cookie',
            mobileCookie + '=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict',
          );
          notify({ type: 'sync' });
        }
        return {};
      default:
        throw new Problem('无此操作', 404);
    }
  }
  function check(req, admin, post) {
    const origin = admin ? local : tunnel.url;
    if (!origin || req.headers.host !== new URL(origin).host) throw new Problem('地址无效', 403);
    if (post && req.headers.origin !== origin) throw new Problem('来源无效', 403);
  }
  function server(admin) {
    const srv = http.createServer(
      { requestTimeout: 20000, headersTimeout: 12000, maxHeaderSize: 16384 },
      async (req, res) => {
        secure(res, admin ? local : tunnel?.url);
        try {
          const route = req.url.split('?')[0];
          check(req, admin, req.method === 'POST');
          if (req.method === 'GET') return files(res, route, admin);
          if (req.method !== 'POST') throw new Problem('请求类型无效', 405);
          if (route.startsWith('/control/') && admin)
            return send(res, await manage(route, await body(req)));
          if (!admin && route === '/auth/request') return pairRequest(req, res, await body(req));
          if (!admin && route === '/auth/check') return checkPair(res, await body(req));
          const user = auth(req, admin);
          if (!user) throw new Problem('请先配对这台手机。', 401);
          const b = await body(req);
          if (!valid(user)) throw new Problem('请重新配对。', 401);
          const data = await api(route, b, user, res);
          if (!valid(user) && route !== '/api/logout') throw new Problem('授权已撤销。', 401);
          send(res, data);
        } catch (e) {
          if (!res.headersSent)
            send(
              res,
              { error: e instanceof Problem ? e.message : '操作失败，请检查项目目录和本机服务。' },
              e.status || 500,
            );
          else res.destroy();
        }
      },
    );
    srv.on('upgrade', (req, socket, head) => {
      try {
        check(req, admin, true);
        const user = auth(req, admin);
        if (!user || req.url !== '/events') return socket.destroy();
        ws.handleUpgrade(req, socket, head, (c) => {
          c.id = user.id;
          c.local = admin;
          c.alive = true;
          c.on('error', () => c.terminate());
          c.on('pong', () => (c.alive = true));
          c.on('message', () => c.close());
          c.send(JSON.stringify({ type: 'ready' }));
        });
      } catch {
        socket.destroy();
      }
    });
    return srv;
  }
  const desktop = server(true),
    mobile = server(false);
  local = 'http://127.0.0.1:' + (await listen(desktop, port));
  const mobilePort = await listen(mobile, 0);
  tunnel = new Tunnel(
    mobilePort,
    () => {
      pending = null;
      pair = null;
      for (const c of ws.clients) if (!c.local) c.terminate();
    },
    (secret, remember) => {
      config.sealed = remember ? protect(secret) : null;
      config.resume = remember;
      save();
      if (!config.devices.some((d) => d.host === tunnel.url && d.until > Date.now())) begin();
    },
  );
  const heartbeat = setInterval(() => {
    for (const c of ws.clients) {
      if (!c.alive || !valid(c)) {
        c.terminate();
        continue;
      }
      c.alive = false;
      c.ping();
    }
  }, 25000);
  function shutdown() {
    clearInterval(heartbeat);
    tunnel.stop();
    engine.rpc.close();
    for (const c of ws.clients) c.terminate();
    ws.close();
    desktop.close();
    mobile.close();
  }
  engine.ready().catch(() => {});
  if (config.sealed && config.resume) {
    try {
      tunnel.start(protect(config.sealed, true), true);
    } catch (e) {
      tunnel.message = e.message;
      tunnel.phase = 'error';
    }
  }
  return { local, mobilePort, engine, tunnel, shutdown };
}
if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  start()
    .then((app) => {
      process.on('SIGINT', () => {
        app.shutdown();
        process.exit();
      });
      process.on('SIGTERM', () => {
        app.shutdown();
        process.exit();
      });
      console.log('Pocket Codex · ' + app.local);
    })
    .catch((e) => {
      console.error(e.code || '无法启动');
      process.exit(1);
    });
}
