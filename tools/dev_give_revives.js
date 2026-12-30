/* 测试辅助：给正在玩的机器人塞几枚复活币。
 *
 * 游戏的复活币是「每 2000 分发一枚」，正常玩要很久才攒得到，
 * 而复活那条分支（越线 → 弹出「还能再救一下」→ 点「用一枚复活币」）
 * 是必须验证的。所以这里从外部连上同一个调试端口，
 * 把 __DNW__.state.revives 直接设成几枚，让游戏自然打到越线即可。
 *
 * 这个脚本**不参与正常游玩**，只在验证时手动跑一次：
 *   node tools/dev_give_revives.js <端口> [枚数]
 */

const port = Number(process.argv[2]);
const n = Number(process.argv[3] || 3);
if (!port) { console.error('用法：node tools/dev_give_revives.js <端口> [枚数]'); process.exit(1); }

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && t.url.includes('/BigNaiWa/v1')) || list.find((t) => t.type === 'page');
if (!page) { console.error('找不到游戏页面'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

const send = (method, params) => new Promise((res) => {
  const id = Math.floor(Math.random() * 1e9);
  const onMsg = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id === id) { ws.removeEventListener('message', onMsg); res(m.result); }
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params }));
});

const r = await send('Runtime.evaluate', {
  expression: `(() => {
    const D = window.__DNW__;
    if (!D || !D.state) return null;
    D.state.revives = ${n};
    if (D.paintRevives) D.paintRevives(true);
    return { revives: D.state.revives, score: D.state.score, over: D.state.over };
  })()`,
  returnByValue: true,
});
console.log('已注入：', JSON.stringify(r.result.value));
ws.close();
