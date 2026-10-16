/* ============================================================
 *  cdp.js — 极简 Chrome DevTools Protocol 客户端（零依赖）
 *
 *  为什么不用 puppeteer / playwright：
 *  这个机器人要做的事情非常窄 —— 读一个全局对象、发鼠标事件、发键盘事件。
 *  Node 22 自带 WebSocket，CDP 就是一个 JSON 请求 / 响应 + 事件流，
 *  自己写 100 行就够了，还省掉整个 node_modules 和浏览器下载。
 *
 *  重要：Input.dispatchMouseEvent 发出去的是**浏览器层面的可信输入事件**，
 *  和真人用鼠标点出来的是同一类事件（isTrusted = true），
 *  游戏里的 pointermove / pointerdown 监听器照常收到。
 *  这不是「在控制台里调函数」，而是真的在动这个网页。
 * ============================================================ */

import { EventEmitter } from 'node:events';

export class CDP extends EventEmitter {
  constructor(ws) {
    super();
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.setMaxListeners(50);

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); }
      catch { return; }

      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method) this.emit(msg.method, msg.params || {});
    });

    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
      this.emit('__closed');
    });
    ws.addEventListener('error', () => {
      this.emit('__error', new Error('CDP WebSocket 错误'));
    });
  }

  /** 连接到一个 WebSocket 调试地址 */
  static connect(wsUrl, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* 忽略 */ }
        reject(new Error('连接 CDP 超时：' + wsUrl));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CDP(ws));
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('无法连接 CDP：' + wsUrl));
      }, { once: true });
    });
  }

  /** 发一条 CDP 命令 */
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** 求值一段 JS，返回结构化结果 */
  async eval(expression, { awaitPromise = false, timeoutMs = 20000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      timeout: timeoutMs,
      userGesture: false,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d.exception?.description || d.text || '未知错误';
      throw new Error('页面内求值异常: ' + text.split('\n')[0]);
    }
    return res.result?.value;
  }

  /** 等待某个 CDP 事件 */
  waitEvent(method, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, handler);
        reject(new Error('等待事件超时: ' + method));
      }, timeoutMs);
      const handler = (params) => { clearTimeout(timer); resolve(params); };
      super.once(method, handler);
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

/* ---------------------------------------------------------
 *  鼠标 / 键盘
 * ------------------------------------------------------- */

export class Input {
  constructor(cdp) { this.cdp = cdp; }

  /** 移动鼠标到视口坐标 (x, y) —— 对应网页里的 pointermove */
  move(x, y) {
    return this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, button: 'none', buttons: 0,
      pointerType: 'mouse',
    });
  }

  /** 按下 / 抬起左键 —— 对应 pointerdown / pointerup */
  down(x, y, clickCount = 1) {
    return this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1,
      clickCount, pointerType: 'mouse',
    });
  }

  up(x, y, clickCount = 1) {
    return this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0,
      clickCount, pointerType: 'mouse',
    });
  }

  /** 一次完整点击（真人也是按下再抬起，中间有几毫秒） */
  async click(x, y, holdMs = 55) {
    await this.down(x, y);
    await sleep(holdMs);
    await this.up(x, y);
  }

  /** 按一次键，例如 'ArrowLeft' / 'Space' / 'KeyR' */
  async key(code, holdMs = 45) {
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', code, key: keyOf(code), windowsVirtualKeyCode: vkOf(code),
      nativeVirtualKeyCode: vkOf(code),
    });
    await sleep(holdMs);
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', code, key: keyOf(code), windowsVirtualKeyCode: vkOf(code),
      nativeVirtualKeyCode: vkOf(code),
    });
  }
}

function keyOf(code) {
  switch (code) {
    case 'ArrowLeft': return 'ArrowLeft';
    case 'ArrowRight': return 'ArrowRight';
    case 'ArrowDown': return 'ArrowDown';
    case 'Space': return ' ';
    case 'Enter': return 'Enter';
    case 'KeyR': return 'r';
    case 'KeyA': return 'a';
    case 'KeyD': return 'd';
    default: return code;
  }
}

function vkOf(code) {
  switch (code) {
    case 'ArrowLeft': return 37;
    case 'ArrowRight': return 39;
    case 'ArrowDown': return 40;
    case 'Space': return 32;
    case 'Enter': return 13;
    case 'KeyR': return 82;
    case 'KeyA': return 65;
    case 'KeyD': return 68;
    default: return 0;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
