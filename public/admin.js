'use strict';
const $ = (id) => document.getElementById(id),
  show = (id, yes) => ($(id).hidden = !yes);
let state = {},
  stopped = false,
  last = '',
  timer;
function tip(t) {
  $('toast').textContent = t;
  show('toast', true);
  clearTimeout(timer);
  timer = setTimeout(() => show('toast', false), 4500);
}
async function api(name, data = {}) {
  const res = await fetch('/control/' + name, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pocket': '1' },
    body: JSON.stringify(data),
  });
  const r = await res.json();
  if (!res.ok) throw new Error(r.error);
  return r;
}
async function action(name, data = {}) {
  try {
    await api(name, data);
    await refresh();
    return true;
  } catch (e) {
    tip(e.message);
    return false;
  }
}
function list(id, rows, empty) {
  const items = rows.map(([title, note, button, run]) => {
    const row = document.createElement('div');
    row.className = 'entry';
    const label = document.createElement('div'),
      strong = document.createElement('strong'),
      small = document.createElement('small');
    strong.textContent = title;
    small.textContent = note;
    label.append(strong, small);
    row.append(label);
    if (button) {
      const b = document.createElement('button');
      b.className = 'text danger';
      b.textContent = button;
      b.onclick = run;
      row.append(b);
    }
    return row;
  });
  if (!items.length) {
    let p = document.createElement('p');
    p.textContent = empty;
    items.push(p);
  }
  $(id).replaceChildren(...items);
}
function render(d) {
  if (state.saved !== d.saved) $('remember').checked = d.saved;
  state = d;
  $('allHistory').checked = !!d.history;
  $('scope').textContent = d.history
    ? '已配对设备可访问本机当前账号的 Codex 对话，续聊时可在原项目修改文件、执行命令。移除下方目录不会隐藏历史。'
    : '仅显示下方目录内的会话，手机任务可在这些目录中修改文件、执行命令。';
  const online = !!d.url,
    wait = d.phase === 'connecting';
  $('account').className = 'pill' + (d.engine ? ' ok' : '');
  $('account').textContent = d.engine ? 'Codex 已连接' : d.error ? 'Codex 未连接' : '正在连接 Codex';
  $('net').className = 'pill' + (d.phase === 'online' ? ' ok' : '');
  $('net').textContent =
    { online: '公网已连接', connecting: '公网连接中', reconnecting: '公网重连中', error: '连接失败' }[
      d.phase
    ] || '公网未连接';
  show('setup', !online && !wait);
  show('waiting', wait);
  show('linked', online);
  show('off', d.phase !== 'off');
  show('forget', d.saved);
  show('controls', d.saved || d.phase !== 'off');
  $('token').placeholder = d.saved ? '已加密保存，可留空直接连接' : '在此粘贴 Authtoken';
  $('url').textContent = d.url;
  show('pairBox', !!d.pair);
  show('approveBox', !!d.pending);
  show('armed', !d.pending && !d.pair);
  if (d.pair) {
    if ($('qr').getAttribute('src') !== d.pair.qr) $('qr').src = d.pair.qr;
    $('pin').textContent = d.pair.pin.slice(0, 4) + ' ' + d.pair.pin.slice(4);
    $('time').textContent =
      '仅限一次 · 剩余 ' + Math.max(0, Math.ceil((d.pair.expires - Date.now()) / 1000)) + ' 秒';
  } else {
    $('qr').removeAttribute('src');
    $('pin').textContent = '';
  }
  if (d.pending) {
    $('who').textContent = '确认登录 · ' + d.pending.name;
    $('checkCode').textContent = d.pending.code;
  }
  const issue = [d.error, d.info].filter(Boolean).join(' ');
  $('issue').textContent = issue;
  show('issue', !!issue);
  show('retry', !!d.error);
  const k = JSON.stringify([d.devices, d.projects]);
  if (k !== last) {
    last = k;
    $('count').textContent = d.devices.length;
    list(
      'projects',
      d.projects.map((p) => [
        p.path.split('\\').pop(),
        p.path,
        p.id === 'default' ? '' : '移除',
        () => {
          if (
            confirm(
              d.history
                ? '从新建任务的目录中移除？历史对话仍可继续。'
                : '停止对手机开放此项目？电脑文件会保留。',
            )
          )
            action('remove', { id: p.id });
        },
      ]),
    );
    list(
      'devices',
      d.devices.map((x) => [
        x.name,
        new Date(x.since).toLocaleString('zh-CN') +
          ' 登录 · ' +
          new Date(x.until).toLocaleDateString('zh-CN') +
          ' 到期',
        '撤销',
        () => {
          if (confirm('立即退出此设备？正在执行的任务会继续。')) action('revoke', { id: x.id });
        },
      ]),
      '暂无设备。扫码后在这里确认登录。',
    );
  }
  $('running').textContent = d.active ? '正在执行 ' + d.active + ' 项任务' : '本机服务运行中';
}
let seq = 0;
async function refresh() {
  if (stopped) return;
  const n = ++seq;
  try {
    const s = await api('state');
    if (n === seq) render(s);
  } catch {
    if (n === seq) {
      show('issue', true);
      $('issue').textContent = '本机服务已断开，请重新启动程序。';
      $('net').textContent = '本机服务离线';
      $('net').className = 'pill';
    }
  }
}
$('connect').onsubmit = async (e) => {
  e.preventDefault();
  $('online').disabled = true;
  const secret = $('token').value.trim();
  $('token').value = '';
  await action('online', { token: secret, remember: $('remember').checked });
  $('online').disabled = false;
};
$('add').onclick = async () => {
  show('addProject', true);
  $('path').focus();
  try {
    const data = await api('recent');
    $('recent').replaceChildren(...data.paths.map((p) => new Option(p, p)));
  } catch {
    tip('可手动输入项目路径。');
  }
};
$('allHistory').onchange = async () => {
  const enabled = $('allHistory').checked;
  if (!(await action('history', { enabled }))) $('allHistory').checked = !enabled;
};
$('back').onclick = () => show('addProject', false);
$('addProject').onsubmit = async (e) => {
  e.preventDefault();
  if (await action('add', { path: $('path').value.trim().replace(/^"|"$/g, '') })) {
    $('path').value = '';
    show('addProject', false);
  }
};
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(state.url);
    tip('已复制手机网址');
  } catch {
    tip('请选中并复制网址。');
  }
};
$('approve').onclick = () => action('approve', { id: state.pending?.id });
$('forget').onclick = () => {
  if (confirm('断开公网、忘记本机令牌并撤销所有手机登录？')) action('forget');
};
$('shutdown').onclick = async () => {
  if (!confirm('退出程序将同时断开手机连接。确定退出？')) return;
  try {
    await api('shutdown');
    stopped = true;
    document.querySelector('main').textContent = '程序已退出。双击 start.cmd 即可重新启动。';
  } catch (e) {
    tip(e.message);
  }
};
for (const [id, name] of Object.entries({
  off: 'off',
  retry: 'reconnect',
  pairNow: 'pair',
  reject: 'cancel',
  cancelPair: 'cancel',
}))
  $(id).onclick = () => action(name);
refresh();
setInterval(refresh, 2000);
