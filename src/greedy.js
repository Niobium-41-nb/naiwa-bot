/* ============================================================
 *  greedy.js — 贪心投放决策（纯函数，零依赖）
 *
 *  为什么不用 RL、也不用「把整局游戏跑 N 步前瞻」：
 *  这里要的是**像个真人一样贪心**，不是把游戏解算到最优。
 *  真人做的是三件事，本模块也只做这三件事：
 *
 *    1) 「这颗掉下去会滚到哪儿？」—— 用一颗球的简易物理仿真回答：
 *       重力、弹性、摩擦、质量加权推开，常数全部照抄 game.js，
 *       所以它和真实落点的偏差只有几 px（tools/diag_landing.js 可量）。
 *    2) 「能合出什么、能连几个？」—— 仿真过程中一碰到同级球就立刻合成，
 *       合成出来的更大的球接着往下落、接着撞，连击自然就出来了。
 *       这和游戏里「接触即合成」的判定是同一个规则。
 *    3) 「合完之后棋盘变好了还是变坏了？」—— 堆高了没有、顶到警戒线没有、
 *       表面是平的还是坑坑洼洼。合成分减去这些代价 = 这个投放点的价值。
 *
 *  取价值最高的候选点，就是贪心。
 *  瞄不准、看走眼、手抖、走神这些**不完美**不在这里做 —— 由 human.js 负责。
 *  决策归决策，手感归手感。
 * ============================================================ */

/* 与 game.js 顶部常量逐字对应（改游戏了这里也要跟着改） */
export const GEO = Object.freeze({
  W: 420,
  H: 700,
  WALL: 10,
  DROP_Y: 74,
  DANGER_Y: 142,
  FLOOR_Y: 690,        // H - WALL
  X_MIN: 10,           // WALL
  X_MAX: 410,          // W - WALL
  GRAVITY: 2600,
});

export const MERGE_SCORE = Object.freeze([0, 1, 3, 6, 10, 15, 21, 28, 36, 45, 55]);
export const MAX_TIER = 10;
export const MAX_BONUS = 500;   // 两只神奶蛙对爆
const MERGE_PAD = 0.8;          // 与 game.js 的 MERGE_PAD 一致
const DROP_VY = 130;            // makeBall(x, DROP_Y, tier, 0, 130)

/* ---------------------------------------------------------
 *  参数
 * ------------------------------------------------------- */

export const DEFAULT_CFG = Object.freeze({
  /* —— 单体仿真（常数全部照抄 game.js）—— */
  sim: Object.freeze({
    subSteps: 3,          // game.js 的 SUBSTEPS
    iterations: 6,        // game.js 的 ITER
    maxCorr: 4,           // game.js 里每轮位置修正的硬上限 —— 正是它让球不会被弹飞
    corrSlack: 0.05,
    corrScale: 0.9,
    friction: 0.955,      // FRICTION：接触时对 vx 的切向摩擦
    /* 撞球后切向速度保留多少。游戏里只对 vx 乘 0.955 的摩擦，
       但真实情况是「被撞的那颗球自己也在一整堆里」，会吃掉更多切向动能。
       这个折扣是实测调出来的（tools/diag_landing.js），不是游戏里的常数。 */
    tangentialRetain: 0.55,
    ballRest: 0.38,       // RESTITUTION
    wallRest: 0.45,       // WALL_RESTITUTION
    restThreshold: 55,    // REST_THRESHOLD
    maxFrames: 240,       // 单次下落最多推进 4 秒
    restSpeed: 70,        // 速度低于它 + 有接触 = 认为躺住了
    restFrames: 6,
    /* 邻居球被推开多少。1 = 完全照搬 PBD 的 invMass 分配；
       调小相当于把整堆看成「被下面托住的整体」——真人眼里的堆也确实是这样。
       0.5 是 tools/diag_landing.js 实测下来的最优值（|Δy| 40→30px）。 */
    pushOthers: 0.5,
  }),

  /* —— 评分权重 —— */
  wMerge: 8,            // 每 1 分合成分的价值
  wTop: 40,             // 堆顶越过「警戒线 + 余量」后，每 px 罚分
  topMargin: 4,         // 安全带：顶到 146 就开始罚
  wHeight: 60,          // (堆高 / 地面高)^2 的系数
  wRough: 0.5,          // 表面起伏（相邻列高差的平均值，px）
  wHigh: 0.30,          // 落点本身偏高（超过 highCap 之后每 px）
  highCap: 120,
  wPair: 0,             // 同级水果贴在一起的势能（将来能合的机会）。
                        // 实测是负收益：为了「摆得好看」牺牲即时合成，
                        // 查全率从 79% 掉到 38%，均分也没涨，所以默认关闭。
                        // 想试就设成 40 / 100 / 220 跑 tools/bench.js 对比。
  wMove: 0.12,          // 横向移动距离（省事 + 更像人：不会来回横跳）
  wCenter: 0.012,       // 略微偏好中间：只用来打破「开局空棋盘」这类平局，
                        // 真人也总是从中路开始，而不是先贴左墙

  cascadeDepth: 16,     // 连击最多推演这么多层
  coarseStep: 8,        // 粗扫步长 px
  refineTop: 4,         // 粗扫后取前几名做细扫
  /* 多参数集成：对结果的分叉做平均，代价是决策耗时 ×(1+n)。
     null = 只跑一套参数。见 tools/bench.js 的实测对比。 */
  ensemble: null,       // 例如 [{ tangentialRetain: 0.35 }, { pushOthers: 0.9 }]
});

export function makeCfg(over = {}) {
  return {
    ...DEFAULT_CFG,
    ...over,
    sim: { ...DEFAULT_CFG.sim, ...(over.sim || {}) },
  };
}

/* ---------------------------------------------------------
 *  1) 单体仿真：这一颗球会滚到哪、会合出什么
 * ------------------------------------------------------- */

const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));

/**
 * 让 ball 从当前位置往下落，直到躺住或撞上同级球。
 * **会就地修改 list 里其它球的位置**（质量加权推开，和游戏一致）。
 *
 * 这里逐条复刻 game.js 的 stepPhysics：
 *   积分 → 6 轮位置约束（每轮每对最多推 4px）→ **由位置差反推速度**（PBD）
 *   → 用碰撞前速度算弹性冲量。
 * 关键在第三、四步：速度不是自己积分出来的，而是「实际挪了多远 / dt」，
 * 所以撞进堆里的一瞬间速度就被约束吃掉了，球只会轻轻滚开，不会弹飞。
 *
 * @returns {{x:number, y:number, mergeWith:number}} mergeWith >= 0 表示碰到了
 *           list 里这个下标的同级球（游戏里这一刻就合成了）
 */
function fallUntilContact(list, ball, cfg) {
  const S = cfg.sim;
  const dt = (1 / 60) / S.subSteps;
  const invDt = 1 / dt;
  const ITER = S.iterations;
  const rest2 = S.restSpeed * S.restSpeed;
  const thr = S.restThreshold;
  const nList = list.length;

  let x = ball.x, y = ball.y, r = ball.r, tier = ball.tier;
  let vx = ball.vx || 0;
  let vy = ball.vy === undefined ? 0 : ball.vy;
  let quiet = 0;

  /* 每个子步最多 4 组球球接触（复用，避免每次分配） */
  const bbNx = new Float64Array(4), bbNy = new Float64Array(4);
  const bbIm = new Float64Array(4), bbIb = new Float64Array(4);

  for (let f = 0; f < S.maxFrames; f++) {
    let touch = false;      // 本帧是否有接触（决定要不要判断「躺住」）

    for (let s = 0; s < S.subSteps; s++) {
      /* ---------- 1) 积分 ---------- */
      vy += GEO.GRAVITY * dt;
      const pvx = vx, pvy = vy;      // 求解前速度，弹性冲量用它
      const px = x, py = y;          // 积分前位置，最后用来反推速度
      x += vx * dt;
      y += vy * dt;

      let hit = 0;                   // 本子步的接触数（>0 则摩擦生效）
      let wnx = 0, wny = 0;          // 墙的法线（it === 0 时记一次）
      let nbb = 0;                   // 球球接触数（it === 0 时收集）

      /* ---------- 2) 位置约束求解 ---------- */
      for (let it = 0; it < ITER; it++) {
        /* 墙 / 地面：一次到位 */
        if (x - r < GEO.X_MIN) {
          x = GEO.X_MIN + r; hit++;
          if (it === 0) { wnx = 1; wny = 0; }
        } else if (x + r > GEO.X_MAX) {
          x = GEO.X_MAX - r; hit++;
          if (it === 0) { wnx = -1; wny = 0; }
        }
        if (y + r > GEO.FLOOR_Y) {
          y = GEO.FLOOR_Y - r; hit++;
          if (it === 0) { wnx = 0; wny = -1; }
        }
        if (y - r < 0) {
          y = r; hit++;
          if (it === 0) { wnx = 0; wny = 1; }
        }

        /* 球球 */
        for (let i = 0; i < nList; i++) {
          const b = list[i];
          const d = r + b.r;
          const dx = x - b.x;
          const dy = y - b.y;
          const d2 = dx * dx + dy * dy;
          if (d2 >= d * d) continue;

          /* 同级接触 = 游戏里这一刻就合成，落点预测到此为止 */
          if (b.tier === tier) return { x, y, mergeWith: i };

          const dist = Math.sqrt(d2) || 1e-6;
          const nx = dx / dist, ny = dy / dist;   // b → 本球
          const pen = d - dist;
          if (it === 0) hit++;
          const corr = Math.min(pen - S.corrSlack, S.maxCorr) * S.corrScale;
          if (corr <= 0) continue;

          /* 质量加权：小水果被大水果推得远，和 PBD 的 invMass 分配一致。
             pushOthers 把「被推开的另一半」打了折 —— 现实里那半份要带动整堆。 */
          const im = 1 / (r * r), ib = 1 / (b.r * b.r);
          const wb = (ib / (im + ib)) * S.pushOthers;
          const wa = 1 - wb;
          x += nx * corr * wa; y += ny * corr * wa;
          b.x -= nx * corr * wb; b.y -= ny * corr * wb;

          /* 记下 it === 0 那一刻的接触法线，留给弹性冲量用（和游戏一致） */
          if (it === 0 && nbb < 4) {
            bbNx[nbb] = -nx; bbNy[nbb] = -ny;    // 本球 → 对方
            bbIm[nbb] = im; bbIb[nbb] = ib;
            nbb++;
          }
        }
      }

      /* ---------- 3) 由位置差反推速度（PBD） ---------- */
      let nvx = (x - px) * invDt;
      let nvy = (y - py) * invDt;
      if (hit > 0) nvx *= S.friction;
      vx = nvx; vy = nvy;

      /* ---------- 4) 弹性冲量 ---------- */
      /* 撞墙 / 地面 */
      if ((wnx || wny) && (pvx * wnx + pvy * wny) < -thr) {
        const target = -S.wallRest * (pvx * wnx + pvy * wny);
        const j = target - (vx * wnx + vy * wny);
        if (j > 0) { vx += j * wnx; vy += j * wny; }
      }
      /* 撞球：把「法向相对速度」直接改写成 e × 碰撞前的值。
         对方那半份冲量这里不追踪（它被整堆托着），只取本球应得的那一份。 */
      for (let k = 0; k < nbb; k++) {
        const nx = bbNx[k], ny = bbNy[k];
        const vnPre = pvx * nx + pvy * ny;          // >0 表示相互靠近
        if (vnPre <= thr) continue;
        const vnPost = vx * nx + vy * ny;
        const target = -S.ballRest * vnPre;
        const j = (vnPost - target) / (bbIm[k] + bbIb[k]);
        if (j > 0) {
          const tx = -ny, ty = nx;
          const vt = (vx * tx + vy * ty) * S.tangentialRetain;
          const vn = vnPost - j * bbIm[k];
          vx = vn * nx + vt * tx;
          vy = vn * ny + vt * ty;
        }
      }

      if (hit > 0) touch = true;
    }

    if (touch && vx * vx + vy * vy < rest2) {
      if (++quiet >= S.restFrames) break;
    } else {
      quiet = 0;
    }
  }

  return { x, y, mergeWith: -1 };
}

/**
 * 一次投放在**当下**能拿到的全部结果：落点、连击、分数、棋盘。
 *
 * @returns {{board:Array, gain:number, bonus:number, merges:Array,
 *            topTier:number, firstRest:object|null, fused:boolean}}
 */
export function simulateDrop(board, tier, x, radii, cfg = DEFAULT_CFG) {
  const list = new Array(board.length);
  for (let i = 0; i < board.length; i++) {
    const b = board[i];
    list[i] = { x: b.x, y: b.y, r: b.r, tier: b.tier };
  }

  let r = radii[tier];
  let ball = {
    x: clamp(x, GEO.X_MIN + r, GEO.X_MAX - r),
    y: GEO.DROP_Y, vx: 0, vy: DROP_VY, r, tier,
  };

  let gain = 0, bonus = 0, fused = false;
  const merges = [];
  let topTier = tier;
  let firstRest = null;

  for (let level = 0; level < cfg.cascadeDepth; level++) {
    const res = fallUntilContact(list, ball, cfg);

    if (res.mergeWith < 0) {
      const rest = { x: res.x, y: res.y, r: ball.r, tier: ball.tier };
      list.push(rest);
      if (!firstRest) firstRest = rest;
      break;
    }

    const other = list[res.mergeWith];
    list.splice(res.mergeWith, 1);
    const mx = (res.x + other.x) * 0.5;
    const my = (res.y + other.y) * 0.5;

    if (ball.tier >= MAX_TIER) {
      /* 两只神奶蛙对爆：+500，棋盘上少两块最大的（游戏里还会给一枚复活币） */
      gain += MAX_BONUS;
      bonus++;
      fused = true;
      merges.push({ tier: MAX_TIER, gain: MAX_BONUS, x: mx, y: my, bonus: true });
      if (!firstRest) firstRest = { x: mx, y: my, r: ball.r, tier: ball.tier };
      break;
    }

    const nt = ball.tier + 1;
    if (nt > topTier) topTier = nt;
    gain += MERGE_SCORE[nt];
    merges.push({ tier: nt, gain: MERGE_SCORE[nt], x: mx, y: my, bonus: false });
    if (!firstRest) firstRest = { x: mx, y: my, r: ball.r, tier: ball.tier };

    /* 游戏里新球带着「两个父球速度的平均」再额外向上弹 60 */
    r = radii[nt];
    ball = {
      x: clamp(mx, GEO.X_MIN + r, GEO.X_MAX - r),
      y: Math.min(my, GEO.FLOOR_Y - r),
      vx: 0, vy: -60, r, tier: nt,
    };
  }

  return { board: list, gain, bonus, merges, topTier, firstRest, fused };
}

/* ---------------------------------------------------------
 *  2) 局面评分
 * ------------------------------------------------------- */

const COLS = 20;

/** 每列的堆顶高度（px，0 = 空列），用来衡量「堆得多高、表面多平」 */
function columnHeights(board) {
  const h = new Float64Array(COLS);
  const cw = (GEO.X_MAX - GEO.X_MIN) / COLS;
  for (let i = 0; i < board.length; i++) {
    const b = board[i];
    const c0 = Math.max(0, Math.floor((b.x - b.r - GEO.X_MIN) / cw));
    const c1 = Math.min(COLS - 1, Math.floor((b.x + b.r - GEO.X_MIN) / cw));
    const top = GEO.FLOOR_Y - (b.y - b.r);
    for (let c = c0; c <= c1; c++) if (top > h[c]) h[c] = top;
  }
  return h;
}

/** 堆顶（最小上边缘）坐标，用来判断离警戒线还有多远 */
function topEdgeOf(board) {
  let top = Infinity;
  for (let i = 0; i < board.length; i++) {
    const e = board[i].y - board[i].r;
    if (e < top) top = e;
  }
  return Number.isFinite(top) ? top : GEO.FLOOR_Y;
}

/**
 * 给「一次投放 + 它引发的连击」的结果打分。分越高越好。
 * 单位刻意做成「合成分的量级」，方便调权重。
 */
export function scoreBoard(board, gain, firstRest, cfg = DEFAULT_CFG) {
  const topEdge = topEdgeOf(board);

  /* 顶到警戒线：唯一会直接输的局面，罚得最狠 */
  const excess = Math.max(0, (GEO.DANGER_Y + cfg.topMargin) - topEdge);

  /* 整体堆高：越高压死得越快 */
  const height = (GEO.FLOOR_Y - topEdge) / GEO.FLOOR_Y;

  /* 表面起伏：坑坑洼洼会吃掉后面的空间 */
  const h = columnHeights(board);
  let rough = 0;
  for (let c = 1; c < COLS; c++) rough += Math.abs(h[c] - h[c - 1]);
  rough /= (COLS - 1);

  /* 落点自己有多高（硬往顶上塞 = 危险） */
  const placedHigh = firstRest ? Math.max(0, (GEO.FLOOR_Y - firstRest.y) - cfg.highCap) : 0;

  /* 同级水果贴不贴在一起 —— 这是「将来能不能合」的势能。
     贪心只看当下，但真人下棋时会顺手把两个一样的摆在一块儿。
     越大的水果凑一对越值钱，所以要按等级加权。 */
  let pairBonus = 0;
  if (cfg.wPair > 0) {
    for (let i = 0; i < board.length; i++) {
      const a = board[i];
      for (let j = i + 1; j < board.length; j++) {
        const b = board[j];
        if (a.tier !== b.tier) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const gap = Math.sqrt(dx * dx + dy * dy) - (a.r + b.r);
        const reach = a.r * 3.2;
        if (gap > reach) continue;
        const t = gap <= 0 ? 0 : gap / reach;
        pairBonus += (1 - t) * (1 + a.tier * 0.25);
      }
    }
  }

  return cfg.wMerge * gain
       + cfg.wPair * pairBonus
       - cfg.wTop * excess
       - cfg.wHeight * height * height
       - cfg.wRough * rough
       - cfg.wHigh * placedHigh;
}

/* ---------------------------------------------------------
 *  3) 对外接口
 * ------------------------------------------------------- */

/**
 * 评估「把 tier 级水果投在 x」。
 *
 * 结果对仿真的细枝末节是有分叉的（球撞到陡坡上时往左还是往右滚，
 * 差一点点输入就翻面），所以可以传 variants 做**多参数集成**：
 * 同一投放点用几套略微不同的参数各仿真一次，价值取平均。
 * 这样评估的是「大致会怎样」，而不是「某一个参数下的那一次」。
 *
 * @param {Array} [variants] 多套完整 cfg；不给就只用 cfg
 * @returns {{dropX:number, value:number, gain:number, board:Array, merges:Array,
 *            bonus:number, topTier:number, topEdge:number, dead:boolean, fused:boolean}}
 */
export function evaluateDrop(balls, tier, x, radii, cfg = DEFAULT_CFG, variants = null) {
  const r = radii[tier];
  const cx = clamp(x, GEO.X_MIN + r, GEO.X_MAX - r);

  const list = variants && variants.length ? variants : [cfg];
  let value = 0;
  let main = null;
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    const sim = simulateDrop(balls, tier, cx, radii, v);
    value += scoreBoard(sim.board, sim.gain, sim.firstRest, v);
    if (!main) main = sim;
  }
  value /= list.length;

  const topEdge = topEdgeOf(main.board);
  return {
    dropX: cx,
    value,
    gain: main.gain,
    landX: main.firstRest ? main.firstRest.x : cx,
    landY: main.firstRest ? main.firstRest.y : GEO.DROP_Y,
    board: main.board,
    merges: main.merges,
    bonus: main.bonus,
    topTier: main.topTier,
    topEdge,
    fused: main.fused,
    dead: topEdge < GEO.DANGER_Y,
  };
}

/** 均匀候选点 */
export function makeCandidates(lo, hi, step = 1) {
  const out = [];
  if (hi <= lo) return [lo];
  for (let x = lo; x < hi; x += step) out.push(x);
  out.push(hi);
  return out;
}

/**
 * 贪心主入口：挑价值最高的投放点。
 *
 * 默认走「粗扫 + 细扫」：先每 coarseStep px 扫一遍（约 50 个点），
 * 再在最好的 refineTop 个点附近 1px 精修。
 * 这样既有 1px 的精度，又把仿真次数压到 100 次上下 —— 真人在 1 秒内也能瞄这么准。
 *
 * @param {object} p
 * @param {Array<{x,y,r,tier}>} p.balls
 * @param {number} p.tier
 * @param {number[]} p.radii
 * @param {number[]} [p.candidates] 直接给定候选点（评测里用动作 bin 的坐标）
 * @param {number} [p.lo] @param {number} [p.hi] @param {number} [p.step]
 * @param {number} [p.lastX]      上一次瞄准点（少横跳偏好）
 * @param {number} [p.avoidX]     想避开的点（拟人化失误用）
 * @param {number} [p.avoidPenalty]
 * @param {number} [p.temperature] >0 时按 exp(v/T) 抽样（拟人化「差不多就投了」）
 * @param {() => number} [p.random]
 */
export function chooseDrop(p, cfg = DEFAULT_CFG) {
  const { balls, tier, radii } = p;
  const r = radii[tier];
  const lo = p.lo !== undefined ? p.lo : GEO.X_MIN + r;
  const hi = p.hi !== undefined ? p.hi : GEO.X_MAX - r;

  const t0 = Date.now();
  const scored = [];

  /* 多参数集成：先把手头这套 cfg 展开成若干套 */
  let variants = null;
  if (cfg.ensemble && cfg.ensemble.length) {
    variants = [cfg];
    for (const over of cfg.ensemble) {
      variants.push(makeCfg({ ...cfg, sim: { ...cfg.sim, ...over } }));
    }
  }

  const judge = (x) => {
    const e = evaluateDrop(balls, tier, x, radii, cfg, variants);
    let v = e.value;
    /* 「少横跳」「靠中间」「避开某点」都按瞄准点算：
       真人关心的是鼠标要跑多远、以及自己习惯站哪儿 */
    v -= cfg.wCenter * Math.abs(e.dropX - GEO.W / 2);
    if (p.lastX !== undefined && Number.isFinite(p.lastX)) {
      v -= cfg.wMove * Math.abs(e.dropX - p.lastX) / GEO.W;
    }
    if (p.avoidX !== undefined && Number.isFinite(p.avoidX)) {
      v -= (p.avoidPenalty || 0) * Math.exp(-((e.dropX - p.avoidX) ** 2) / (2 * 12 * 12));
    }
    const rec = { x: e.dropX, value: v, gain: e.gain, merges: e.merges, bonus: e.bonus,
                  topTier: e.topTier, topEdge: e.topEdge, dead: e.dead, fused: e.fused,
                  landX: e.landX, landY: e.landY };
    scored.push(rec);
    return rec;
  };

  if (p.candidates) {
    for (const x of p.candidates) judge(x);
  } else if (p.step) {
    for (const x of makeCandidates(lo, hi, p.step)) judge(x);
  } else {
    /* 粗扫 */
    const seen = new Set();
    const coarse = makeCandidates(lo, hi, cfg.coarseStep);
    for (const x of coarse) { seen.add(x); judge(x); }
    /* 细扫：每个粗扫胜者周围 ±coarseStep，1px 一格 */
    const winners = [...scored].sort((a, b) => b.value - a.value).slice(0, cfg.refineTop);
    for (const w of winners) {
      const a = Math.max(lo, w.x - cfg.coarseStep);
      const b2 = Math.min(hi, w.x + cfg.coarseStep);
      for (let x = a; x <= b2; x += 1) {
        if (seen.has(x)) continue;
        seen.add(x);
        judge(x);
      }
    }
  }

  scored.sort((a, b) => b.value - a.value);

  let pick = scored[0];
  let sampled = false;
  const T = p.temperature || 0;
  if (T > 0 && scored.length > 1 && p.random) {
    /* 玻尔兹曼抽样：温度越高越容易选到次优解 —— 真人本来就常常「差不多就投了」 */
    const top = scored[0].value;
    const head = scored.slice(0, Math.min(12, scored.length));
    const ws = head.map((q) => Math.exp((q.value - top) / T));
    let sum = 0;
    for (const q of ws) sum += q;
    let u = p.random() * sum;
    for (let i = 0; i < head.length; i++) {
      u -= ws[i];
      if (u <= 0) { pick = head[i]; sampled = i !== 0; break; }
    }
  }

  return {
    x: pick.x, dropX: pick.x, landX: pick.landX, landY: pick.landY,
    value: pick.value, gain: pick.gain, merges: pick.merges, bonus: pick.bonus,
    topTier: pick.topTier, topEdge: pick.topEdge, dead: pick.dead, fused: pick.fused,
    ranked: scored, sampled, ms: Date.now() - t0,
  };
}
