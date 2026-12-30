/* ============================================================
 *  bot.js — 让机器人像真人一样玩 https://yhsome.github.io/BigNaiWa/v1/
 *
 *  职责分工很干净：
 *    greedy.js  决定「投哪儿」   —— 贪心：看哪能合、哪块地方低
 *    human.js   决定「怎么投」   —— 反应时间、鼠标轨迹、手抖、失误、走神
 *    bot.js     把两者接到真页面上 —— 读状态、发鼠标事件、结算、重开
 *
 *  关键点：所有输入都是通过 CDP 发出的**可信输入事件**，
 *  走的是游戏自己的 pointermove / pointerdown / keydown 监听器，
 *  和真人操作经过的是同一条路径 —— 不是在控制台里调函数。
 *
 *  用法：
 *    node src/bot.js                       玩到天荒地老（Ctrl+C 停）
 *    node src/bot.js --games 3             只玩 3 局
 *    node src/bot.js --headless --games 1  无头快速验一遍
 * ============================================================ */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDP, Input, sleep } from './cdp.js';
import { launchBrowser, attachToPage, findBrowser } from './browser.js';
import { chooseDrop, makeCfg, GEO } from './greedy.js';
import { Human, makeHumanCfg } from './human.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_URL = 'https://yhsome.github.io/BigNaiWa/v1/';

/* =========================================================
 *  参数
 * ======================================================= */

function parseArgs(argv) {
  const o = {
    url: DEFAULT_URL,
    games: 0,             // 0 = 不限
    headless: false,
    mute: false,
    submit: false,        // 默认**不上榜**
    revive: true,
    keepOpen: false,
    verbose: false,
    browser: null,
    profile: path.join(HERE, '..', '.chrome-profile'),
    port: 0,              // >0 = 接管一个已经开着的调试端口
    seed: 20260101,
    tempo: 1.0,
    errorChance: null,
    slopChance: null,
    breakScale: 1.0,
    settleSpeed: 50,      // 棋盘安静到什么程度才算「稳了」（px/s）。
                          // 游戏自己判定「基本停住」用的是 140；真人也差不多，
                          // 看起来不动了就投。实测 50 比 20 快约 40%，
                          // 而落点预测精度几乎没差别（见 tools/diag_landing.js）。
    maxWaitMs: 2500,      // 最多等这么久，真人也会不耐烦
    maxDropsPerGame: 2000,
    maxDrops: 0,          // >0 = 累计投这么多颗就收工（冒烟测试用）
    windowWidth: 1280,
    windowHeight: 900,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    switch (a) {
      case '--url': o.url = val(); break;
      case '--games': o.games = Number(val()); break;
      case '--headless': o.headless = true; break;
      case '--mute': o.mute = true; break;
      case '--submit': o.submit = true; break;
      case '--no-revive': o.revive = false; break;
      case '--keep-open': o.keepOpen = true; break;
      case '--verbose': case '-v': o.verbose = true; break;
      case '--browser': o.browser = val(); break;
      case '--profile': o.profile = val(); break;
      case '--port': o.port = Number(val()); break;
      case '--seed': o.seed = Number(val()); break;
      case '--tempo': o.tempo = Number(val()); break;
      case '--error': o.errorChance = Number(val()); break;
      case '--slop': o.slopChance = Number(val()); break;
      case '--break': o.breakScale = Number(val()); break;
      case '--settle-speed': o.settleSpeed = Number(val()); break;
      case '--max-drops': o.maxDrops = Number(val()); break;
      case '--window': {
        const [w, h] = val().split('x').map(Number);
        o.windowWidth = w; o.windowHeight = h;
        break;
      }
      case '--help': case '-h': o.help = true; break;
      default:
        console.error('未知参数：' + a);
        o.help = true;
    }
  }
  return o;
}

const HELP = `
机器人玩「合成大奶娃」—— 贪心决策 + 拟人操作

  node src/bot.js [选项]

  --games N        玩 N 局就退出（默认 0 = 一直玩，Ctrl+C 停）
  --url URL        目标地址（默认 ${DEFAULT_URL}）
  --headless       无头模式（看不见窗口，只是跑得快）
  --mute           静音（默认开声音，和真人一样）
  --submit         允许成绩提交到公开排行榜（**默认不上榜**，见 README）
  --no-revive      越线时不用复活币，直接结束
  --tempo X        整体节奏倍率：>1 更慢更从容，<1 更急（默认 1.0）
  --error X        明显瞄偏的概率（默认 0.045）
  --slop X         「差不多就投了」的概率，即用次优候选点（默认 0.10）
  --break X        走神概率的倍率（默认 1.0，设 0 = 全程专注）
  --settle-speed X 棋盘安静到多少 px/s 才动手（默认 20；调大更急）
  --max-drops N    累计投出 N 颗就收工（冒烟测试 / 抽样观察用）
  --seed N         随机种子（默认 20260101），同种子可复现
  --profile DIR    浏览器配置目录（默认 ./.chrome-profile）
  --browser PATH   指定 Chrome/Edge 可执行文件
  --port N         接管一个已经开着的调试端口，不再自己拉浏览器
  --keep-open      结束后不关浏览器
  -v, --verbose    打印每一次投放的决策细节
`;

/* =========================================================
 *  页面内取数
 * ======================================================= */

/** 读「静态信息」：半径表、棋盘矩形、视口 —— 只需要读一次 */
const GEO_PROBE = `(() => {
  const D = window.__DNW__;
  if (!D || !D.state) return null;
  const cv = document.getElementById('game');
  const st = document.getElementById('stage');
  if (!cv || !st) return null;
  const r = cv.getBoundingClientRect();
  const sr = st.getBoundingClientRect();
  return {
    radii: D.FRUITS.map(f => f.r),
    rbs: D.FRUITS.map((f, i) => { try { return D.shapeOf(i).rb; } catch (e) { return 1; } }),
    rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    stage: { left: sr.left, top: sr.top, width: sr.width, height: sr.height },
    viewport: { w: window.innerWidth, h: window.innerHeight },
    dpr: window.devicePixelRatio || 1,
    href: location.href,
  };
})()`;

/** 读「动态状态」：棋盘 + 分数 + 是否稳了 */
const STATE_PROBE = `(() => {
  const D = window.__DNW__;
  if (!D || !D.state) return null;
  const st = D.state;
  const balls = [];
  let maxSpeed2 = 0;
  for (let i = 0; i < st.balls.length; i++) {
    const b = st.balls[i];
    if (b.dead) continue;
    const s2 = b.vx * b.vx + b.vy * b.vy;
    if (s2 > maxSpeed2) maxSpeed2 = s2;
    balls.push({
      x: Math.round(b.x * 100) / 100,
      y: Math.round(b.y * 100) / 100,
      r: b.r,
      tier: b.tier,
    });
  }
  return {
    score: st.score, best: st.best,
    pending: st.pending, next: st.next,
    ready: !!st.ready, over: !!st.over,
    revives: st.revives, aimX: st.aimX,
    danger: !!st.danger, frozen: st.freeze > 0,
    maxSpeed: Math.round(Math.sqrt(maxSpeed2) * 10) / 10,
    balls,
  };
})()`;

/** 找一个**真的可见**的元素的中心点（用于点按钮）
 *
 *  注意：游戏的结算遮罩是用 opacity:0 + pointer-events:none 藏起来的，
 *  不是 display:none —— 所以只看 offsetParent 会把「隐藏的按钮」当成可点。
 *  一旦点下去，因为遮罩本身不吃事件，鼠标会**穿透到画布上误投一颗**。
 *  这里用 checkVisibility({checkOpacity, checkVisibilityCSS}) 连祖先链的
 *  opacity / visibility 一起算进来，Chrome 105+ 支持。
 */
function elementCenterProbe(sel) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    let vis;
    if (typeof el.checkVisibility === 'function') {
      vis = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true });
    } else {
      vis = !el.hidden && el.offsetParent !== null;
    }
    if (!vis) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    if (r.left < 0 || r.top < 0 || r.left + r.width > window.innerWidth || r.top + r.height > window.innerHeight) {
      return null;
    }
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height,
             text: (el.textContent || '').trim().slice(0, 20) };
  })()`;
}

/* 把结算提交挡住：默认机器人成绩不进公开榜。
   注意 settle() 是「调用时」才去读 window.DanaiwaBoard.onGameOver，
   所以覆盖属性就够了；再加一个轮询，防止排行榜脚本比我们晚加载。 */
const BLOCK_SUBMIT = `(() => {
  const stub = function () {
    const m = document.getElementById('submitMsg');
    if (m) { m.className = 'submit-msg'; m.textContent = '🤖 机器人模式：本局成绩不上榜'; }
    const box = document.getElementById('submitBox');
    if (box) box.style.display = '';
  };
  const apply = function () {
    if (window.DanaiwaBoard && window.DanaiwaBoard.onGameOver !== stub) {
      window.DanaiwaBoard.onGameOver = stub;
    }
  };
  apply();
  if (window.__naiwaBotBlocker) clearInterval(window.__naiwaBotBlocker);
  window.__naiwaBotBlocker = setInterval(apply, 800);
  return true;
})()`;

/* =========================================================
 *  主体
 * ======================================================= */

const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { console.log(HELP); return; }

  const greedyCfg = makeCfg();
  const humanCfg = makeHumanCfg({
    tempo: args.tempo,
    breakChance: 0.02 * args.breakScale,
    awayChance: 0.006 * args.breakScale,
    ...(args.errorChance !== null ? { errorChance: args.errorChance } : {}),
    ...(args.slopChance !== null ? { slopChance: args.slopChance } : {}),
  });
  const human = new Human(humanCfg, args.seed);

  /* ---------- 起浏览器 ---------- */
  let browser = null;
  let port = args.port;

  if (!port) {
    const exe = findBrowser(args.browser);
    console.log(`浏览器：${exe || '（没找到）'}`);
    if (!exe) {
      console.error('找不到 Chrome / Edge —— 用 --browser "<路径>" 指定。');
      process.exitCode = 1;
      return;
    }
    console.log('正在启动浏览器…');
    browser = await launchBrowser({
      url: 'about:blank',
      profileDir: path.resolve(args.profile),
      browserPath: args.browser,
      headless: args.headless,
      windowWidth: args.windowWidth,
      windowHeight: args.windowHeight,
      mute: args.mute,
    });
    port = browser.port;
  }

  let cdp = null;
  let input = null;
  let geo = null;
  let closed = false;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try { if (cdp) cdp.close(); } catch { /* 忽略 */ }
    if (browser && !args.keepOpen) { try { await browser.close(); } catch { /* 忽略 */ } }
  };

  try {
    console.log(`调试端口：${port}`);
    const targetPath = new URL(args.url).pathname.replace(/\/+$/, '');
    const att = await attachToPage(port, (t) => t.url.includes(targetPath), 30000);
    cdp = att.cdp;
    input = new Input(cdp);
    console.log('接管标签页：' + (att.target.url || '(空白页)'));

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    /* ---------- 导航到游戏并等它就绪 ---------- */
    const current = await cdp.eval('location.href');
    if (!current || !current.startsWith('http') || !current.includes(targetPath)) {
      console.log('导航到 ' + args.url);
      await cdp.send('Page.navigate', { url: args.url });
    } else if (current !== args.url) {
      await cdp.send('Page.navigate', { url: args.url });
    }

    process.stdout.write('等待游戏加载');
    const t0 = Date.now();
    while (Date.now() - t0 < 45000) {
      try {
        const ok = await cdp.eval('!!(window.__DNW__ && window.__DNW__.state && document.getElementById("game"))');
        if (ok) break;
      } catch { /* 导航中会短暂报错 */ }
      process.stdout.write('.');
      await sleep(400);
    }
    console.log('');

    /* ---------- 静态信息 ---------- */
    const readGeo = async () => {
      /* 先把棋盘滚进视野，否则鼠标点不到它 */
      await cdp.eval(`(() => {
        const st = document.getElementById('stage');
        if (st) st.scrollIntoView({ block: 'center', inline: 'center' });
        window.scrollBy(0, 0);
        return true;
      })()`);
      return cdp.eval(GEO_PROBE);
    };
    geo = await readGeo();
    if (!geo) throw new Error('页面里没有 window.__DNW__ —— 确认地址是不是 ' + DEFAULT_URL);

    const vp = geo.viewport;
    if (geo.rect.top < 0 || geo.rect.top + geo.rect.height > vp.h + 1
        || geo.rect.left < 0 || geo.rect.left + geo.rect.width > vp.w + 1) {
      console.log(`⚠ 棋盘没有完全在视口里（棋盘 ${geo.rect.width.toFixed(0)}×${geo.rect.height.toFixed(0)}`
        + ` @ ${geo.rect.left.toFixed(0)},${geo.rect.top.toFixed(0)}；视口 ${vp.w}×${vp.h}）`);
      console.log('  建议把窗口开大一点，或换个 --window WxH。');
    }
    console.log(`棋盘 ${geo.rect.width.toFixed(0)}×${geo.rect.height.toFixed(0)}px`
      + `  视口 ${vp.w}×${vp.h}  DPR ${geo.dpr}`);

    /* ---------- 挡掉排行榜提交 ---------- */
    if (!args.submit) {
      await cdp.eval(BLOCK_SUBMIT);
      console.log('已屏蔽排行榜提交（要允许上榜请加 --submit）');
    } else {
      console.log('⚠ --submit 已开启：每局结束都会把成绩提交到公开排行榜');
    }

    /* ---------- 鼠标落点换算 ---------- */
    /* 游戏用 pointerToX(clientX) = (clientX - rect.left) * 420 / rect.width */
    const toClientX = (logicalX) => geo.rect.left + logicalX * geo.rect.width / 420;
    /* 纵向：真人会把鼠标放在棋盘中间一带，不需要精确 */
    const bandTop = geo.rect.top + geo.rect.height * 0.34;
    const bandBottom = geo.rect.top + geo.rect.height * 0.62;
    let mouse = { x: toClientX(210), y: (bandTop + bandBottom) / 2 };

    const humanMoveTo = async (cx, cy) => {
      const plan = human.planMove(mouse.x, mouse.y, cx, cy);
      for (const p of plan.points) {
        await input.move(p.x, p.y);
        mouse = { x: p.x, y: p.y };
        await sleep(p.dt);
      }
      mouse = { x: cx, y: cy };
      await input.move(cx, cy);
      for (const p of human.planMicroAdjust(cx, cy)) {
        await input.move(p.x, p.y);
        mouse = { x: p.x, y: p.y };
        await sleep(p.dt);
      }
      /* 最后停在哪，aimX 就是哪 —— 手抖也一并算进去 */
      return mouse.x;
    };

    const clickElement = async (sel, { jitter = 3 } = {}) => {
      const c = await cdp.eval(elementCenterProbe(sel));
      if (!c) return false;
      const ex = c.x + human.gauss() * jitter;
      const ey = c.y + human.gauss() * jitter;
      await humanMoveTo(ex, ey);
      await sleep(human.dwellMs() * 0.8);
      await input.click(ex, ey, 40 + human.rng() * 60);
      return true;
    };

    const readState = async () => cdp.eval(STATE_PROBE);

    /* ---------- 开局把鼠标挪进棋盘，像真人一样先晃一下 ---------- */
    await humanMoveTo(toClientX(210), (bandTop + bandBottom) / 2);

    /* ---------- 统计 ---------- */
    const session = { games: 0, scores: [], drops: 0, points: 0, startedAt: Date.now() };
    const newGame = () => ({ drops: 0, points: 0, maxTier: 0, startedAt: Date.now(),
                             decidedMs: [], lastScore: 0 });
    let game = newGame();
    let lastAimX = NaN;
    let stopping = false;
    let waitSince = 0;

    const stop = async () => {
      if (stopping) return;
      stopping = true;
      console.log('');
      printSession(session);
      await cleanup();
      process.exit(0);
    };
    process.on('SIGINT', stop);

    console.log('');
    console.log('开始玩。按 Ctrl+C 随时停。');
    console.log('─'.repeat(64));

    /* ---------- 主循环 ---------- */
    let readFails = 0;
    while (!stopping) {
      let st = null;
      try {
        st = await readState();
        readFails = 0;
      } catch (err) {
        readFails++;
        /* 浏览器被关掉 / 页面崩了：连续读不到就别死循环了 */
        if (readFails >= 12) {
          console.error('');
          console.error('连续读不到页面状态（' + err.message + '）—— 浏览器可能被关掉了，退出。');
          await stop();
          return;
        }
        if (readFails <= 3) console.log('读取页面状态失败：' + err.message + '（重试）');
        await sleep(1000);
        continue;
      }
      if (!st) { await sleep(500); continue; }

      /* ---- 局末：越线了 ---- */
      if (st.over) {
        /* 先看分数（真人也会盯一下再决定救不救） */
        await sleep(human.logNormal(0.9, 0.45) * 1000);

        /* 有复活币就用掉 —— 真人一定会用，而且**这一局不算结束** */
        if (args.revive && st.revives > 0) {
          await clickElement('#reviveBtn');
          await sleep(450);
          const chk = await readState();
          if (chk && !chk.over) {
            console.log(`  🪙 越线了（${st.score} 分），用掉一枚复活币接着玩`);
            waitSince = 0;
            continue;
          }
          console.log('  点了复活但没生效，按结束处理');
        }

        /* 真的结束了：这才记账 */
        const secs = (Date.now() - game.startedAt) / 1000;
        game.points += st.score - game.lastScore;
        session.games++;
        session.scores.push(st.score);
        session.drops += game.drops;
        session.points += game.points;
        const avgDecide = game.decidedMs.length
          ? game.decidedMs.reduce((a, b) => a + b, 0) / game.decidedMs.length : 0;
        console.log(`第 ${session.games} 局结束  得分 ${st.score}  `
          + `投放 ${game.drops} 次  合成分 ${game.points}  最高 ${game.maxTier} 级  `
          + `用时 ${fmtDur(secs)}  平均决策 ${avgDecide.toFixed(0)}ms`
          + `  ${(game.drops / secs * 60).toFixed(0)} 投/分`);

        /* 达到局数上限就直接收工，别再动结算界面了 */
        if (args.games > 0 && session.games >= args.games) { await stop(); return; }

        /* 越线时弹出的是「还能再救一下」，先点「不了，结束吧」再重开 */
        if (args.revive && st.revives > 0) {
          await clickElement('#giveUpBtn');
          await sleep(450);
        }
        /* 点「再来一局」，点完**确认真的重开了**才罢休 */
        let ok = false;
        for (let k = 0; k < 6 && !ok; k++) {
          await clickElement('#restartBtn');
          await sleep(450);
          const chk = await readState();
          ok = !!chk && !chk.over;
        }
        if (ok) console.log('  ↻ 点了「再来一局」');
        else {
          console.log('  点不到「再来一局」，改用 R 键重开');
          await input.key('KeyR');
          await sleep(700);
        }
        await sleep(400 + human.rng() * 600);

        game = newGame();
        lastAimX = NaN;
        waitSince = 0;
        /* 重新量一次棋盘位置：窗口可能被挪过 / 缩放过 */
        try {
          const g2 = await readGeo();
          if (g2 && g2.rect.width > 10) geo = g2;
        } catch { /* 沿用旧的 */ }
        continue;
      }

      /* ---- 等棋盘稳下来 + 冷却结束 ---- */
      const settled = st.ready && !st.frozen && st.maxSpeed <= args.settleSpeed;
      if (!settled) {
        if (!waitSince) waitSince = Date.now();
        /* 真人也等不了太久 */
        if (Date.now() - waitSince < args.maxWaitMs) { await sleep(60); continue; }
      }
      waitSince = 0;

      /* 上一投的合成分要等它落定之后才算得出来（投放那一刻分数还没变） */
      game.points += st.score - game.lastScore;
      game.lastScore = st.score;

      /* ---- 贪心决策 ---- */
      const tier = st.pending;
      const r = geo.radii[tier];
      const rb = geo.rbs[tier] || 1;
      const lo = GEO.WALL + r * rb + 0.5;
      const hi = GEO.W - GEO.WALL - r * rb - 0.5;

      const tDecide = Date.now();
      const pick = chooseDrop({
        balls: st.balls,
        tier,
        radii: geo.radii,
        lo,
        hi,
        lastX: Number.isFinite(lastAimX) ? lastAimX : undefined,
        temperature: human.temperature(),
        random: () => human.rng(),
      }, greedyCfg);
      const decideMs = Date.now() - tDecide;

      /* ---- 拟人化：明显瞄偏 ---- */
      let aimX = clamp(pick.x + human.aimOffsetPx(), lo, hi);

      await sleep(human.reactionMs());

      /* ---- 时不时改用键盘微调（游戏说明里就写着 ← → 微调） ---- */
      let useKeys = false;
      let keyPlan = null;
      let mouseAimX = aimX;
      if (human.useKeys()) {
        /* 先用鼠标粗调到一个偏一点的位置，再用方向键精确挪回来 */
        const off = (human.rng() < 0.5 ? -1 : 1) * (14 * (1 + Math.floor(human.rng() * 2)));
        const coarse = clamp(aimX - off, lo, hi);
        keyPlan = human.planKeyTune(off);
        if (keyPlan && Math.abs((aimX - coarse)) > 5) {
          mouseAimX = coarse;
          useKeys = true;
        }
      }

      const cy = bandTop + human.rng() * (bandBottom - bandTop);
      const landedX = await humanMoveTo(toClientX(mouseAimX), cy);
      await sleep(human.dwellMs());

      if (useKeys && keyPlan) {
        const code = keyPlan.dir > 0 ? 'ArrowRight' : 'ArrowLeft';
        for (let k = 0; k < keyPlan.presses; k++) {
          await input.key(code, 35 + human.rng() * 40);
          await sleep(keyPlan.gapMs);
        }
        lastAimX = (await readState())?.aimX ?? aimX;
        await input.key('Space', 40 + human.rng() * 50);
      } else {
        /* 鼠标点下去 —— 游戏在 pointerdown 里同时更新瞄准并投放 */
        await input.click(landedX, mouse.y, 40 + human.rng() * 70);
        lastAimX = aimX;
      }

      game.drops++;
      const now = await readState();
      /* 合成分不在这里算：投放那一刻水果还在半空，分数还没变。
         真正的结算放在下一轮「棋盘稳下来」之后（见 game.lastScore）。 */

      /* 每 25 投报一次进度，否则一局几分钟里什么都看不见 */
      if (!args.verbose && game.drops % 25 === 0 && now) {
        const secs = (Date.now() - game.startedAt) / 1000;
        console.log(`  … 本局第 ${game.drops} 投   得分 ${now.score}`
          + `   在场 ${now.balls.length} 颗   最高 ${game.maxTier} 级`
          + `   ${(game.drops / secs * 60).toFixed(0)} 投/分`);
      }

      if (args.verbose) {
        const mergeTxt = pick.merges.length
          ? '合成 ' + pick.merges.map((m) => (m.bonus ? '💥神奶蛙+500' : `${m.tier}级+${m.gain}`)).join('→')
          : '不合成';
        console.log(`  #${String(game.drops).padStart(3)} 瞄 ${aimX.toFixed(1)}`
          + (useKeys ? `(键盘${keyPlan.dir > 0 ? '→' : '←'}×${keyPlan.presses})` : '')
          + `  预测落 (${pick.landX.toFixed(0)},${pick.landY.toFixed(0)})  ${mergeTxt}`
          + `  价值 ${pick.value.toFixed(1)}  顶 ${pick.topEdge.toFixed(0)}`
          + `  决策 ${decideMs}ms${pick.sampled ? '  [差不多就投了]' : ''}`);
      }
      if (pick.topTier > game.maxTier) game.maxTier = pick.topTier;
      game.decidedMs.push(decideMs);

      if (args.maxDrops > 0 && session.drops + game.drops >= args.maxDrops) {
        console.log(`（--max-drops ${args.maxDrops} 已达成，收工）`);
        await stop();
        return;
      }

      if (game.drops >= args.maxDropsPerGame) {
        console.log('  本局投放次数达到上限，主动重开');
        await input.key('KeyR');
        await sleep(800);
      }

      await sleep(human.postDropMs());

      /* ---- 走神 / 离开 ---- */
      const brk = human.maybeBreakMs();
      if (brk > 0) {
        if (human.wantsMouseAway()) {
          const away = human.awayPoint(geo.rect);
          await humanMoveTo(away.x, away.y);
        }
        if (brk > 4000) console.log(`  … 走神 ${(brk / 1000).toFixed(1)}s`);
        await sleep(brk);
        await humanMoveTo(toClientX(210), (bandTop + bandBottom) / 2);
      }
    }

    await cleanup();
  } catch (err) {
    console.error('');
    console.error('出错了：' + err.message);
    if (process.env.NAIWA_DEBUG) console.error(err.stack);
    await cleanup();
    process.exitCode = 1;
  }
}

function fmtDur(sec) {
  if (sec < 60) return sec.toFixed(1) + 's';
  const m = Math.floor(sec / 60);
  return m + 'm' + Math.round(sec - m * 60) + 's';
}

function printSession(s) {
  console.log('─'.repeat(64));
  if (!s.games) { console.log('本次没有跑完任何一局。'); return; }
  const scores = s.scores;
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const sorted = [...scores].sort((a, b) => a - b);
  console.log(`共 ${s.games} 局   平均 ${mean.toFixed(0)} 分   中位 ${sorted[sorted.length >> 1]} 分`
    + `   最高 ${Math.max(...scores)} 分`);
  console.log(`总投放 ${s.drops} 次   合计合成分 ${s.points}`
    + `   总时长 ${fmtDur((Date.now() - s.startedAt) / 1000)}`);
}

main().catch((err) => {
  console.error('');
  console.error('出错了：' + (err && err.message ? err.message : err));
  if (process.env.NAIWA_DEBUG && err && err.stack) console.error(err.stack);
  process.exitCode = 1;
});
