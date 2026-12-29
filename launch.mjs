import { start, DEFAULT_PORT } from './server.mjs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
const base = 'http://127.0.0.1:' + DEFAULT_PORT;
async function running() {
  try {
    const res = await fetch(base + '/', { signal: AbortSignal.timeout(2200), redirect: 'error' });
    return res.ok && (await res.text()).includes('Pocket Codex · 电脑控制台');
  } catch {
    return false;
  }
}
function open() {
  console.log('电脑控制台  ' + base);
  if (process.argv.includes('--no-browser')) return;
  const child = spawn(join(process.env.SystemRoot, 'explorer.exe'), [base + '/'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => console.log('请在浏览器打开上方网址。'));
  child.unref();
}
if (await running()) {
  console.log('Pocket Codex 已在运行。');
  open();
} else {
  try {
    const app = await start();
    console.log('Pocket Codex 已启动。请保持此窗口运行，可以最小化。');
    console.log('需要停止时，请在电脑控制台点击“退出程序”。');
    const states = {
      off: '未连接，请在电脑控制台点击连接 ngrok',
      connecting: '正在连接',
      online: '已连接',
      reconnecting: '正在重连',
      error: '连接失败',
    };
    let last = '';
    function status() {
      const { engine, tunnel } = app;
      const summary =
        'Codex ' +
        (engine.account ? '已连接' : engine.error || '连接中') +
        '  |  公网' +
        (states[tunnel.phase] || '连接中') +
        (tunnel.message ? '  ' + tunnel.message : '');
      if (summary !== last) {
        console.log(summary);
        last = summary;
      }
    }
    status();
    setInterval(status, 1500).unref();
    process.on('SIGINT', () => {
      app.shutdown();
      process.exit();
    });
    process.on('SIGTERM', () => {
      app.shutdown();
      process.exit();
    });
    open();
  } catch (e) {
    console.error(
      e.code === 'EADDRINUSE'
        ? '端口 ' + DEFAULT_PORT + ' 已被占用。请先关闭占用该端口的程序。'
        : '无法启动，请检查程序文件是否完整，以及 Windows 用户目录是否可写。',
    );
    process.exit(1);
  }
}
