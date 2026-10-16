/* ============================================================
 *  browser.js — 找到 / 拉起一个带调试口的 Chrome（或 Edge）
 *
 *  用**独立 user-data-dir** 起浏览器，有几个好处：
 *    · 不碰你平时那个 Chrome 的配置、书签、登录态；
 *    · 即使你平时就开着 Chrome，也能再开一个带调试口的实例（同一 profile 是做不到的）；
 *    · 想清掉本地最高分 / 昵称，删掉那个目录就行。
 *
 *  调试端口用 --remote-debugging-port=0 让系统随机分配，
 *  端口号由 Chrome 写进 <profile>/DevToolsActivePort 第一行 —— 这样不会撞端口。
 * ============================================================ */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CDP, sleep } from './cdp.js';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/** 找到第一个存在的浏览器可执行文件；--browser 可指定 */
export function findBrowser(explicit) {
  const list = explicit ? [explicit, ...CANDIDATES] : CANDIDATES;
  for (const p of list) {
    if (!p) continue;
    try { if (fs.statSync(p).isFile()) return p; } catch { /* 继续找 */ }
  }
  return null;
}

/**
 * 拉起浏览器。返回 { proc, port, profileDir, close() }。
 */
export async function launchBrowser(opts) {
  const {
    url, profileDir, browserPath, headless = false,
    windowWidth = 1280, windowHeight = 900, mute = false, extraArgs = [],
  } = opts;

  const exe = findBrowser(browserPath);
  if (!exe) {
    throw new Error('找不到 Chrome / Edge。用 --browser "<可执行文件路径>" 指定，或设置环境变量 CHROME_PATH。');
  }

  fs.mkdirSync(profileDir, { recursive: true });
  /* 上一次留下的端口文件必须清掉，否则会读到旧端口 */
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try { fs.rmSync(portFile, { force: true }); } catch { /* 忽略 */ }

  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-component-update',
    /* 让被遮挡 / 切到后台的窗口也照常跑满帧 —— 否则游戏的物理会变慢动作 */
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    `--window-size=${windowWidth},${windowHeight}`,
    '--window-position=60,40',
  ];
  if (mute) args.push('--mute-audio');
  if (headless) args.push('--headless=new', '--hide-scrollbars');
  args.push(...extraArgs, 'about:blank');

  const proc = spawn(exe, args, { stdio: 'ignore', detached: false });

  /* 等 Chrome 把端口写进 DevToolsActivePort */
  let port = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const txt = fs.readFileSync(portFile, 'utf8').split('\n');
      if (txt[0] && Number(txt[0]) > 0) { port = Number(txt[0]); break; }
    } catch { /* 还没写 */ }
    if (proc.exitCode !== null) throw new Error('浏览器启动后立刻退出（exitCode=' + proc.exitCode + '）');
    await sleep(120);
  }
  if (!port) throw new Error('等不到浏览器的调试端口（30s 超时）');

  /* Chrome 是多进程的：只 kill 主进程会留下一堆渲染进程孤儿。
     Windows 上用 taskkill /T 连子孙一起收掉。 */
  const close = async () => {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        proc.kill('SIGTERM');
      }
    } catch { /* 忽略 */ }
  };

  return { proc, port, profileDir, exe, close };
}

/** 列出调试端口后面的所有页面目标 */
export async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('读取调试目标失败: HTTP ' + res.status);
  return res.json();
}

/**
 * 等一个符合要求的页面目标，并连上它。
 * @param {number} port
 * @param {(t:object)=>boolean} match
 */
export async function attachToPage(port, match, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(port);
      const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      const hit = pages.find(match) || pages[0] || null;
      if (hit) return { cdp: await CDP.connect(hit.webSocketDebuggerUrl), target: hit, pages };
    } catch (err) { lastErr = err; }
    await sleep(250);
  }
  throw new Error('找不到可用的页面目标' + (lastErr ? '（' + lastErr.message + '）' : ''));
}
