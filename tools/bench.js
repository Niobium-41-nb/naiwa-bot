/* ============================================================
 *  bench.js — 拿原版物理引擎评测贪心策略
 *
 *  环境（naiwa-rl）直接 eval 线上 game.js，物理零移植，
 *  所以这里跑出来的分数就是「这套贪心在真游戏里能打多少分」。
 *
 *  同时会顺便量一下 greedy.js 的落点预测有多准：
 *  每次投放前记下预测的落点，投放后跟引擎里那颗球的真实位置对比。
 *  预测偏差直接决定合成推演对不对，是这套贪心最关键的误差来源。
 *
 *  用法：
 *    node tools/bench.js --games 200
 *    node tools/bench.js --games 200 --strategy random
 *    node tools/bench.js --games 50 --quiet --json
 * ============================================================ */

import { NaiwaEnv } from '../../naiwa-rl/src/env.js';
import { actionToX, N_ACTIONS } from '../../naiwa-rl/src/obs.js';
import { chooseDrop, makeCfg } from '../src/greedy.js';

/* ---------- 命令行 ---------- */

function parseArgs(argv) {
  const out = { games: 200, strategy: 'greedy', seed: 1000, json: false, quiet: false, step: 1 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--games') out.games = Number(argv[++i]);
    else if (a === '--strategy') out.strategy = argv[++i];
    else if (a === '--seed') out.seed = Number(argv[++i]);
    else if (a === '--json') out.json = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--step') out.step = Number(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv);

/* ---------- 取半径表 ---------- */

const probe = new NaiwaEnv();
const FRUITS = probe.D.FRUITS;
const radii = FRUITS.map((f) => f.r);
const shapeOf = (t) => probe.D.shapeOf(t);

/** 动作 bin 的横坐标（与游戏 tryDrop 的 clamp 完全一致） */
function binXs(tier) {
  const xs = new Array(N_ACTIONS);
  for (let b = 0; b < N_ACTIONS; b++) xs[b] = actionToX(b, tier, shapeOf, FRUITS);
  return xs;
}

/* ---------- 策略 ---------- */

/** 随机投放：用来做对照 */
function policyRandom() {
  return (Math.random() * N_ACTIONS) | 0;
}

/** 贪心：每个 pending 等级的动作 bin 横坐标只算一次 */
function makePolicyGreedy(greedyCfg) {
  const cache = new Map();
  return (st, liveBalls) => {
    const tier = st.pending;
    let xs = cache.get(tier);
    if (!xs) { xs = binXs(tier); cache.set(tier, xs); }
    const pick = chooseDrop({ balls: liveBalls, tier, radii, candidates: xs }, greedyCfg);
    /* 反查：离选定 x 最近的 bin */
    let bestBin = 0, bestD = Infinity;
    for (let b = 0; b < N_ACTIONS; b++) {
      const d = Math.abs(xs[b] - pick.x);
      if (d < bestD) { bestD = d; bestBin = b; }
    }
    return { action: bestBin, pick };
  };
}

/* ---------- 主循环 ---------- */

const cfg = makeCfg(process.env.NAIWA_CFG ? JSON.parse(process.env.NAIWA_CFG) : {});
const env = new NaiwaEnv({ autoReset: true });
const envState = () => env.state;
const greedyPolicy = args.strategy === 'random' ? null : makePolicyGreedy(cfg);

const scores = [];
const dropCounts = [];
const maxTiers = [];
const errXs = [];
const errYs = [];
const decisionsMs = [];
/* 合成预测的混淆矩阵：预测会合的 / 实际合了的 */
let predMerge = 0, predMergeHit = 0, actualMerge = 0;
let scoreGainPred = 0, scoreGainReal = 0;
let decisions = 0;
let seed = args.seed >>> 0;

env.reset(seed);

const t0 = Date.now();
while (scores.length < args.games && decisions < 400000) {
  const st = envState();
  if (st.over) { env.step(0); continue; }         // 兜底，正常路径不会走到

  /* 当前棋盘（活着的球） */
  const live = [];
  for (const b of st.balls) if (!b.dead) live.push({ x: b.x, y: b.y, r: b.r, tier: b.tier });

  let action;
  let predicted = null;
  let predTier = -1;
  let prevSet = null;

  if (args.strategy === 'random') {
    action = policyRandom();
  } else {
    const res = greedyPolicy(st, live);
    action = res.action;
    predicted = res.pick;
    predTier = st.pending;
    prevSet = new Set(st.balls);
  }

  const tStart = Date.now();
  const r = env.step(action);
  decisionsMs.push(Date.now() - tStart);
  decisions++;

  /* —— 落点模型误差 —— */
  if (predicted && !r.done && prevSet) {
    const added = st.balls.filter((b) => !prevSet.has(b) && b.tier === predTier);
    for (const b of added) {
      errXs.push(Math.abs(b.x - predicted.landX));
      errYs.push(Math.abs(b.y - predicted.landY));
    }
    /* —— 合成预测 vs 实际 —— */
    const realGain = r.reward;
    scoreGainPred += predicted.gain;
    scoreGainReal += realGain;
    const saidMerge = predicted.gain > 0;
    const didMerge = realGain > 0;
    if (saidMerge) predMerge++;
    if (didMerge) actualMerge++;
    if (saidMerge && didMerge) predMergeHit++;
  }

  if (r.done) {
    scores.push(r.info.episodeScore);
    dropCounts.push(r.info.drops);
    maxTiers.push(r.info.maxTier);
    if (!args.quiet) {
      const n = scores.length;
      if (n % 10 === 0 || n === 1) {
        process.stdout.write(`  第 ${String(n).padStart(4)} 局  得分 ${String(r.info.episodeScore).padStart(6)}`
          + `  投放 ${String(r.info.drops).padStart(4)} 次  最大 ${r.info.maxTier} 级\n`);
      }
    }
    seed = (Math.imul(seed ^ 0x9E3779B9, 1664525) + 1013904223) >>> 0;
    env.reset(seed);
  }
}

const wall = (Date.now() - t0) / 1000;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};

const report = {
  strategy: args.strategy,
  games: scores.length,
  meanScore: +mean(scores).toFixed(1),
  medianScore: median(scores),
  maxScore: Math.max(...scores),
  p90Score: [...scores].sort((a, b) => a - b)[Math.floor(scores.length * 0.9)] ?? 0,
  meanDrops: +mean(dropCounts).toFixed(1),
  meanMaxTier: +mean(maxTiers).toFixed(2),
  landErrX: +mean(errXs).toFixed(2),
  landErrY: +mean(errYs).toFixed(2),
  landErrYp90: +( [...errYs].sort((a, b) => a - b)[Math.floor(errYs.length * 0.9)] ?? 0).toFixed(1),
  samples: errYs.length,
  wallSec: +wall.toFixed(1),
  /* 合成预测质量 */
  predMergeRate: +(predMerge / Math.max(1, decisions)).toFixed(3),
  actualMergeRate: +(actualMerge / Math.max(1, decisions)).toFixed(3),
  mergePrecision: +(predMergeHit / Math.max(1, predMerge)).toFixed(3),
  mergeRecall: +(predMergeHit / Math.max(1, actualMerge)).toFixed(3),
  gainPredVsReal: +(scoreGainPred / Math.max(1, scoreGainReal)).toFixed(3),
};

/* 每个候选点的决策耗时（只在 greedy 下有意义） */
if (decisionsMs.length) {
  const sorted = [...decisionsMs].sort((a, b) => a - b);
  report.greedyMsMean = +mean(decisionsMs).toFixed(2);
  report.greedyMsP95 = +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(1);
  report.greedyMsMax = sorted[sorted.length - 1];
}

if (args.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('');
  console.log(`策略 ${report.strategy}  ·  ${report.games} 局  ·  用时 ${report.wallSec}s`);
  console.log('─'.repeat(52));
  console.log(`  平均分     ${report.meanScore}`);
  console.log(`  中位数     ${report.medianScore}`);
  console.log(`  最高分     ${report.maxScore}`);
  console.log(`  P90        ${report.p90Score}`);
  console.log(`  平均投放   ${report.meanDrops} 次/局`);
  console.log(`  平均最大级 ${report.meanMaxTier} / 10`);
  console.log('─'.repeat(52));
  console.log(`  落点预测误差  |Δx| ${report.landErrX}px   |Δy| ${report.landErrY}px`
    + `  (P90 |Δy| ${report.landErrYp90}px, n=${report.samples})`);
  console.log(`  合成预测      预测会合 ${(report.predMergeRate * 100).toFixed(0)}%  `
    + `实际合了 ${(report.actualMergeRate * 100).toFixed(0)}%  `
    + `查准 ${(report.mergePrecision * 100).toFixed(0)}%  查全 ${(report.mergeRecall * 100).toFixed(0)}%  `
    + `预测分/实际分 ${report.gainPredVsReal}`);
  if (report.greedyMsMean !== undefined) {
    console.log(`  单次决策      平均 ${report.greedyMsMean}ms   P95 ${report.greedyMsP95}ms   最慢 ${report.greedyMsMax}ms`);
  }
}
