'use strict';
const $ = (id) => document.getElementById(id),
  show = (id, yes) => ($(id).hidden = !yes);
const local = location.pathname === '/phone';
const ticket = new URLSearchParams(location.hash.slice(1)).get('p');
if (location.hash) history.replaceState(null, '', location.pathname);
let projects = [],
  threads = [],
  current = null,
  socket,
  watch,
  retry,
  timer,
  loading = false,
  busy = false,
  active = false,
  branch = false,
  pairing = false,
  opening = 0;
const drafts = new Map();
let catalog = null,
  prefSignature = '';
const overrides = new Map();
const effortNames = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高 Max',
  ultra: 'Ultra',
  persistent: '持久',
};
function prefs() {
  return { model: $('model').value, effort: $('effort').value, speed: $('speed').value };
}
function savedChoice() {
  try {
    return JSON.parse(localStorage.getItem('pocket-model')) || {};
  } catch {
    return {};
  }
}
function rememberChoice() {
  const v = prefs();
  overrides.set(draftKey(), v);
  if (!current)
    try {
      localStorage.setItem('pocket-model', JSON.stringify({ model: v.model, effort: v.effort }));
    } catch {}
}
function setLevels(m, effort, speed) {
  const levels = m.efforts;
  $('effort').replaceChildren(
    ...(levels.length
      ? levels.map((x) => new Option(effortNames[x] || x, x))
      : [new Option('默认', '')]),
  );
  $('effort').value = levels.includes(effort)
    ? effort
    : levels.includes(m.standard)
      ? m.standard
      : levels[0] || '';
  show('speedBox', m.fast);
  $('settings').classList.toggle('two', !m.fast);
  $('speed').value = m.fast && speed ? speed : '';
}
function drawPrefs() {
  const available = !!catalog?.choices?.length;
  show('settings', available && !current?.archived);
  show('retryModels', !available && !current?.archived);
  if (!available) return;
  const key = draftKey();
  const v = (!current?.turn && overrides.get(key)) || current || savedChoice();
  const m =
    catalog.choices.find((m) => m.id === v.model) ||
    catalog.choices.find((m) => m.id === catalog.model) ||
    catalog.choices[0];
  const effort = v.effort || (!current && m.id === catalog.model ? catalog.effort : m.standard);
  const sig = JSON.stringify([key, m.id, effort, v.speed, !!current?.turn, catalog]);
  if (prefSignature !== sig) {
    prefSignature = sig;
    $('model').replaceChildren(...catalog.choices.map((x) => new Option(x.name, x.id)));
    $('model').value = m.id;
    setLevels(m, effort, v.speed);
  }
  for (const id of ['model', 'effort', 'speed'])
    $(id).disabled = loading || busy || !!current?.turn || (id === 'effort' && !m.efforts.length);
}
$('model').onchange = () => {
  const m = catalog.choices.find((x) => x.id === $('model').value);
  setLevels(m, $('effort').value, '');
  rememberChoice();
  frame();
};
$('effort').onchange = () => {
  if ($('effort').value === 'ultra') tip('Ultra 允许 Codex 自动分派任务，可能增加用量。');
  if ($('effort').value === 'persistent') tip('持久模式适用于长任务，请保持电脑在线。');
  rememberChoice();
  frame();
};
$('speed').onchange = () => {
  if ($('speed').value === 'priority' && !confirm('快速模式会消耗更多用量。仅为下一轮启用？'))
    $('speed').value = '';
  rememberChoice();
  frame();
};
$('retryModels').onclick = () =>
  refresh()
    .then(() => {
      drawPrefs();
      if (!catalog?.choices?.length) tip('未能获取模型，请稍后重试。');
    })
    .catch((e) => tip(e.message));
let archived = false,
  allHistory = false,
  refreshId = 0;
const el = (name, cls = '', text = '') => {
  const node = document.createElement(name);
  node.className = cls;
  node.textContent = text;
  return node;
};
const label = (p) => projects.find((x) => x.id === p)?.name || '项目';
function tip(s) {
  $('toast').textContent = s;
  show('toast', true);
  clearTimeout(timer);
  timer = setTimeout(() => show('toast', false), 4800);
}
async function api(path, obj = {}) {
  let res, data;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pocket': '1' },
      body: JSON.stringify(obj),
      signal: AbortSignal.timeout(58000),
    });
    data = await res.json();
  } catch {
    throw new Error('未收到电脑回应，请检查连接并刷新任务状态。');
  }
  if (res.status === 401) {
    gate();
    throw Object.assign(new Error(data.error), { auth: true });
  }
  if (!res.ok) throw new Error(data.error || '操作失败');
  return data;
}
function gate() {
  active = false;
  clearTimeout(retry);
  clearInterval(watch);
  dropSocket();
  if ($('drawer').open) $('drawer').close();
  current = null;
  threads = [];
  projects = [];
  drafts.clear();
  overrides.clear();
  catalog = null;
  prefSignature = '';
  $('input').value = '';
  for (const key of ['threads', 'messages', 'question', 'project']) $(key).replaceChildren();
  show('chat', false);
  show('login', true);
  show('loading', false);
  show('pair', true);
  show('confirm', false);
  show('again', false);
}
function problem(text, retry = false) {
  $('problem').textContent = text;
  show('problem', !!text);
  show('again', retry);
}
async function requestPair(data) {
  if (pairing) return;
  pairing = true;
  problem('');
  try {
    const r = await api('/auth/request', data);
    $('pin').value = '';
    show('pair', false);
    show('confirm', true);
    $('verify').textContent = r.code;
    const limit = Date.now() + 125000;
    while (Date.now() < limit) {
      await new Promise((r) => setTimeout(r, 2000));
      const check = await api('/auth/check', { secret: r.secret });
      if (check.ok) {
        await enter();
        return;
      }
    }
    throw new Error('配对超时，请在电脑上重新发起。');
  } catch (e) {
    gate();
    problem(e.message);
  } finally {
    pairing = false;
  }
}
$('pairForm').onsubmit = (e) => {
  e.preventDefault();
  requestPair({ pin: $('pin').value.replace(/\s/g, '') });
};
$('again').onclick = () => location.reload();
function drawList() {
  const sel = $('project'),
    old = current?.project || sel.value;
  sel.replaceChildren(...projects.map((p) => new Option(p.name, p.id)));
  if (projects.some((p) => p.id === old)) sel.value = old;
  if (current?.project === 'history') {
    sel.add(new Option(current.fallback ? '手机任务 · 分支' : current.folder, 'history'));
    sel.value = 'history';
  }
  $('listTitle').textContent = allHistory ? '全部对话' : '项目对话';
  const q = $('search').value.trim().toLowerCase();
  const filtered = threads.filter((t) =>
    (t.title + ' ' + (t.folder || label(t.project))).toLowerCase().includes(q),
  );
  const rows = filtered.map((t) => {
    const row = el('button', 'thread' + (t.id === current?.id ? ' active' : ''));
    const when = new Date(t.updated).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    row.append(
      el('b', '', t.title),
      el('small', '', (t.folder || label(t.project)) + ' · ' + (t.busy ? '执行中' : when)),
    );
    row.onclick = () => openThread(t.id);
    return row;
  });
  $('threads').replaceChildren(
    ...(rows.length
      ? rows
      : [el('p', '', q ? '没有匹配的对话。' : archived ? '没有已归档的对话。' : '暂无对话。')]),
  );
}
async function refresh() {
  const request = ++refreshId;
  const d = await api('/api/list', { archived });
  if (refreshId !== request) return;
  projects = d.projects;
  threads = d.threads;
  allHistory = d.allHistory;
  catalog = d.catalog;
  if (
    current &&
    !(allHistory && current.project === 'history') &&
    !projects.some((p) => p.id === current.project)
  )
    fresh();
  drawList();
  drawPrefs();
}
function dropSocket() {
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
}
function link(text, ok = false) {
  $('connection').textContent = text;
  $('connection').className = ok ? 'ok' : '';
}
function connect() {
  if (!active) return;
  dropSocket();
  clearTimeout(retry);
  const ws = (socket = new WebSocket(
    (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/events',
  ));
  ws.onmessage = async (e) => {
    if (socket !== ws) return;
    const d = JSON.parse(e.data);
    if (d.type === 'ready') {
      link(local ? '本机试聊' : '电脑在线', true);
      if (current?.turn) reloadThread();
    }
    if (d.type === 'sync') {
      try {
        await refresh();
      } catch {}
      return;
    }
    if (d.type !== 'change') return;
    const t = threads.find((t) => t.id === d.id);
    if (t) {
      t.busy = !!d.turn;
      t.updated = d.updated;
      t.title = d.title;
    } else if (!archived)
      threads.unshift({
        id: d.id,
        project: d.project,
        folder: d.folder,
        title: d.title,
        busy: !!d.turn,
        updated: d.updated,
      });
    threads.sort((a, b) => b.updated - a.updated);
    if ($('drawer').open) drawList();
    if (current?.id !== d.id) return;
    const stick = nearEnd();
    Object.assign(current, {
      turn: d.turn,
      notice: d.notice,
      question: d.question,
      title: d.title,
      model: d.model,
      effort: d.effort,
      speed: d.speed,
    });
    for (const m of d.items) {
      const i = current.items.findIndex((x) => x.id === m.id);
      if (i < 0) current.items.push(m);
      else current.items[i] = m;
      bubble(m);
    }
    frame();
    if (stick) bottom();
  };
  ws.onclose = () => {
    if (!active || socket !== ws) return;
    link('连接中断 · 正在重连');
    retry = setTimeout(async () => {
      try {
        await refresh();
        await reloadThread();
      } catch {}
      if (active) connect();
    }, 4500);
  };
}
async function enter(first = false) {
  show('loading', true);
  show('pair', false);
  show('confirm', false);
  problem('');
  try {
    await refresh();
    active = true;
    show('login', false);
    show('chat', true);
    show('logout', true);
    $('logout').textContent = local ? '返回电脑控制台' : '退出此设备';
    fresh();
    connect();
    const recent = sessionStorage.getItem('pocket-current');
    if (recent) await openThread(recent);
    clearInterval(watch);
    watch = setInterval(() => {
      if (active && !document.hidden && current?.turn) reloadThread();
    }, 35000);
  } catch (e) {
    if (e.auth) {
      if (first && ticket) await requestPair({ ticket });
      return;
    }
    show('loading', false);
    problem(e.message, true);
  }
}
function draftKey() {
  return current?.id || 'new';
}
function saveDraft() {
  drafts.set(draftKey(), $('input').value);
}
function resize() {
  const box = $('input');
  box.style.height = 'auto';
  box.style.height = Math.min(180, box.scrollHeight) + 'px';
  $('send').disabled = loading || busy || !box.value.trim();
}
function fresh() {
  ++opening;
  loading = false;
  branch = false;
  saveDraft();
  current = null;
  $('input').value = drafts.get('new') || '';
  $('drawer').close();
  drawList();
  render();
  resize();
}
function nearEnd() {
  const s = $('stream');
  return s.scrollHeight - s.clientHeight - s.scrollTop < 100;
}
function bottom() {
  requestAnimationFrame(() => {
    $('stream').scrollTop = $('stream').scrollHeight;
  });
}
function format(node, raw) {
  // Construct only text and a small set of formatting elements, never model HTML.
  const tick = String.fromCharCode(96),
    fence = tick.repeat(3);
  const chunks = raw.split(fence);
  chunks.forEach((part, n) => {
    if (n % 2) {
      node.append(el('pre', '', part.replace(/^[\w+#.-]*\n/, '').trimEnd()));
      return;
    }
    const inline = part
      .replace(/^#{1,4} (.*)$/gm, '**$1**')
      .split(/(\*\*[^*\n]{1,300}\*\*|\x60[^\x60\n]{1,400}\x60)/g);
    for (const p of inline) {
      if (p.startsWith('**') && p.endsWith('**') && p.length >= 5)
        node.append(el('strong', '', p.slice(2, -2)));
      else if (p[0] === tick && p.at(-1) === tick && p.length > 2)
        node.append(el('code', '', p.slice(1, -1)));
      else node.append(document.createTextNode(p));
    }
  });
}
const bubbles = new Map();
function bubble(m) {
  let node = bubbles.get(m.id);
  if (!node) {
    node = el('div');
    bubbles.set(m.id, node);
    $('messages').append(node);
  }
  node.hidden = !m.text;
  node.className = 'bubble ' + m.role;
  node.replaceChildren();
  if (m.role === 'user' || m.role === 'activity') node.textContent = m.text;
  else format(node, m.text);
}
function question(q) {
  const form = $('question');
  show('question', !!q);
  if (!q) {
    form.dataset.id = '';
    form.replaceChildren();
    return;
  }
  if (form.dataset.id === String(q.id)) return;
  form.dataset.id = String(q.id);
  form.replaceChildren();
  const fields = [];
  for (const x of q.questions) {
    const field = el('input');
    field.required = true;
    field.placeholder = '输入回答';
    field.maxLength = 4000;
    fields.push([x.id, field]);
    form.append(el('strong', '', x.text), el('br'));
    for (const o of x.options) {
      const choice = el('button', 'outline', o);
      choice.type = 'button';
      choice.onclick = () => (field.value = o);
      form.append(choice);
    }
    form.append(field);
  }
  form.append(el('button', 'solid', '提交回答'));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/answer', {
        id: current.id,
        key: q.id,
        values: Object.fromEntries(fields.map(([k, v]) => [k, v.value])),
      });
      question(null);
    } catch (err) {
      tip(err.message);
    }
  };
}
function frame() {
  drawPrefs();
  const running = !!current?.turn;
  $('title').textContent = branch ? '新分支 · ' + current.title : current?.title || '新对话';
  show('welcome', !current && !loading);
  show('more', !!current?.cursor);
  show('fork', !!current && !running && !current.archived && !current.fallback);
  show('stop', running);
  $('fork').textContent = branch ? '取消分支' : '另开分支';
  $('project').disabled = !!current || loading || busy;
  if (current) $('project').value = current.project;
  $('hint').textContent = branch
    ? '发送后将复制当前对话，原对话保留'
    : running
      ? '本轮执行中，可补充要求 · 结束后可切换模型'
      : '项目内可写 · 电脑执行';
  show('restore', !!current?.archived);
  show('messageForm', !current?.archived);
  if (current?.fallback) $('hint').textContent = '原目录受保护或不可用 · 发送后在手机任务中另开分支';
  if (current && !branch && !running) $('hint').textContent = '直接发送可继续原对话 · 原项目内可写';
  if (current?.archived) $('hint').textContent = '已归档 · 恢复后可继续发送消息';
  $('input').placeholder = running ? '补充任务要求…' : '给 Codex 发消息…';
  $('status').textContent = loading
    ? '正在读取对话…'
    : busy
      ? '正在提交…'
      : current?.question
        ? '等待你回答'
        : 'Codex 正在处理…';
  show('status', !!(running || busy || loading));
  $('notice').textContent = current?.notice || '';
  show('notice', !!current?.notice);
  question(current?.question);
  $('send').disabled = busy || loading || !$('input').value.trim();
}
function render(scroll = true) {
  $('messages').replaceChildren();
  bubbles.clear();
  for (const m of current?.items || []) bubble(m);
  frame();
  if (scroll) bottom();
}
async function openThread(id) {
  const request = ++opening;
  $('drawer').close();
  saveDraft();
  loading = true;
  frame();
  try {
    const t = await api('/api/read', { id });
    if (request !== opening) return;
    current = t;
    branch = !!(t.fallback && !t.archived);
    loading = false;
    sessionStorage.setItem('pocket-current', id);
    $('input').value = drafts.get(id) || '';
    drawList();
    render();
    resize();
  } catch (e) {
    if (request === opening) {
      loading = false;
      frame();
      tip(e.message);
    }
  }
}
async function reloadThread() {
  if (!active || !current || busy || loading) return;
  const id = current.id;
  try {
    const d = await api('/api/read', { id });
    if (current?.id !== id || loading || busy) return;
    const stick = nearEnd();
    const last = current.items.at(-1);
    if (
      current.turn !== d.turn ||
      last?.id !== d.items.at(-1)?.id ||
      last?.text !== d.items.at(-1)?.text
    ) {
      current = d;
      render(stick);
    }
  } catch (e) {
    if (active) tip(e.message);
  }
}
$('more').onclick = async () => {
  const t = current,
    old = $('stream').scrollHeight;
  $('more').disabled = true;
  try {
    const d = await api('/api/read', { id: t.id, cursor: t.cursor });
    if (current !== t) return;
    t.cursor = d.cursor;
    t.items = [...d.items, ...t.items];
    render(false);
    $('stream').scrollTop += $('stream').scrollHeight - old;
  } catch (e) {
    tip(e.message);
  } finally {
    $('more').disabled = false;
  }
};
$('input').oninput = resize;
$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault();
    $('messageForm').requestSubmit();
  }
};
$('messageForm').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('input').value.trim(),
    old = current,
    id = current?.id,
    project = $('project').value;
  if (busy || loading || !text) return;
  busy = true;
  frame();
  bottom();
  try {
    const selection = !current?.turn && catalog?.choices?.length ? prefs() : {};
    const result = await api('/api/send', {
      text,
      id,
      project,
      fork: branch,
      expected: current?.turn,
      request: crypto.randomUUID(),
      ...selection,
    });
    overrides.delete(id || 'new');
    prefSignature = '';
    if (current === old && $('input').value.trim() === text) {
      $('input').value = '';
      drafts.delete(draftKey());
      resize();
    }
    if (current === old) {
      selectTab(false);
      await openThread(result.id);
    }
    await refresh();
  } catch (err) {
    tip(err.message);
  } finally {
    busy = false;
    frame();
    resize();
  }
};
$('stop').onclick = async () => {
  $('stop').disabled = true;
  try {
    await api('/api/stop', { id: current.id, turn: current.turn });
    tip('已请求停止。');
  } catch (e) {
    tip(e.message);
    reloadThread();
  } finally {
    $('stop').disabled = false;
  }
};
$('restore').onclick = async () => {
  if (!current?.archived || !confirm('这段对话会在电脑 Codex 中取消归档，回到最近对话列表。确认恢复？'))
    return;
  const id = current.id;
  $('restore').disabled = true;
  try {
    await api('/api/restore', { id });
    selectTab(false);
    await refresh();
    await openThread(id);
  } catch (e) {
    tip(e.message);
  } finally {
    $('restore').disabled = false;
  }
};
$('fork').onclick = () => {
  branch = !branch;
  frame();
  $('input').focus();
};
function selectTab(a) {
  archived = a;
  $('archive').classList.toggle('selected', a);
  $('normal').classList.toggle('selected', !a);
}
async function switchTab(a) {
  if (a === archived) return;
  selectTab(a);
  $('threads').textContent = '正在读取…';
  try {
    await refresh();
  } catch (e) {
    $('threads').textContent = e.message;
  }
}
$('search').oninput = drawList;
$('normal').onclick = () => switchTab(false);
$('archive').onclick = () => switchTab(true);
$('menu').onclick = $('history').onclick = () => {
  drawList();
  $('drawer').showModal();
  refresh().catch((e) => {
    $('threads').textContent = e.message;
  });
};
$('dismiss').onclick = () => $('drawer').close();
$('drawer').onclick = (e) => {
  if (e.clientX > $('drawer').getBoundingClientRect().right) $('drawer').close();
};
$('refresh').onclick = async () => {
  try {
    await refresh();
    await reloadThread();
  } catch (e) {
    $('drawer').close();
    tip(e.message);
  }
};
$('logout').onclick = async () => {
  if (local) {
    location.href = '/';
    return;
  }
  if (confirm('退出后需要重新在电脑上配对。确定退出？')) {
    try {
      await api('/api/logout');
      gate();
    } catch (e) {
      $('drawer').close();
      tip(e.message);
    }
  }
};
$('create').onclick = $('new').onclick = () => {
  sessionStorage.removeItem('pocket-current');
  fresh();
  $('input').focus();
};
for (const btn of $('prompts').children)
  btn.onclick = () => {
    $('input').value = btn.textContent;
    resize();
    $('input').focus();
  };
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden && active) {
    connect();
    try {
      await refresh();
      await reloadThread();
    } catch {}
  }
});
window.addEventListener('online', () => {
  if (active) connect();
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
enter(true);
