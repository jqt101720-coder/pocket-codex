import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ps, cleanEnv, Problem } from './codex.mjs';

// DPAPI via Windows PowerShell. Tokens never go into command lines or the app folder.
export function protect(value, decode = false) {
  const code =
    "$ErrorActionPreference='Stop';$s=[Console]::In.ReadToEnd();" +
    (decode
      ? "$v=ConvertTo-SecureString -String $s;[Console]::Write([System.Net.NetworkCredential]::new('', $v).Password)"
      : '$v=ConvertTo-SecureString -String $s -AsPlainText -Force;[Console]::Write((ConvertFrom-SecureString -SecureString $v))');
  try {
    const out = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code], {
      env: cleanEnv(),
      input: value,
      timeout: 12000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch {}
  throw new Problem('Windows 无法加解密令牌，请在原 Windows 账户中重新输入。');
}

export class Tunnel {
  constructor(port, closed, onOpen) {
    this.port = port;
    this.closed = closed;
    this.onOpen = onOpen;
    this.phase = 'off';
    this.url = '';
    this.message = '';
  }
  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    this.phase = 'off';
    this.url = '';
    this.message = '';
    this.proc?.kill();
    this.proc = null;
    this.closed();
  }
  start(secret, remember = false, attempt = 0) {
    this.stop();
    this.phase = 'connecting';
    const worker = fileURLToPath(new URL('gateway.mjs', import.meta.url));
    const child = (this.proc = spawn(process.execPath, [worker], {
      windowsHide: true,
      env: cleanEnv(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    }));
    const fail = (code = '') => {
      if (child !== this.proc) return;
      this.stop();
      this.phase = 'error';
      if (code) {
        this.message = code + ' · 请核对 ngrok 的 Authtoken、账号状态及是否已有相同网址在线。';
      } else {
        this.message = '暂时连不上 ngrok。请检查网络，程序会自动重试。';
        this.retry = setTimeout(
          () => this.start(secret, remember, attempt + 1),
          Math.min(120, 10 * 2 ** Math.min(attempt, 4)) * 1000,
        );
      }
    };
    this.timer = setTimeout(() => fail(), 45000);
    child.on('error', () => fail());
    child.on('exit', () => fail());
    child.on('message', (m) => {
      if (child !== this.proc) return;
      if (m.error) return fail(m.code);
      if (m.url) {
        clearTimeout(this.timer);
        if (!/^https:\/\/[a-z0-9.-]+$/i.test(m.url)) return fail('地址格式错误');
        this.url = m.url;
        this.phase = 'online';
        this.message = '';
        try {
          this.onOpen(secret, remember);
        } catch {
          this.stop();
          this.phase = 'error';
          this.message = '保存令牌失败，请检查磁盘空间。';
        }
      } else if (this.url && m.status) {
        this.phase = m.status === 'closed' ? 'reconnecting' : 'online';
      }
    });
    child.send({ port: this.port, token: secret }, (err) => {
      if (err) fail();
    });
  }
}
