/* ============================================================
 *  human.js — 拟人输入模型
 *
 *  机器人玩得准不难，难的是「看起来像个人」。区别全在这几个地方：
 *
 *  1) **反应时间不是常数。**  真人看到棋盘安静下来之后还要愣一下才动手，
 *     这个延迟服从对数正态分布（右偏，偶尔会明显发呆），而机器人是固定间隔。
 *  2) **鼠标轨迹不是直线。**  手的运动服从 Fitts 定律：距离越远、目标越小，
 *     花的时间越长，而且速度是「两头慢中间快」的钟形曲线；
 *     路径还会向外弧一点，长距离时先冲过头再修正回来。
 *  3) **手会抖。**  8~13Hz 的生理性震颤叠在轨迹上，幅度不到 1px —— 单看很小，
 *     但正是它让「运动轨迹」和「数学插值」一眼可分。
 *  4) **偶尔会错。**  瞄偏几 px、或者觉得「差不多就这样吧」投了个次优的点。
 *     完全不犯错的玩家不存在。
 *  5) **会走神。**  偶尔投完停一两秒，极少数时候离开十几秒。
 *  6) **不只用鼠标。**  有时会用 ← → 微调一两下再空格 —— 游戏说明里就这么写的。
 *
 *  这个模块只管「怎么动」和「什么时候动」，不管「投哪儿」。
 *  所有随机都走可复现的 mulberry32，方便回放和对拍。
 * ============================================================ */

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_HUMAN = Object.freeze({
  tempo: 1.0,             // 整体节奏倍率：>1 更慢更从容，<1 更快更急
  reactionMean: 0.24,     // 反应时间中位数（秒）
  reactionSigma: 0.36,    // 反应时间的对数正态 sigma（越大越发呆）
  dwellMean: 0.12,        // 瞄准到位后、按下前的确认停顿（秒）
  postDropMean: 0.30,     // 投完之后看一眼结果（秒）
  microChance: 0.35,      // 到位后还微调一两下的概率
  tremorAmp: 0.55,        // 手抖幅度（px）
  curveAmp: 5.0,          // 轨迹弧度（px）
  overshootChance: 0.42,  // 长距离先冲过头的概率
  errorChance: 0.045,     // 明显瞄偏的概率
  errorMaxPx: 16,         // 明显瞄偏的最大幅度
  slopChance: 0.10,       // 「差不多就投了」→ 用次优候选点
  slopTemp: 26,           // 次优抽样的温度（分数单位）
  keyChance: 0.16,        // 改用 ← → 微调再空格的概率
  breakChance: 0.015,     // 每次投放后短暂走神的概率（一局大概两三次）
  breakMin: 1.2, breakMax: 5.0,   // 走神时长（秒）
  awayChance: 0.003,      // 长时间离开的概率（大概两局一次）
  awayMin: 8, awayMax: 24,        // 离开时长（秒）
  moveAwayChance: 0.25,   // 走神前把鼠标挪开（去看别的地方）
});

export function makeHumanCfg(over = {}) {
  return { ...DEFAULT_HUMAN, ...over };
}

const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));

export class Human {
  /**
   * @param {object} [opts] 覆盖 DEFAULT_HUMAN
   * @param {number|(()=>number)} [seedOrRng] 传数字 = 可复现种子；传函数 = 自定义随机源
   */
  constructor(opts = {}, seedOrRng = 12345) {
    this.cfg = makeHumanCfg(opts);
    this.rng = typeof seedOrRng === 'function' ? seedOrRng : mulberry32(seedOrRng);
    this.tempo = this.cfg.tempo;

    /* 抖动用的固定相位：同一个人每次抖动「味道」一致 */
    this.ph1 = this.rng() * Math.PI * 2;
    this.ph2 = this.rng() * Math.PI * 2;
    this.ph3 = this.rng() * Math.PI * 2;
    this.tremorGain = 0.6 + this.rng() * 0.8;
    this.dropCount = 0;
  }

  /* ---------------- 基础分布 ---------------- */

  /** 标准正态（Box-Muller，只用一次 cos 分支就够） */
  gauss() {
    const u = Math.max(1e-9, this.rng());
    const v = this.rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** 对数正态：右偏，偶尔拖长尾 —— 反应时间的正确形状 */
  logNormal(meanSec, sigma) {
    return meanSec * Math.exp(this.gauss() * sigma);
  }

  /* ---------------- 节奏 ---------------- */

  /** 棋盘安静下来 → 决定投哪儿，中间愣一下 */
  reactionMs() {
    return clamp(this.logNormal(this.cfg.reactionMean, this.cfg.reactionSigma) * 1000 * this.tempo, 60, 4000);
  }

  /** 瞄准到位 → 按下，中间确认一下（真人会再看一眼对准没有） */
  dwellMs() {
    return clamp(this.logNormal(this.cfg.dwellMean, 0.45) * 1000 * this.tempo, 25, 1200);
  }

  /** 投完 → 下一轮，看一眼结果再动 */
  postDropMs() {
    return clamp(this.logNormal(this.cfg.postDropMean, 0.4) * 1000 * this.tempo, 50, 2500);
  }

  /** 这一投之后要不要走神？返回毫秒数或 0 */
  maybeBreakMs() {
    const c = this.cfg;
    if (this.rng() < c.awayChance) {
      return (c.awayMin + this.rng() * (c.awayMax - c.awayMin)) * 1000;
    }
    if (this.rng() < c.breakChance) {
      return (c.breakMin + this.rng() * (c.breakMax - c.breakMin)) * 1000;
    }
    return 0;
  }

  /** 走神的时候鼠标要不要挪开 */
  wantsMouseAway() { return this.rng() < this.cfg.moveAwayChance; }

  /* ---------------- 鼠标轨迹 ---------------- */

  /**
   * 规划一次「人手式」的鼠标移动。
   *
   * @param {number} x0 @param {number} y0 当前位置
   * @param {number} x1 @param {number} y1 目标位置
   * @returns {{points:Array<{x:number,y:number,dt:number}>, durationMs:number}}
   *          points 里每个点带「走到这里之后停多少毫秒」，dt 已经含抖动
   */
  planMove(x0, y0, x1, y1) {
    const c = this.cfg;
    const rng = this.rng;
    const dx = x1 - x0, dy = y1 - y0;
    const D = Math.hypot(dx, dy);
    const dt0 = 1000 / 60;

    if (D < 0.6) {
      return { points: [{ x: x1, y: y1, dt: dt0 * 2 }], durationMs: dt0 * 2 };
    }

    /* Fitts 定律：T = a + b·log2(D/W + 1)。W 取水果直径量级的目标宽度 */
    const Wt = 18;
    let T = 0.085 + 0.105 * Math.log2(D / Wt + 1);
    T *= Math.exp(this.gauss() * 0.20);     // 每次移动的速度波动
    T *= this.tempo;
    T = clamp(T, 0.09, 1.8);

    const ux = dx / D, uy = dy / D;
    const nx = -uy, ny = ux;                // 垂直方向：做弧线和过冲偏转用

    /* 长距离的过冲：先冲过头，再折回来修正（人手最典型的特征之一） */
    const willOvershoot = D > 110 && rng() < c.overshootChance;
    const overAmp = willOvershoot ? (0.03 + rng() * 0.07) * D : 0;
    const overSign = rng() < 0.5 ? 1 : -1;

    /* 路径弧度：垂直方向的正弦偏移，不让轨迹是一条数学直线 */
    const curve = this.gauss() * c.curveAmp * Math.min(1, D / 160) * (rng() < 0.5 ? 1 : -1);

    const phases = [];
    if (willOvershoot) {
      const mx = x1 + ux * overAmp * overSign + nx * curve;
      const my = y1 + uy * overAmp * overSign + ny * curve;
      phases.push({ ax: x0, ay: y0, bx: mx, by: my, T: T * 0.68, arc: 1 });
      phases.push({ ax: mx, ay: my, bx: x1, by: y1, T: T * 0.32 + 0.03, arc: 0.25 });
    } else {
      const mx = x1 + nx * curve;
      const my = y1 + ny * curve;
      phases.push({ ax: x0, ay: y0, bx: mx, by: my, T: T, arc: 1 });
    }

    const points = [];
    let total = 0;
    for (const ph of phases) {
      const n = Math.max(2, Math.round((ph.T * 1000) / dt0));
      const pdx = ph.bx - ph.ax, pdy = ph.by - ph.ay;
      const pD = Math.hypot(pdx, pdy) || 1;
      const pnx = -pdy / pD, pny = pdx / pD;
      /* 这一段的抖动主轴垂直于运动方向（手在垂直方向上的抖动最大） */
      const amp = c.tremorAmp * this.tremorGain * ph.arc;
      for (let i = 1; i <= n; i++) {
        const u = i / n;
        /* 最小 Jerk 速度剖面：s = 10u³ - 15u⁴ + 6u⁵ —— 两头慢中间快 */
        const s = 10 * u * u * u - 15 * u * u * u * u + 6 * u * u * u * u * u;
        const tSec = u * ph.T;

        const trem = amp * (
          0.7 * Math.sin(tSec * 2 * Math.PI * 9.3 + this.ph1)
          + 0.45 * Math.sin(tSec * 2 * Math.PI * 12.7 + this.ph2)
          + 0.3 * Math.sin(tSec * 2 * Math.PI * 6.1 + this.ph3)
        ) + this.gauss() * 0.16;

        const jx = pnx * trem + this.gauss() * 0.08;
        const jy = pny * trem + this.gauss() * 0.08;

        /* 采样间隔本身也抖：真人不会严格 60Hz 上报坐标 */
        const dt = (ph.T * 1000 / n) * (0.82 + this.rng() * 0.36);
        points.push({ x: ph.ax + pdx * s + jx, y: ph.ay + pdy * s + jy, dt });
        total += dt;
      }
    }

    return { points, durationMs: total };
  }

  /**
   * 到位之后的小幅微调：人手常见 1~3 次 1~3px 的修正。
   * @returns {Array<{x:number,y:number,dt:number}>}
   */
  planMicroAdjust(x, y) {
    if (this.rng() >= this.cfg.microChance) return [];
    const n = 1 + ((this.rng() * 3) | 0);
    const out = [];
    let cx = x, cy = y;
    for (let i = 0; i < n; i++) {
      cx += this.gauss() * 2.2;
      cy += this.gauss() * 1.4;
      out.push({ x: cx, y: cy, dt: 30 + this.rng() * 70 });
    }
    return out;
  }

  /* ---------------- 失误 ---------------- */

  /**
   * 瞄准偏差。返回 px 偏移量（0 表示这投瞄得很准）。
   * 小偏差由 tremor 天然产生，这里只负责「明显瞄偏」。
   */
  aimOffsetPx() {
    const c = this.cfg;
    if (this.rng() >= c.errorChance) return 0;
    const mag = 2 + Math.pow(this.rng(), 1.6) * c.errorMaxPx;
    return (this.rng() < 0.5 ? -1 : 1) * mag;
  }

  /** 这一投是不是「差不多就投了」——用次优候选点 */
  sloppy() { return this.rng() < this.cfg.slopChance; }

  /** 次优抽样的温度（0 = 不抽样） */
  temperature() { return this.sloppy() ? this.cfg.slopTemp : 0; }

  /** 要不要改用键盘微调 */
  useKeys() { return this.rng() < this.cfg.keyChance; }

  /**
   * 键盘微调方案：模拟按 ← / → 几下。
   * game.js 里每按一次 aimX ±14px，然后空格投放。
   * @returns {{dir:number, presses:number, gapMs:number}|null}
   */
  planKeyTune(errPx) {
    const mag = Math.abs(errPx);
    if (mag < 6) return null;                 // 差得太少，真人也懒得按键
    const presses = clamp(Math.round(mag / 14), 1, 3);
    return {
      dir: errPx > 0 ? 1 : -1,                // 1 = 往右
      presses,
      gapMs: 90 + this.rng() * 160,           // 按键之间也要有间隔
    };
  }

  /** 「去看别的地方」时的落点：棋盘外、旁边那块面板上 */
  awayPoint(boardRect) {
    return {
      x: boardRect.left + boardRect.width + 60 + this.rng() * 120,
      y: boardRect.top + 120 + this.rng() * 200,
    };
  }

  /* ---------------- 统计 ---------------- */

  tick() { this.dropCount++; }
}

/**
 * 自检：把几种典型移动的时长和点数打出来，确认参数没跑偏。
 * 用法：node src/human.js
 */
export function selfTest() {
  const h = new Human({}, 7);
  const cases = [[200, 400, 205, 400], [200, 400, 300, 380], [60, 200, 380, 520], [210, 420, 212, 418]];
  console.log('Fitts 轨迹自检（tempo=1.0）');
  for (const [x0, y0, x1, y1] of cases) {
    const m = h.planMove(x0, y0, x1, y1);
    const D = Math.hypot(x1 - x0, y1 - y0);
    const last = m.points[m.points.length - 1];
    console.log(`  ${D.toFixed(0).padStart(4)}px  ${String(m.points.length).padStart(3)} 个采样点`
      + `  用时 ${(m.durationMs / 1000).toFixed(3)}s`
      + `  落点偏差 ${Math.hypot(last.x - x1, last.y - y1).toFixed(2)}px`);
  }
  const rs = [];
  for (let i = 0; i < 2000; i++) rs.push(h.reactionMs());
  rs.sort((a, b) => a - b);
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  console.log(`反应时间  中位 ${rs[1000].toFixed(0)}ms  均值 ${mean.toFixed(0)}ms  `
    + `P10 ${rs[200].toFixed(0)}  P90 ${rs[1800].toFixed(0)}  P99 ${rs[1980].toFixed(0)}`);
  let errs = 0;
  for (let i = 0; i < 10000; i++) if (h.aimOffsetPx() !== 0) errs++;
  console.log(`明显瞄偏概率  ${(errs / 10000 * 100).toFixed(2)}%`);
}

if (process.argv[1] && /human\.js$/.test(process.argv[1])) selfTest();
