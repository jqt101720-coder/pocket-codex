import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join, resolve, basename } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

export class Problem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export const norm = (s) =>
  resolve(s)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase();
const trim = (s, n) => String(s || '').slice(0, n);
const cleanTitle = (s) =>
  trim(
    String(s || '')
      .replace(/\s+/g, ' ')
      .trim(),
    50,
  ) || '新对话';
export const ps = join(
  process.env.SystemRoot,
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
export function cleanEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !/^(CODEX_|NGROK_|TUNNEL_|OPENAI_API_KEY|NODE_OPTIONS|PSModulePath|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN)/i.test(
          k,
        ),
    ),
  );
}
function executable() {
  const app = process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (app && existsSync(app) && basename(app).toLowerCase() === 'codex.exe') return app;
  try {
    const dir = execFileSync(
      ps,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation',
      ],
      { env: cleanEnv(), windowsHide: true, timeout: 15000, encoding: 'utf8' },
    ).trim();
    const file = join(dir, 'app', 'resources', 'codex.exe');
    if (dir && existsSync(file)) return file;
  } catch {}
  for (const folder of process.env.PATH.split(';')) {
    if (/^[A-Za-z]:[\\/]/.test(folder) && existsSync(join(folder, 'codex.exe')))
      return join(folder, 'codex.exe');
  }
  throw new Problem('找不到 Codex。请先安装并打开 Windows 版 Codex。');
}

// The browser never receives the raw JSON-RPC channel, tool output, or login details.
class AppServer {
  constructor(cwd, event, offline) {
    Object.assign(this, { cwd, event, offline, seq: 0, pending: new Map() });
  }
  async connect() {
    if (this.starting) return this.starting;
    this.starting = this.open().catch((e) => {
      this.starting = null;
      this.child?.kill();
      throw e;
    });
    return this.starting;
  }
  async open() {
    const file = executable();
    const child = (this.child = spawn(file, ['app-server', '--stdio'], {
      cwd: this.cwd,
      windowsHide: true,
      env: cleanEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
    }));
    const down = () => {
      if (this.child !== child) return;
      this.child = null;
      this.starting = null;
      for (const { reject, timeout } of this.pending.values()) {
        clearTimeout(timeout);
        reject(new Problem('Codex 进程已断开，请重新连接。', 503));
      }
      this.pending.clear();
      this.offline();
    };
    child.on('error', down);
    child.on('exit', down);
    child.stdin.on('error', down);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.method) {
        if (m.id != null) this.answer(m);
        else this.event(m.method, m.params || {});
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timeout);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
    });
    await this.call('initialize', {
      clientInfo: { name: 'pocket_codex', title: 'Pocket Codex', version: '0.1.0' },
      capabilities: {},
    });
    this.send({ method: 'initialized' });
    const { account } = await this.call('account/read', { refreshToken: false });
    if (!account) throw new Problem('请在电脑的 Codex 中登录，再点击重新连接。', 503);
    return account.type === 'chatgpt' ? 'ChatGPT' : 'Codex';
  }
  send(msg) {
    this.child?.stdin.write(JSON.stringify(msg) + '\n');
  }
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Problem('Codex 尚未连接', 503));
      const id = ++this.seq;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Problem('Codex 响应超时，请先刷新检查任务状态。', 504));
      }, 45000);
      this.pending.set(id, { resolve, reject, timeout });
      this.send({ method, id, params });
    });
  }
  answer({ id, method, params }) {
    const deny = {
      'item/commandExecution/requestApproval': { decision: 'decline' },
      'item/fileChange/requestApproval': { decision: 'decline' },
      'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
      'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
      applyPatchApproval: { decision: 'denied' },
      execCommandApproval: { decision: 'denied' },
    };
    if (method === 'item/tool/requestUserInput' && this.event('question', { ...params, requestId: id }))
      return;
    if (Object.hasOwn(deny, method)) this.send({ id, result: deny[method] });
    else this.send({ id, error: { code: -32601, message: 'Unavailable in mobile session' } });
  }
  close() {
    this.child?.stdin.end();
    this.child?.kill();
  }
}

function message(item) {
  const { type, id } = item;
  let role = 'activity',
    text = '';
  if (type === 'userMessage') {
    role = 'user';
    text = item.content.map((x) => (x.type === 'text' ? x.text : '[附件]')).join('\n');
  } else if (type === 'agentMessage' || type === 'plan') {
    role = item.phase === 'commentary' || type === 'plan' ? 'note' : 'assistant';
    text = item.text;
  } else if (type === 'commandExecution')
    text =
      item.status === 'inProgress' ? '正在运行命令' : item.exitCode === 0 ? '已运行命令' : '命令未完成';
  else if (type === 'fileChange')
    text =
      (item.status === 'inProgress' ? '正在编辑 ' : '文件变动 · ') +
      item.changes.map((f) => basename(f.path)).join('、');
  else if (type === 'webSearch') text = '搜索网页';
  else if (type === 'mcpToolCall') text = '使用工具 · ' + item.tool;
  else return null;
  return { id, role, text: trim(text, 64000) };
}
function friendly(e) {
  if (e instanceof Problem) return e;
  const s = String(e.message);
  if (/lock|already.*(use|open|active)|writer|busy/i.test(s))
    return new Problem('该对话正由电脑端占用。可以等它释放，或点「另开分支」接着聊。', 409);
  if (/login|auth|account|401/i.test(s)) return new Problem('请在电脑上重新登录 Codex。', 503);
  if (/not found|missing.*thread/i.test(s)) return new Problem('找不到这段对话，请刷新列表。', 404);
  return new Problem('Codex 暂时无法处理，请检查电脑端的登录、网络和项目权限。', 503);
}
export class Engine {
  constructor(projects, notify, allHistory = () => false, protectedDir = () => false) {
    this.projects = projects;
    this.notify = notify;
    this.allHistory = allHistory;
    this.protectedDir = protectedDir;
    this.rpc = new AppServer(
      projects()[0].path,
      (m, p) => this.event(m, p),
      () => this.reset(),
    );
    this.live = new Map();
    this.account = '';
    this.error = '';
    this.sending = false;
  }
  reset() {
    this.account = '';
    this.catalog = null;
    this.error = 'Codex 已断开';
    this.live.clear();
    this.notify({ type: 'sync' });
  }
  async ready() {
    try {
      this.account = await this.rpc.connect();
      this.error = '';
    } catch (e) {
      this.error = friendly(e).message;
      throw friendly(e);
    }
  }
  async call(method, params) {
    await this.ready();
    try {
      return await this.rpc.call(method, params);
    } catch (e) {
      throw friendly(e);
    }
  }
  project(id) {
    const p = this.projects().find((p) => p.id === id);
    if (!p) throw new Problem('电脑未开放此项目。', 403);
    return p;
  }
  async recent() {
    const { data } = await this.call('thread/list', {
      currentAccountOnly: true,
      sortKey: 'updated_at',
      limit: 75,
      useStateDbOnly: true,
    });
    return [...new Set(data.filter((t) => !t.parentThreadId).map((t) => t.cwd))].filter(
      (x) => x && existsSync(x),
    );
  }
  async models() {
    if (this.catalog && this.catalog.until > Date.now()) return this.catalog.value;
    const choices = [];
    let cursor = null;
    do {
      const page = await this.call('model/list', { includeHidden: false, limit: 100, cursor });
      for (const m of page.data) {
        if (m.hidden || !m.model) continue;
        choices.push({
          id: m.model,
          name: m.displayName || m.model,
          standard: m.defaultReasoningEffort,
          efforts: m.supportedReasoningEfforts.map((o) => o.reasoningEffort),
          fast: m.serviceTiers?.some((t) => t.id === 'priority') || false,
          isDefault: !!m.isDefault,
        });
      }
      if (cursor === page.nextCursor) break;
      cursor = page.nextCursor;
    } while (cursor);
    const { config } = await this.call('config/read', {
      includeLayers: false,
      excludeOrigins: true,
    }).catch(() => ({ config: {} }));
    const m =
      choices.find((m) => m.id === config.model) || choices.find((m) => m.isDefault) || choices[0];
    const value = {
      choices,
      model: m?.id,
      effort: m?.efforts.includes(config.model_reasoning_effort)
        ? config.model_reasoning_effort
        : m?.standard,
    };
    this.catalog = { value, until: Date.now() + 120000 };
    return value;
  }
  async preferences(model, effort, speed) {
    if (!model && !effort && !speed) return {};
    const m = (await this.models()).choices.find((m) => m.id === model);
    if (!m) throw new Problem('该模型不在本机当前可选列表中，请刷新后重试。');
    if (effort && !m.efforts.includes(effort)) throw new Problem('当前模型不支持此思考强度。');
    if (speed && speed !== 'default' && !(speed === 'priority' && m.fast))
      throw new Problem('该模型不支持当前速度。');
    return {
      model: m.id,
      ...(effort ? { effort } : {}),
      ...(speed ? { serviceTierForTurn: speed } : {}),
    };
  }
  // An existing thread can use only the cwd that Codex itself recorded. This
  // never adds that directory to the set available for new mobile tasks.
  row(t, archived) {
    if (!t?.cwd || t.ephemeral || t.parentThreadId) return null;
    const p = this.projects().find((p) => norm(p.path) === norm(t.cwd));
    if (!p && !this.allHistory()) return null;
    return {
      id: t.id,
      project: p?.id || 'history',
      folder: basename(t.cwd) || '原项目',
      model: t.model,
      effort: t.reasoningEffort,
      title: cleanTitle(t.name || t.preview),
      updated: t.updatedAt * 1000,
      archived,
    };
  }
  query(archived = false) {
    return {
      currentAccountOnly: true,
      archived,
      modelProviders: [],
      sortKey: 'updated_at',
      limit: 100,
      useStateDbOnly: true,
      ...(this.allHistory() ? {} : { cwd: this.projects().map((p) => p.path) }),
    };
  }
  async list(archive = false) {
    const rows = new Map(),
      projects = this.projects();
    let cursor = null;
    do {
      const page = await this.call('thread/list', { ...this.query(archive), cursor });
      for (const t of page.data) {
        const row = this.row(t, archive);
        if (row) rows.set(t.id, row);
      }
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (cursor);
    if (!archive)
      for (const [id, r] of this.live) {
        if (this.allHistory() || projects.some((p) => p.id === r.project))
          rows.set(id, {
            id,
            project: r.project,
            folder: r.folder,
            title: r.title,
            updated: r.updated,
            busy: !!r.turn,
          });
      }
    return {
      allHistory: this.allHistory(),
      projects: projects.map(({ id, path }) => ({ id, name: basename(path) })),
      threads: [...rows.values()].sort((a, b) => b.updated - a.updated),
    };
  }
  async allowed(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Problem('无效对话', 403);
    const live = this.live.get(id);
    if (live && (this.allHistory() || this.projects().some((p) => p.id === live.project))) {
      return {
        id,
        project: live.project,
        folder: live.folder,
        path: live.path,
        title: live.title,
        updated: live.updated,
      };
    }
    for (const archived of [false, true]) {
      const { data } = await this.call('thread/list', {
        ...this.query(archived),
        includedThreadIds: [id],
      });
      const thread = data.find((t) => t.id === id);
      const row = this.row(thread, archived);
      if (row) return { ...row, path: thread.cwd };
    }
    throw new Problem('当前账号无法访问该对话，或电脑已关闭历史对话。', 403);
  }
  fallback(path) {
    try {
      return (
        !/^[a-z]:[\\/]/i.test(path) || this.protectedDir(path) || norm(realpathSync(path)) !== norm(path)
      );
    } catch {
      return true;
    }
  }
  async read(id, cursor) {
    const { path, ...t } = await this.allowed(id);
    const r = this.live.get(id);
    if (r && !cursor) return this.snapshot(r);
    const page = await this.history(id, cursor);
    if (!this.allHistory()) this.project(t.project);
    return { ...t, ...page, busy: false, turn: null, fallback: this.fallback(path) };
  }
  async history(threadId, cursor) {
    const page = await this.call('thread/items/list', {
      threadId,
      sortDirection: 'desc',
      limit: 100,
      cursor: cursor || null,
    });
    const items = page.data
      .map((x) => message(x.item))
      .filter((m) => m && m.role !== 'activity')
      .reverse();
    return { items, cursor: page.nextCursor };
  }
  async restore(id) {
    const old = await this.allowed(id);
    if (old.archived) await this.call('thread/unarchive', { threadId: id });
    this.notify({ type: 'sync' });
    return { id };
  }
  snapshot(r) {
    const { id, project, title, updated, turn, items, cursor, model, notice, question } = r;
    return {
      id,
      project,
      folder: r.folder,
      title,
      updated,
      turn,
      items,
      cursor,
      model,
      effort: r.effort,
      speed: r.speed,
      notice,
      question,
      busy: !!turn,
    };
  }
  changed(r) {
    if (r.scheduled) return;
    r.scheduled = setTimeout(() => {
      r.scheduled = null;
      if (
        this.live.get(r.id) === r &&
        (this.allHistory() || this.projects().some((p) => p.id === r.project))
      )
        this.notify({
          type: 'change',
          id: r.id,
          project: r.project,
          folder: r.folder,
          model: r.model,
          effort: r.effort,
          speed: r.speed,
          turn: r.turn,
          title: r.title,
          updated: r.updated,
          notice: r.notice,
          question: r.question,
          items: [...r.changed.values()],
        });
      r.changed.clear();
    }, 180);
  }
  event(method, p) {
    if (method === 'account/updated') this.catalog = null;
    const r = this.live.get(p.threadId);
    if (!r) return;
    const upsert = (m) => {
      if (!m) return;
      const i = r.items.findIndex((x) => x.id === m.id);
      if (i < 0) r.items.push(m);
      else r.items[i] = m;
      r.changed.set(m.id, m);
    };
    if (method === 'thread/settings/updated') {
      r.model = p.threadSettings.model;
      r.effort = p.threadSettings.effort;
    } else if (method === 'model/rerouted') {
      r.model = p.toModel;
      r.notice = 'Codex 本轮已切换至 ' + p.toModel;
    } else if (method === 'turn/started') {
      r.turn = p.turn.id;
      r.notice = '';
    } else if (method === 'turn/completed') {
      if (r.turn && r.turn !== p.turn.id) return;
      r.turn = null;
      r.question = null;
      r.speed = null;
      r.completed = p.turn.id;
      r.notice =
        p.turn.status === 'interrupted'
          ? '已停止任务'
          : p.turn.status === 'failed'
            ? this.taskError(p.turn.error)
            : '';
      r.updated = Date.now();
      this.scheduleRelease(r);
    } else if (method === 'item/agentMessage/delta') {
      const prev = r.items.find((x) => x.id === p.itemId);
      upsert({
        id: p.itemId,
        role: prev?.role || 'assistant',
        text: trim((prev?.text || '') + p.delta, 64000),
      });
    } else if (method === 'item/started' || method === 'item/completed') {
      const m = message(p.item);
      if (!m) return;
      upsert(m);
    } else if (method === 'question') {
      if (!p.questions?.length || p.questions.some((q) => q.isSecret) || r.question) return false;
      r.question = {
        id: p.requestId,
        questions: p.questions.map((q) => ({
          id: q.id,
          text: q.question,
          options: q.options?.map((o) => o.label) || [],
        })),
      };
    } else if (method === 'serverRequest/resolved' && r.question?.id === p.requestId) r.question = null;
    else if (method === 'thread/name/updated' && p.threadName) r.title = cleanTitle(p.threadName);
    else return;
    this.changed(r);
    return true;
  }
  taskError(err) {
    const s = String(err?.message || '');
    if (/quota|limit|usage|429/i.test(s)) return 'Codex 用量或请求已达限制。请查看电脑端额度。';
    if (/login|401|unauthor/i.test(s)) return '登录已失效，请在电脑上重新登录 Codex。';
    if (/sandbox|permission/i.test(s)) return '任务受沙盒权限限制，请在电脑上检查。';
    return '任务执行失败，请检查电脑端网络和 Codex 状态后重试。';
  }
  scheduleRelease(r) {
    clearTimeout(r.release);
    r.release = setTimeout(() => {
      if (this.live.get(r.id) !== r || r.turn) return;
      if (this.sending) {
        this.scheduleRelease(r);
        return;
      }
      this.live.delete(r.id);
      this.rpc.call('thread/unsubscribe', { threadId: r.id }).catch(() => {});
    }, 45000);
  }
  async send({ id, project, text, fork, expected, model, effort, speed }, stillAllowed) {
    if (typeof text !== 'string' || !text.trim() || text.length > 16000)
      throw new Problem('请输入 1 到 16000 个字符。');
    if (this.sending) throw new Problem('上一条消息正在提交，请稍等。', 409);
    this.sending = true;
    try {
      const old = id ? await this.allowed(id) : null;
      const fallback = old && this.fallback(old.path);
      if (old?.archived) throw new Problem('请先恢复已归档的对话。', 409);
      if (fallback && !fork) throw new Problem('原目录不可写，请另开分支继续。', 409);
      const p = fallback
        ? this.project('default')
        : old
          ? { id: old.project, path: old.path }
          : this.project(project);
      if (norm(realpathSync(p.path)) !== norm(p.path))
        throw new Problem('项目路径已变化，请在电脑上重新添加。');
      const input = [{ type: 'text', text: text.trim(), text_elements: [] }];
      let r = !fork && id ? this.live.get(id) : null;
      if (expected || r?.turn) {
        if (!r?.turn || r.turn !== expected) throw new Problem('任务状态已变化，请刷新后再发送。', 409);
        if (!stillAllowed()) throw new Problem('登录已失效', 401);
        await this.call('turn/steer', { threadId: id, expectedTurnId: expected, input });
        return { id };
      }
      const selection = await this.preferences(model, effort, speed);
      if (!r) {
        if (this.live.size >= 12) throw new Problem('打开的对话过多，请稍后重试。');
        const opts = {
          cwd: p.path,
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: 'workspace-write',
        };
        if (selection.model) opts.model = selection.model;
        if (selection.effort) opts.config = { model_reasoning_effort: selection.effort };
        const method = !id ? 'thread/start' : fork ? 'thread/fork' : 'thread/resume';
        const data = await this.call(method, id ? { ...opts, threadId: id, excludeTurns: true } : opts);
        const tid = data.thread.id;
        if (
          data.sandbox?.type !== 'workspaceWrite' ||
          data.sandbox.networkAccess ||
          data.approvalPolicy !== 'never' ||
          norm(data.cwd) !== norm(p.path)
        ) {
          this.rpc.call('thread/unsubscribe', { threadId: tid }).catch(() => {});
          throw new Problem('Codex 未能启用指定的沙盒，已取消本次执行。');
        }
        const history = id ? await this.history(tid) : { items: [], cursor: null };
        r = {
          id: tid,
          project: p.id,
          path: p.path,
          folder: basename(p.path),
          title: fork ? '分支 · ' + old.title : old?.title || cleanTitle(text),
          model: data.model,
          effort: data.reasoningEffort,
          updated: Date.now(),
          turn: null,
          changed: new Map(),
          ...history,
        };
        this.live.set(tid, r);
      }
      clearTimeout(r.release);
      try {
        if (p.id !== 'history' || !this.allHistory()) this.project(p.id);
        if (!stillAllowed()) throw new Problem('登录已失效', 401);
        const policy = {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        };
        const { turn } = await this.call('turn/start', {
          threadId: r.id,
          input,
          cwd: p.path,
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandboxPolicy: policy,
          ...selection,
        });
        if (selection.model) r.model = selection.model;
        if (selection.effort) r.effort = selection.effort;
        r.speed = turn.id === r.completed ? null : selection.serviceTierForTurn;
        if (r.completed !== turn.id) r.turn = turn.id;
        r.updated = Date.now();
        this.changed(r);
        return { id: r.id };
      } finally {
        if (!r.turn) this.scheduleRelease(r);
      }
    } finally {
      this.sending = false;
    }
  }
  async stop(id, turn) {
    await this.allowed(id);
    const r = this.live.get(id);
    if (!r?.turn || r.turn !== turn) throw new Problem('任务已结束或已变化，请刷新。', 409);
    // A turn/start response can arrive before the worker has registered the turn.
    for (let n = 0; n < 25; n++) {
      if (r.turn !== turn || this.live.get(id) !== r) return {};
      try {
        await this.rpc.call('turn/interrupt', { threadId: id, turnId: turn });
        return {};
      } catch (e) {
        if (!/no active turn to interrupt/i.test(e.message)) throw friendly(e);
        await wait(200);
      }
    }
    if (r.turn === turn) throw new Problem('Codex 暂未收到停止请求，请稍后重试。', 409);
    return {};
  }
  async answer(id, key, values) {
    await this.allowed(id);
    const r = this.live.get(id);
    if (!r?.question || r.question.id !== key) throw new Problem('问题已经过期。');
    const answers = Object.create(null);
    for (const q of r.question.questions) {
      if (typeof values?.[q.id] !== 'string' || !values[q.id].trim()) throw new Problem('请填写回答。');
      answers[q.id] = { answers: [trim(values[q.id], 4000)] };
    }
    this.rpc.send({ id: key, result: { answers } });
    r.question = null;
    this.changed(r);
    return {};
  }
}
