/* ============================================================
 *  diag_landing.js — 落点模型的诊断
 *
 *  评测里量到的误差有两个来源，必须分开看：
 *    A. 环境判定「静止」的阈值是 110px/s，所以量到的位置可能还在滑；
 *    B. 模型本身预测得不准（球的弹性、滚动、被邻居挤开）。
 *  这里对同一个投放同时记录「环境说静止的那一刻」与「再空推 2 秒真正躺平后」，
 *  两者一比就知道误差该算在谁头上。
 *
 *  用法：node tools/diag_landing.js [--cases 40]
 * ============================================================ */

import { NaiwaEnv } from '../../naiwa-rl/src/env.js';
import { actionToX, N_ACTIONS } from '../../naiwa-rl/src/obs.js';
import { chooseDrop, makeCfg } from '../src/greedy.js';

const argv = process.argv;
const getArg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const getJson = (k) => {
  /* 命令行传 JSON 在各家 shell 里引号都很容易被打飞，
     所以同时支持环境变量 NAIWA_CFG。 */
  if (process.env.NAIWA_CFG) return JSON.parse(process.env.NAIWA_CFG);
  const i = argv.indexOf(k);
  return i >= 0 ? JSON.parse(argv[i + 1]) : {};
};
const CASES = getArg('--cases', 40);
const QUIET = argv.includes('--quiet');
const PRE_SETTLE = argv.includes('--pre-settle');

/* 铺棋盘用的随机动作要可复现，否则两套参数没法比 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20260101);

const env = new NaiwaEnv({ autoReset: true });
const FRUITS = env.D.FRUITS;
const radii = FRUITS.map((f) => f.r);
const cfg = makeCfg(getJson('--cfg'));

const stats = { now: [], rest: [] };
let seed = 4242;
env.reset(seed);

let done = 0;
let step = 0;
while (done < CASES && step < 6000) {
  const st = env.state;

  /* 可选：先把物理推到「真静止」再读棋盘。
     用来区分「模型错」和「读到的棋盘还在动」。 */
  if (PRE_SETTLE) {
    for (let k = 0; k < 400; k++) {
      let moving = false;
      for (const b of st.balls) {
        if (b.dead) continue;
        if (b.vx * b.vx + b.vy * b.vy > 25) { moving = true; break; }
      }
      if (!moving) break;
      env.D.update(1 / 60);
    }
  }

  const live = [];
  for (const b of st.balls) if (!b.dead) live.push({ x: b.x, y: b.y, r: b.r, tier: b.tier });

  const tier = st.pending;
  const xs = [];
  for (let b = 0; b < N_ACTIONS; b++) xs.push(actionToX(b, tier, (t) => env.D.shapeOf(t), FRUITS));

  /* 前 15 次用随机投放把棋盘铺起来，之后才开始量 */
  let action;
  let pred = null;
  let prevSet = null;
  if (step < 8 || step % 7 !== 0) {
    action = (rnd() * N_ACTIONS) | 0;
  } else {
    const pick = chooseDrop({ balls: live, tier, radii, candidates: xs }, cfg);
    pred = pick;
    let bestBin = 0, bestD = Infinity;
    for (let b = 0; b < N_ACTIONS; b++) {
      const d = Math.abs(xs[b] - pick.dropX);
      if (d < bestD) { bestD = d; bestBin = b; }
    }
    action = bestBin;
    prevSet = new Set(st.balls);
  }

  const r = env.step(action);
  step++;

  if (pred && !r.done && prevSet) {
    const added = st.balls.filter((b) => !prevSet.has(b) && b.tier === tier);
    if (added.length === 1) {
      const nb = added[0];
      const dxNow = Math.abs(nb.x - pred.landX);
      const dyNow = Math.abs(nb.y - pred.landY);
      /* 再空推 2 秒，让它真正躺平 */
      for (let k = 0; k < 120; k++) env.D.update(1 / 60);
      const dxRest = Math.abs(nb.x - pred.landX);
      const dyRest = Math.abs(nb.y - pred.landY);
      stats.now.push([dxNow, dyNow]);
      stats.rest.push([dxRest, dyRest]);
      if (!QUIET && stats.now.length <= 15) {
        console.log(`  投在 x=${pred.dropX.toFixed(1)} → 预测落在 (${pred.landX.toFixed(1)}, ${pred.landY.toFixed(1)})`
          + `  实测静止 (${nb.x.toFixed(1)}, ${nb.y.toFixed(1)})  Δ静止 ${dxNow.toFixed(1)}/${dyNow.toFixed(1)}`
          + `  Δ躺平 ${dxRest.toFixed(1)}/${dyRest.toFixed(1)}`);
      }
      done++;
    }
  }

  if (r.done) {
    seed = (Math.imul(seed ^ 0x9E3779B9, 1664525) + 1013904223) >>> 0;
    env.reset(seed);
  }
}

const mean = (a, i) => (a.length ? a.reduce((s, x) => s + x[i], 0) / a.length : NaN);
const p90 = (a, i) => (a.length
  ? [...a].sort((p, q) => p[i] - q[i])[Math.min(a.length - 1, Math.floor(a.length * 0.9))][i]
  : NaN);
console.log('');
console.log(`样本 ${stats.now.length} 次投放   参数 ${JSON.stringify(cfg.sim)}`);
console.log(`  环境判定静止时   |Δx| ${mean(stats.now, 0).toFixed(1)}px  |Δy| ${mean(stats.now, 1).toFixed(1)}px`);
console.log(`  真正躺平后       |Δx| ${mean(stats.rest, 0).toFixed(1)}px  |Δy| ${mean(stats.rest, 1).toFixed(1)}px`
  + `   (P90 |Δy| ${p90(stats.rest, 1).toFixed(1)}px)`);
