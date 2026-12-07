/**
 * QTC Observatory v1.2.0 — 因果对照差分、额度耗用率微分守恒与在线自修正计量引擎
 *
 * 核心数学重构（解决“跟谁比”与“什么是任务完成质量”两大根本问题）：
 *   1. 任务完成质量 Q_task ∈ [0, 100]：严格度量任务交付达成度与终局用户验收，彻底剥离中间命令报错与压缩次数噪声；人工评分 q_human 拥有最高覆盖权。
 *   2. 严禁无基线瞎比！构建严格的【对照基线 B -> 实验组/新阶段 A】受控因果配对框架：
 *      - 一级自对照：同一长任务中途注入「加速/优化方案」或「新批次方案」前后对照 (Phase B -> Phase A)
 *      - 二级跨会话对照：同一工程目录 (project_key) 下先后迭代的两个独立执行会话对照 (Session B -> Session A)
 *      - 三级长会话膨胀审计：同一长任务 (>85轮) 前期清爽基线段 vs 后期上下文累积段耗用率漂移对照
 *   3. 功率-速度微分守恒定律：
 *      定义额度耗用率（功率） C_dot = C / T (U/h)，省时率 s_T = (T_B - T_A) / T_B，耗用率增幅 r_burn = (C_dot_A - C_dot_B) / C_dot_B。
 *      则相对总成本变化精确服从： C_A / C_B = (1 + r_burn) * (1 - s_T)
 *      等成本零溢价耗用率上限： r_burn_neutral(s_T) = s_T / (1 - s_T)
 *      一旦 r_burn >> s_T / (1 - s_T) 且 ΔQ ≈ 0，即构成精确数学意义上的「时间没省多少，额度耗用率反而剧增（捡芝麻丢西瓜）」！
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyQualityTier } from './collector.mjs';

function parseBreakdownSafe(rawJson, fallbackScore = 62.0, hasHuman = false) {
  let obj = null;
  if (rawJson && typeof rawJson === 'string') {
    try { obj = JSON.parse(rawJson); } catch {}
  }
  const tier = classifyQualityTier(fallbackScore, hasHuman);
  const items = Array.isArray(obj?.items) ? obj.items : [];
  return {
    base: Number(obj?.base ?? 62.0),
    tier_code: tier.code,
    tier_label: tier.label,
    items,
  };
}

function quantile(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return s[base + 1] !== undefined ? s[base] + rest * (s[base + 1] - s[base]) : s[base];
}

function erf(x) {
  const sign = x >= 0 ? 1 : -1;
  const ax = Math.abs(x);
  const t = 1.0 / (1.0 + 0.3275911 * ax);
  const y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normCdf(z) {
  return 0.5 * (1.0 + erf(z / Math.SQRT2));
}

function sigmoid(z) {
  const cz = Math.max(-30, Math.min(30, z));
  return 1.0 / (1.0 + Math.exp(-cz));
}

function solveLinearSystem(A, b) {
  const d = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < d; col++) {
    let pivot = col;
    for (let r = col + 1; r < d; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) continue;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let j = col; j <= d; j++) M[col][j] /= div;
    for (let r = 0; r < d; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= d; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[d]);
}

export function multipleOlsFit(X, y, ridge = 1e-6) {
  const n = X.length;
  const d = X[0]?.length || 0;
  if (n < d + 2 || d === 0) return { beta: new Array(d).fill(0), r2: 0, n };

  const XtX = Array.from({ length: d }, () => new Array(d).fill(0));
  const Xty = new Array(d).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < d; j++) {
      Xty[j] += X[i][j] * y[i];
      for (let k = j; k < d; k++) XtX[j][k] += X[i][j] * X[i][k];
    }
  }
  for (let j = 0; j < d; j++) {
    for (let k = 0; k < j; k++) XtX[j][k] = XtX[k][j];
    if (j > 0) XtX[j][j] += ridge;
  }

  const beta = solveLinearSystem(XtX, Xty);
  const meanY = y.reduce((a, v) => a + v, 0) / n;
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < n; i++) {
    let pred = 0;
    for (let j = 0; j < d; j++) pred += X[i][j] * beta[j];
    ssTot += (y[i] - meanY) ** 2;
    ssRes += (y[i] - pred) ** 2;
  }
  const r2 = ssTot > 1e-12 ? Math.max(0, Math.min(1, 1.0 - ssRes / ssTot)) : 0;
  return {
    beta: beta.map((v) => Number(v.toFixed(4))),
    r2: Number(r2.toFixed(4)),
    n,
  };
}

export function fitOnlineLogisticRegression(X, y, l2Lambda = 0.12, maxIter = 28) {
  const n = X.length;
  const d = X[0]?.length || 0;
  if (n < 6 || d === 0) {
    return { weights: new Array(d).fill(0), accuracy: 0, n, converged: false };
  }
  let w = new Array(d).fill(0);
  let converged = false;
  const posCount = y.reduce((a, v) => a + (v > 0 ? 1 : 0), 0);
  const posRate = Math.min(0.92, Math.max(0.08, posCount / n));
  const cwPos = 0.5 / posRate;
  const cwNeg = 0.5 / (1.0 - posRate);

  for (let iter = 0; iter < maxIter; iter++) {
    const grad = new Array(d).fill(0);
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    for (let i = 0; i < n; i++) {
      let z = 0;
      for (let j = 0; j < d; j++) z += X[i][j] * w[j];
      const p = sigmoid(z);
      const sw = y[i] > 0 ? cwPos : cwNeg;
      const diff = sw * (p - y[i]);
      const weight = sw * Math.max(1e-5, p * (1.0 - p));
      for (let j = 0; j < d; j++) {
        grad[j] += X[i][j] * diff;
        for (let k = j; k < d; k++) H[j][k] += weight * X[i][j] * X[i][k];
      }
    }
    for (let j = 0; j < d; j++) {
      for (let k = 0; k < j; k++) H[j][k] = H[k][j];
      if (j > 0) {
        grad[j] += 2.0 * l2Lambda * w[j];
        H[j][j] += 2.0 * l2Lambda;
      } else {
        H[j][j] += 1e-5;
      }
    }
    const step = solveLinearSystem(H, grad);
    let maxDelta = 0;
    for (let j = 0; j < d; j++) {
      w[j] -= step[j];
      if (Math.abs(step[j]) > maxDelta) maxDelta = Math.abs(step[j]);
    }
    if (maxDelta < 1e-5) {
      converged = true;
      break;
    }
  }

  let correct = 0;
  for (let i = 0; i < n; i++) {
    let z = 0;
    for (let j = 0; j < d; j++) z += X[i][j] * w[j];
    const pred = sigmoid(z) >= 0.5 ? 1 : 0;
    if (pred === y[i]) correct++;
  }
  return {
    weights: w.map((v) => Number(v.toFixed(4))),
    accuracy: Number(((correct / n) * 100).toFixed(1)),
    n,
    converged,
  };
}

export function olsLinearRegression(xs, ys, pointsForBand = 40) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) {
    return { n, slope: 0, intercept: 0, r: 0, r2: 0, pValue: 1, seSlope: 0, band: [] };
  }
  let sumX = 0, sumY = 0;
  for (let i = 0; i < n; i++) { sumX += xs[i]; sumY += ys[i]; }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx <= 1e-12 || syy <= 1e-12) {
    return { n, slope: 0, intercept: meanY, r: 0, r2: 0, pValue: 1, seSlope: 0, band: [] };
  }

  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const r = sxy / Math.sqrt(sxx * syy);
  const r2 = Math.max(0, Math.min(1, r * r));

  let sse = 0;
  for (let i = 0; i < n; i++) {
    const err = ys[i] - (intercept + slope * xs[i]);
    sse += err * err;
  }
  const dof = Math.max(1, n - 2);
  const sErr = Math.sqrt(sse / dof);
  const seSlope = sErr / Math.sqrt(sxx);
  const tStat = Math.abs(slope / Math.max(1e-12, seSlope));
  const pValue = Math.max(1e-99, 2.0 * (1.0 - normCdf(tStat)));

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const band = [];
  const z95 = 1.96;
  for (let k = 0; k < pointsForBand; k++) {
    const xv = minX + (maxX - minX) * (k / (pointsForBand - 1));
    const yHat = intercept + slope * xv;
    const ci = z95 * sErr * Math.sqrt(1.0 / n + ((xv - meanX) ** 2) / sxx);
    band.push({
      x: Number(xv.toFixed(4)),
      y: Number(yHat.toFixed(4)),
      lo: Number((yHat - ci).toFixed(4)),
      hi: Number((yHat + ci).toFixed(4)),
    });
  }

  return {
    n,
    slope: Number(slope.toFixed(5)),
    intercept: Number(intercept.toFixed(5)),
    r: Number(r.toFixed(4)),
    r2: Number(r2.toFixed(4)),
    tStat: Number(tStat.toFixed(2)),
    pValue: Number(pValue.toExponential(2)),
    seSlope: Number(seSlope.toFixed(5)),
    band,
  };
}

/**
 * 统一的「基线 B vs 实验组 A」因果差分与等质量性价比概率核
 * 严格遵循恒等式： (C_A / M_A) / (C_B / M_B) = (1 + r_burn) * (1 - s_T)
 */
export function evaluateCounterfactualPair({
  pairId,
  pairCategory,     // 'replacement' (等效任务提速/换方案对照) | 'cross_project' (同项目跨会话对照) | 'bloat_drift' (同会话上下文膨胀审计)
  comparisonScope,  // 人类可读的对照范围说明
  platform,
  domain,
  title,
  triggerNote = '',
  advisorInfo = null,
  base,   // { uid, label, turns, subCount, T_min, C_u, sub_C_u, Q_task, scaleM }
  target, // { uid, label, turns, subCount, T_min, C_u, sub_C_u, Q_task, scaleM }
}) {
  const mB = Math.max(0.1, Number(base.scaleM || 1.0));
  const mA = Math.max(0.1, Number(target.scaleM || 1.0));

  const burnB = base.C_u / Math.max(0.02, base.T_min / 60.0);     // U/h
  const burnA = target.C_u / Math.max(0.02, target.T_min / 60.0); // U/h
  const burnSurgePct = ((burnA - burnB) / Math.max(0.05, burnB)) * 100.0;

  // 若是同会话长上下文膨胀审计（前后阶段功能体量不同），按「单轮耗时 & 小时耗用率」对齐，绝不捏造虚假阶段总时长省时率！
  const unitTimeB = pairCategory === 'bloat_drift'
    ? base.T_min / Math.max(1, base.turns)
    : base.T_min / mB;
  const unitTimeA = pairCategory === 'bloat_drift'
    ? target.T_min / Math.max(1, target.turns)
    : target.T_min / mA;

  const unitCostB = pairCategory === 'bloat_drift'
    ? base.C_u / Math.max(1, base.turns)
    : base.C_u / mB;
  const unitCostA = pairCategory === 'bloat_drift'
    ? target.C_u / Math.max(1, target.turns)
    : target.C_u / mA;

  const timeSavedPct = ((unitTimeB - unitTimeA) / Math.max(1e-4, unitTimeB)) * 100.0;
  const costSurgePct = ((unitCostA - unitCostB) / Math.max(1e-5, unitCostB)) * 100.0;
  const deltaQ = target.Q_task - base.Q_task;

  // 等成本零溢价所能容忍的最大耗用率增幅： r_burn_neutral = s_T / (1 - s_T)
  const sFrac = Math.min(0.85, Math.max(-2.0, timeSavedPct / 100.0));
  const neutralBurnPct = sFrac > 0 ? (sFrac / (1.0 - sFrac)) * 100.0 : 0.0;

  // 等质量硬门控性价比概率 P_CE(A | B)
  // 1) 任务完成质量绝对达标门控: Q_A >= 76 (五维准则下通过独立验证的门槛)
  // 2) 任务完成质量不退步门控: ΔQ >= -3.5
  // 3) 耗用率-提速守恒核: 惩罚超出零溢价曲线的额外耗用率暴涨
  const gateAbsQ = sigmoid((target.Q_task - 72.0) / 4.5);
  const gateDeltaQ = sigmoid((deltaQ + 3.5) / 2.2);
  const excessCostLog = Math.log(Math.max(0.05, unitCostA / Math.max(1e-5, unitCostB)));
  const speedGainLog = Math.log(Math.max(0.05, unitTimeB / Math.max(1e-4, unitTimeA)));
  const tradeOffScore = 0.65 + 1.35 * speedGainLog - 2.15 * excessCostLog + 0.04 * deltaQ;
  const probCePct = Number((gateAbsQ * gateDeltaQ * sigmoid(tradeOffScore) * 100.0).toFixed(1));

  let aerRatio = 0;
  if (costSurgePct > 0 && timeSavedPct > 0) {
    aerRatio = Number((costSurgePct / Math.max(1.0, timeSavedPct)).toFixed(2));
  } else if (costSurgePct > 0 && timeSavedPct <= 0) {
    aerRatio = 99.9;
  }

  let verdictCode = 'pareto-win';
  let verdictLabel = '🟢 正向合算优化';
  const reasons = [];

  if (deltaQ <= -8.0 || target.Q_task < 55.0 || (base.Q_task >= 75.0 && target.Q_task < 65.0)) {
    verdictCode = 'quality-collapse';
    verdictLabel = '🔴 质量失守翻车 (任务完成质量下降)';
    reasons.push(`任务完成质量从 ${base.Q_task} 分跌至 ${target.Q_task} 分 (ΔQ = ${deltaQ.toFixed(1)})，违背质量保持前提`);
  } else if (pairCategory === 'bloat_drift') {
    // 长会话膨胀审计中，后台编译/生图长等待不应误判为“变慢恶化”，仅当小时额度耗用率实质飙升时才告警
    if (burnSurgePct > 30.0 && costSurgePct > 20.0) {
      verdictCode = 'burn-surge';
      verdictLabel = '🟠 长会话上下文耗用率膨胀';
    }
  } else if (costSurgePct > 25.0 && timeSavedPct <= 0 && burnSurgePct > 10.0) {
    verdictCode = 'lose-lose';
    verdictLabel = '🔴 双输恶化 (未省时且耗用率/成本更高)';
  } else if (costSurgePct > 25.0 && timeSavedPct > 0 && aerRatio > 1.5) {
    verdictCode = 'sesame-for-watermelon';
    verdictLabel = '🟠 捡芝麻丢西瓜 (微弱省时但耗用率剧增)';
  } else if (burnSurgePct > 45.0 && costSurgePct > 20.0) {
    verdictCode = 'burn-surge';
    verdictLabel = '🟠 额度耗用率异常膨胀';
  }

  if (burnSurgePct > 25.0) {
    reasons.push(`小时额度耗用率从 ${burnB.toFixed(2)} U/h 飙升至 ${burnA.toFixed(2)} U/h (${burnSurgePct >= 0 ? '+' : ''}${burnSurgePct.toFixed(1)}%，零溢价容忍上限仅 +${neutralBurnPct.toFixed(1)}%)`);
  }
  if (target.sub_C_u > 0.5 && target.sub_C_u > base.sub_C_u + 0.5) {
    reasons.push(`新方案额外拉起 ${target.subCount} 个子代理并发吞吐，净增子代理账单 +${(target.sub_C_u - base.sub_C_u).toFixed(2)}U`);
  }
  if (pairCategory === 'bloat_drift' && costSurgePct > 25.0) {
    reasons.push(`长会话未分阶段清零历史上下文，单轮均摊成本从 ${unitCostB.toFixed(3)}U 涨至 ${unitCostA.toFixed(3)}U (+${costSurgePct.toFixed(1)}%)`);
  }
  if (advisorInfo) {
    const advShort = (advisorInfo.uid.split(':')[1] || advisorInfo.uid).replace(/^session-/, '').slice(0, 8);
    const advLabel = advisorInfo.display_name
      ? `「${advisorInfo.display_name}」(#${advShort})`
      : advShort;
    reasons.push(`关联优化顾问对话 ${advLabel} 额外消耗规划成本 +${advisorInfo.cost_u.toFixed(2)}U`);
  }
  if (!reasons.length) {
    reasons.push(`质量保持/提升 (ΔQ=${deltaQ >= 0 ? '+' : ''}${deltaQ.toFixed(1)})，耗用率与速度处于合理均衡区间`);
  }

  // 超出等成本基准线的净多花冤枉额度估算
  const fairCostForOutput = base.C_u * (pairCategory === 'bloat_drift' ? (target.turns / Math.max(1, base.turns)) : (mA / mB));
  const excessCostU = Math.max(0, Number((target.C_u - fairCostForOutput + (advisorInfo ? advisorInfo.cost_u : 0)).toFixed(2)));

  return {
    pair_id: pairId,
    pair_category: pairCategory,
    comparison_scope: comparisonScope,
    platform,
    domain,
    display_name: target.display_name || title,
    base_display_name: base.display_name || title,
    title,
    trigger_note: triggerNote,
    advisor_info: advisorInfo,
    base: {
      uid: base.uid,
      display_name: base.display_name || title,
      label: base.label,
      turns: base.turns,
      sub_count: base.subCount,
      T_min: Number(base.T_min.toFixed(1)),
      C_u: Number(base.C_u.toFixed(2)),
      burn_uh: Number(burnB.toFixed(2)),
      Q_task: Number(base.Q_task.toFixed(1)),
      q_tier_code: base.q_tier_code || classifyQualityTier(base.Q_task).code,
      q_tier_label: base.q_tier_label || classifyQualityTier(base.Q_task).label,
    },
    target: {
      uid: target.uid,
      display_name: target.display_name || title,
      label: target.label,
      turns: target.turns,
      sub_count: target.subCount,
      T_min: Number(target.T_min.toFixed(1)),
      C_u: Number(target.C_u.toFixed(2)),
      burn_uh: Number(burnA.toFixed(2)),
      Q_task: Number(target.Q_task.toFixed(1)),
      q_tier_code: target.q_tier_code || classifyQualityTier(target.Q_task).code,
      q_tier_label: target.q_tier_label || classifyQualityTier(target.Q_task).label,
    },
    deltas: {
      delta_Q: Number(deltaQ.toFixed(1)),
      time_saved_pct: Number(timeSavedPct.toFixed(1)),
      burn_surge_pct: Number(burnSurgePct.toFixed(1)),
      neutral_burn_limit_pct: Number(neutralBurnPct.toFixed(1)),
      cost_surge_pct: Number(costSurgePct.toFixed(1)),
      aer_ratio: aerRatio,
      excess_cost_u: excessCostU,
      prob_ce_pct: probCePct,
    },
    verdict_code: verdictCode,
    verdict_label: verdictLabel,
    is_bad_tradeoff: verdictCode !== 'pareto-win',
    reasons,
  };
}

let latestLearnedModel = {
  throughput_slope: 0.276,
  throughput_intercept: 0.20,
  power_alpha: 1.25,
  q_intercept: 95.0,
  q_slope_lnN: -1.5,
  lat_base_sec: 5.0,
  lat_per_out_k: 6.2,
  lat_per_ctx_100k: 1.1,
  burn_base_uh: 6.5,
  burn_per_sub_ratio: 14.0,
  w_live: [2.5, -0.6, -0.8, -0.4],
  n_crit_50: 45.0,
};

export function getLatestLearnedModel() {
  return latestLearnedModel;
}

export function computeObservatoryAnalytics(db, filterPlatform = 'all') {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_evolution (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_count INTEGER NOT NULL,
      total_turns INTEGER DEFAULT 0,
      power_slope REAL NOT NULL,
      linear_slope REAL NOT NULL,
      q_decay_slope REAL NOT NULL,
      n_crit_50 REAL NOT NULL,
      elasticity_tc_ratio REAL NOT NULL,
      logit_acc REAL NOT NULL,
      recorded_at INTEGER NOT NULL
    );
  `);
  const evoCols = db.prepare('PRAGMA table_info(model_evolution)').all().map((c) => c.name);
  if (!evoCols.includes('total_turns')) {
    db.exec('ALTER TABLE model_evolution ADD COLUMN total_turns INTEGER DEFAULT 0');
  }

  const allRows = db.prepare(`
    SELECT s.*, h.q_human, h.note AS human_note
    FROM sessions s
    LEFT JOIN human_ratings h ON s.session_uid = h.session_uid
    ORDER BY s.ended_at DESC, s.started_at DESC
  `).all();

  const phaseRows = db.prepare('SELECT * FROM session_phases').all();
  const phaseByUid = new Map(phaseRows.map((p) => [p.session_uid, p]));

  const turnSamples = db.prepare(`
    SELECT platform, model_tier, ctx_k, out_k, llm_sec, n_tools, step_cost_u
    FROM turn_samples
    ORDER BY rowid DESC
    LIMIT 6500
  `).all();

  const nowSec = Date.now() / 1000;
  const liveActiveSessions = allRows
    .filter((r) => (!r.deleted_at || r.deleted_at <= 0) && r.ended_at > 0 && (nowSec - r.ended_at) <= 900)
    .slice(0, 8)
    .map((r) => ({
      session_uid: r.session_uid,
      platform: r.platform,
      display_name: r.display_name || r.title,
      title: r.title,
      cwd: r.cwd || r.project_key || '',
      is_subagent: r.is_subagent,
      primary_model: r.primary_model,
      turns: r.planner_turns,
      current_ctx_k: r.current_ctx_k || r.max_ctx_k,
      ctx_k: r.max_ctx_k,
      compactions: r.compactions || 0,
      cost_u: Number(r.weighted_cost_units.toFixed(3)),
      exec_min: r.exec_time_min,
      seconds_ago: Math.max(0, Math.round(nowSec - r.ended_at)),
    }));

  const byUid = new Map(allRows.map((r) => [r.session_uid, r]));
  const childrenMap = new Map();
  for (const r of allRows) {
    if (r.parent_uid && byUid.has(r.parent_uid)) {
      if (!childrenMap.has(r.parent_uid)) childrenMap.set(r.parent_uid, []);
      childrenMap.get(r.parent_uid).push(r);
    }
  }

  function getDescendants(uid, visited = new Set()) {
    const kids = childrenMap.get(uid) || [];
    for (const k of kids) {
      if (!visited.has(k.session_uid)) {
        visited.add(k.session_uid);
        getDescendants(k.session_uid, visited);
      }
    }
    return [...visited].map((id) => byUid.get(id));
  }

  // 识别指向特定目标会话的外部「优化方案咨询会话 (advisor)」，将其规划成本关联到目标会话上
  const advisorMap = new Map(); // target_uid -> { uid, cost_u, title }
  for (const r of allRows) {
    if (r.session_role === 'advisor') {
      let links = [];
      try { links = JSON.parse(r.linked_uids || '[]'); } catch {}
      for (const targetUid of links) {
        if (byUid.has(targetUid)) {
          advisorMap.set(targetUid, {
            uid: r.session_uid,
            display_name: r.display_name || r.title,
            cost_u: Number(r.weighted_cost_units.toFixed(3)),
            T_min: Number(r.exec_time_min.toFixed(1)),
            title: r.title,
          });
        }
      }
    }
  }

  const filteredSessions = filterPlatform === 'all'
    ? allRows
    : allRows.filter((r) => r.platform === filterPlatform);

  const rootProjects = [];
  for (const r of filteredSessions) {
    if (r.is_subagent && r.parent_uid && byUid.has(r.parent_uid)) continue;
    if (r.is_subagent && r.planner_turns < 3) continue;

    const subs = getDescendants(r.session_uid);
    const subTurns = subs.reduce((a, x) => a + x.planner_turns, 0);
    const subCost = subs.reduce((a, x) => a + x.weighted_cost_units, 0);
    const treeTurns = r.planner_turns + subTurns;
    const treeCost = r.weighted_cost_units + subCost;
    const treeRawCost = r.raw_cost_units + subs.reduce((a, x) => a + x.raw_cost_units, 0);
    const treeTokens = (r.input_tokens + r.cache_read_tokens + r.output_tokens)
      + subs.reduce((a, x) => a + x.input_tokens + x.cache_read_tokens + x.output_tokens, 0);
    const totCmd = r.cmd_total + subs.reduce((a, x) => a + x.cmd_total, 0);
    const totFail = r.cmd_failed + subs.reduce((a, x) => a + x.cmd_failed, 0);
    const errRate = totCmd > 0 ? totFail / totCmd : 0;

    const execMin = Math.max(0.15, r.exec_time_min);
    const burnRateUh = treeCost / Math.max(0.02, execMin / 60.0);
    const hasHuman = r.q_human !== null && r.q_human !== undefined;
    const qTask = hasHuman ? Number(r.q_human) : Number(r.q_objective);
    const qMeta = parseBreakdownSafe(r.q_breakdown, qTask, hasHuman);

    rootProjects.push({
      session_uid: r.session_uid,
      platform: r.platform,
      session_role: r.session_role || 'execution',
      project_key: r.project_key || '',
      domain: r.domain,
      display_name: r.display_name || r.title,
      title: r.title,
      primary_model: r.primary_model,
      model_tier: r.model_tier,
      model_mult: r.model_mult,
      token_accuracy: r.token_accuracy,
      started_at: r.started_at,
      ended_at: r.ended_at,
      deleted_at: r.deleted_at || 0,
      retention_days_left: r.deleted_at > 0 ? Math.max(0.1, Number(((3 * 86400 - (nowSec - r.deleted_at)) / 86400).toFixed(1))) : 0,
      root_turns: r.planner_turns,
      sub_count: subs.length,
      sub_turns: subTurns,
      tree_turns: treeTurns,
      compactions: r.compactions,
      single_tool_ratio: r.planner_turns > 0 ? Number((r.single_tool_turns / r.planner_turns).toFixed(3)) : 0,
      cmd_err_rate: Number(errRate.toFixed(4)),
      cwd: r.cwd || r.project_key || '',
      current_ctx_k: r.current_ctx_k || r.max_ctx_k,
      mean_ctx_k: r.mean_ctx_k,
      max_ctx_k: r.max_ctx_k,
      total_tokens: treeTokens,
      cache_tax_share: r.cache_tax_share,
      T_min: Number(execMin.toFixed(2)),
      root_C: Number(r.weighted_cost_units.toFixed(4)),
      sub_C: Number(subCost.toFixed(4)),
      C_units: Number(treeCost.toFixed(4)),
      raw_C_units: Number(treeRawCost.toFixed(4)),
      burn_uh: Number(burnRateUh.toFixed(2)),
      Q_obj: r.q_objective,
      Q_human: r.q_human,
      Q_final: Number(qTask.toFixed(1)),
      q_tier_code: qMeta.tier_code,
      q_tier_label: qMeta.tier_label,
      q_breakdown: qMeta,
    });
  }

  // ==========================================================================
  // 构建受控因果对照实验对 (Counterfactual Pairs) —— 100% 明确「谁和谁比」！
  // ==========================================================================
  const counterfactualPairs = [];

  // 1. 一级对照：会话内策略变更 / 加速方案介入 / 长上下文膨胀对照
  for (const p of rootProjects) {
    const ph = phaseByUid.get(p.session_uid);
    if (!ph) continue;
    let bSubs = [], aSubs = [];
    try { bSubs = JSON.parse(ph.b_sub_uids || '[]'); } catch {}
    try { aSubs = JSON.parse(ph.a_sub_uids || '[]'); } catch {}

    const bSubCost = bSubs.reduce((acc, id) => acc + (byUid.get(id)?.weighted_cost_units || 0), 0);
    const aSubCost = aSubs.reduce((acc, id) => acc + (byUid.get(id)?.weighted_cost_units || 0), 0);

    // 若用户对整场会话手工标定了真实质量分 q_human，则按同比例平移校准两阶段质量分
    const humanShift = (p.Q_human !== null && p.Q_human !== undefined) ? (p.Q_human - p.Q_obj) : 0;
    const bQ = Math.min(100, Math.max(20, ph.b_q_task + humanShift));
    const aQ = Math.min(100, Math.max(20, ph.a_q_task + humanShift));

    const isBloatAudit = ph.split_kind.includes('长上下文耗用率对照');
    const pairCat = isBloatAudit ? 'bloat_drift' : 'replacement';
    const adv = !isBloatAudit ? (advisorMap.get(p.session_uid) || null) : null;

    counterfactualPairs.push(evaluateCounterfactualPair({
      pairId: `intra:${p.session_uid}`,
      pairCategory: pairCat,
      comparisonScope: ph.split_kind,
      platform: p.platform,
      domain: p.domain,
      title: p.title,
      triggerNote: ph.trigger_summary,
      advisorInfo: adv,
      base: {
        uid: p.session_uid,
        display_name: p.display_name,
        label: `本任务 · ${ph.b_label}`,
        turns: ph.b_turns,
        subCount: bSubs.length,
        T_min: ph.b_exec_min,
        C_u: ph.b_main_cost_u + bSubCost,
        sub_C_u: bSubCost,
        Q_task: bQ,
        scaleM: 1.0,
      },
      target: {
        uid: p.session_uid,
        display_name: p.display_name,
        label: `本任务 · ${ph.a_label}`,
        turns: ph.a_turns,
        subCount: aSubs.length,
        T_min: ph.a_exec_min,
        C_u: ph.a_main_cost_u + aSubCost,
        sub_C_u: aSubCost,
        Q_task: aQ,
        scaleM: 1.0,
      },
    }));
  }

  // 2. 二级对照：同一具体工程目录 (project_key) 下前后相邻的实质执行会话对照 (排除探针与咨询会话)
  const byProjectKey = new Map();
  for (const p of rootProjects) {
    if (p.session_role !== 'execution' || !p.project_key || p.root_turns < 15 || p.C_units < 0.8) continue;
    if (!byProjectKey.has(p.project_key)) byProjectKey.set(p.project_key, []);
    byProjectKey.get(p.project_key).push(p);
  }
  for (const [projKey, list] of byProjectKey.entries()) {
    if (list.length < 2) continue;
    const chron = [...list].sort((a, b) => a.started_at - b.started_at);
    for (let i = 1; i < chron.length; i++) {
      const prev = chron[i - 1];
      const curr = chron[i];
      // 仅当两场会话属于同量级任务（轮数比在 0.35x ~ 2.8x 内）时才构成跨会话等效任务对照，杜绝拿小修补跟大开发硬比！
      const turnRatio = curr.tree_turns / Math.max(1, prev.tree_turns);
      if (turnRatio < 0.35 || turnRatio > 2.8) continue;

      const prevShort = (prev.session_uid.split(':')[1] || prev.session_uid).replace(/^session-/, '').slice(0, 8);
      const currShort = (curr.session_uid.split(':')[1] || curr.session_uid).replace(/^session-/, '').slice(0, 8);

      counterfactualPairs.push(evaluateCounterfactualPair({
        pairId: `cross:${prev.session_uid}->${curr.session_uid}`,
        pairCategory: 'cross_project',
        comparisonScope: `同一工程跨对话迭代 (${projKey})`,
        platform: curr.platform,
        domain: curr.domain,
        title: curr.display_name,
        triggerNote: `「${prev.display_name}」(#${prevShort}) → 「${curr.display_name}」(#${currShort})`,
        advisorInfo: advisorMap.get(curr.session_uid) || null,
        base: {
          uid: prev.session_uid,
          display_name: prev.display_name,
          label: `「${prev.display_name}」(#${prevShort})`,
          turns: prev.tree_turns,
          subCount: prev.sub_count,
          T_min: prev.T_min,
          C_u: prev.C_units,
          sub_C_u: prev.sub_C,
          Q_task: prev.Q_final,
          scaleM: 1.0,
        },
        target: {
          uid: curr.session_uid,
          display_name: curr.display_name,
          label: `「${curr.display_name}」(#${currShort})`,
          turns: curr.tree_turns,
          subCount: curr.sub_count,
          T_min: curr.T_min,
          C_u: curr.C_units,
          sub_C_u: curr.sub_C,
          Q_task: curr.Q_final,
          scaleM: 1.0,
        },
      }));
    }
  }

  // 排序：优先展示一级同任务提速/方案对照与严重不合算案例
  counterfactualPairs.sort((a, b) => {
    const catRank = (x) => (x.pair_category === 'replacement' ? 0 : x.pair_category === 'cross_project' ? 1 : 2);
    if (a.is_bad_tradeoff !== b.is_bad_tradeoff) return a.is_bad_tradeoff ? -1 : 1;
    if (catRank(a) !== catRank(b)) return catRank(a) - catRank(b);
    return b.deltas.excess_cost_u - a.deltas.excess_cost_u;
  });

  const badPairs = counterfactualPairs.filter((x) => x.is_bad_tradeoff);

  // ==========================================================================
  // 在线实时重训练 6 组数学模型（OLS + Multiple OLS + 类别均衡 IRLS Logistic）
  // ==========================================================================
  const validSess = filteredSessions.filter((s) => s.planner_turns >= 2 && s.raw_cost_units > 1e-5);
  const regPowerLaw = olsLinearRegression(
    validSess.map((s) => Math.log(s.planner_turns)),
    validSess.map((s) => Math.log(s.raw_cost_units))
  );

  const nonOutlierSess = validSess.filter((s) => s.weighted_cost_units < 180);
  const regLinearThroughput = olsLinearRegression(
    nonOutlierSess.map((s) => (s.model_mult * s.planner_turns * s.mean_ctx_k) / 1000.0),
    nonOutlierSess.map((s) => s.weighted_cost_units)
  );

  const execRoots = rootProjects.filter((p) => p.session_role === 'execution' && p.tree_turns >= 6);
  const regQualityVsTurns = olsLinearRegression(
    execRoots.map((p) => Math.log(p.tree_turns)),
    execRoots.map((p) => p.Q_final)
  );

  const filtTurns = (filterPlatform === 'all' ? turnSamples : turnSamples.filter((t) => t.platform === filterPlatform))
    .filter((t) => t.out_k > 0.02 && t.out_k <= 14 && t.llm_sec >= 0.4 && t.llm_sec <= 160);
  const regTurnLatency = olsLinearRegression(
    filtTurns.map((t) => t.out_k),
    filtTurns.map((t) => t.llm_sec)
  );
  const multTurnFit = multipleOlsFit(
    filtTurns.map((t) => [1.0, t.out_k, t.ctx_k / 100.0]),
    filtTurns.map((t) => t.llm_sec)
  );

  // 为每个执行项目计算「等质量基准下的耗用率效率达标标签」：任务完成质量达标 (Q >= 88) 且未发生高耗用率失控
  const medBurnByDomain = new Map();
  for (const p of execRoots) {
    if (!medBurnByDomain.has(p.domain)) medBurnByDomain.set(p.domain, []);
    medBurnByDomain.get(p.domain).push(p.burn_uh);
  }
  for (const p of rootProjects) {
    const domBurns = medBurnByDomain.get(p.domain) || [8.0];
    const medBurn = Math.max(1.0, quantile(domBurns, 0.50));
    const burnRatio = p.burn_uh / medBurn;
    p.rel_burn_ratio = Number(burnRatio.toFixed(2));
    // 任务完成质量门控性价比指数：高完成质量 (通过验证 >=76 分) 且不盲目拉爆小时额度功率
    const qGate = p.Q_final >= 76.0 ? (p.Q_final / 100.0) ** 2 : (p.Q_final / 100.0) ** 4;
    p.ce_index = Number((qGate / Math.sqrt(Math.max(0.15, burnRatio))).toFixed(2));
    p.is_high_ce = (p.Q_final >= 76.0 && burnRatio <= 1.25) ? 1 : 0;
  }

  const XLive = execRoots.map((p) => [
    1.0,
    Math.log(Math.max(1, p.tree_turns)),
    p.max_ctx_k / 100.0,
    p.compactions,
  ]);
  const yLive = execRoots.map((p) => p.is_high_ce);
  const logitLiveModel = fitOnlineLogisticRegression(XLive, yLive, 0.15);
  const wL = logitLiveModel.weights;

  let dynamicNCrit50 = 48.0;
  if (wL.length === 4 && wL[1] < -0.05) {
    const lnNc = -(wL[0] + wL[2] * 0.65) / wL[1];
    dynamicNCrit50 = Number(Math.min(200, Math.max(18, Math.exp(lnNc))).toFixed(1));
  }

  for (let i = 0; i < execRoots.length; i++) {
    const p = execRoots[i];
    const xs = XLive[i];
    const z = wL[0] + wL[1] * xs[1] + wL[2] * xs[2] + wL[3] * xs[3];
    p.prob_ce_pct = Number((sigmoid(z) * 100).toFixed(1));
  }

  // 多元回归拟合「小时额度耗用率功率方程」: BurnRate(U/h) = β0 + β1 * ModelMult + β2 * MeanCtx_100k + β3 * SubDensity
  const burnFit = multipleOlsFit(
    execRoots.map((p) => [1.0, p.model_mult, p.mean_ctx_k / 100.0, p.sub_count / Math.max(1, p.T_min / 60.0)]),
    execRoots.map((p) => p.burn_uh)
  );

  latestLearnedModel = {
    throughput_slope: regLinearThroughput.slope > 0.01 ? regLinearThroughput.slope : 0.276,
    throughput_intercept: regLinearThroughput.intercept,
    power_alpha: regPowerLaw.slope > 0.5 ? regPowerLaw.slope : 1.25,
    q_intercept: regQualityVsTurns.intercept || 95.0,
    q_slope_lnN: regQualityVsTurns.slope || -1.2,
    lat_base_sec: multTurnFit.beta[0] > 0.5 ? multTurnFit.beta[0] : 5.0,
    lat_per_out_k: multTurnFit.beta[1] > 0.2 ? multTurnFit.beta[1] : 6.2,
    lat_per_ctx_100k: multTurnFit.beta[2] > 0 ? multTurnFit.beta[2] : 1.1,
    burn_beta: burnFit.beta,
    burn_r2: burnFit.r2,
    w_live: wL,
    n_crit_50: dynamicNCrit50,
  };

  // 记录数学模型随样本/轮数增长的自我修正轨迹
  const allTurnsSum = allRows.reduce((a, s) => a + s.planner_turns, 0);
  if (filterPlatform === 'all' && allRows.length > 0) {
    const lastEvo = db.prepare('SELECT sample_count, total_turns, power_slope, q_decay_slope FROM model_evolution ORDER BY id DESC LIMIT 1').get();
    if (
      !lastEvo ||
      lastEvo.sample_count !== allRows.length ||
      lastEvo.total_turns !== allTurnsSum ||
      Math.abs(lastEvo.power_slope - regPowerLaw.slope) >= 0.0001 ||
      Math.abs(lastEvo.q_decay_slope - regQualityVsTurns.slope) >= 0.0005
    ) {
      db.prepare(`
        INSERT INTO model_evolution (sample_count, total_turns, power_slope, linear_slope, q_decay_slope, n_crit_50, elasticity_tc_ratio, logit_acc, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        allRows.length,
        allTurnsSum,
        regPowerLaw.slope,
        regLinearThroughput.slope,
        regQualityVsTurns.slope,
        dynamicNCrit50,
        1.0,
        logitLiveModel.accuracy,
        Date.now()
      );
    }
  }
  const evolutionHistory = db.prepare('SELECT * FROM model_evolution ORDER BY id DESC LIMIT 12').all();

  const sigmoidCurve = [];
  for (let k = 0; k <= 50; k++) {
    const nVal = Math.exp(Math.log(4) + (Math.log(1500) - Math.log(4)) * (k / 50));
    const zClean = wL[0] + wL[1] * Math.log(nVal) + wL[2] * 0.60 + wL[3] * 0;
    const zHeavy = wL[0] + wL[1] * Math.log(nVal) + wL[2] * 1.80 + wL[3] * 2;
    sigmoidCurve.push({
      n: Number(nVal.toFixed(1)),
      lnN: Number(Math.log(nVal).toFixed(3)),
      p_clean: Number((sigmoid(zClean) * 100).toFixed(1)),
      p_comp: Number((sigmoid(zHeavy) * 100).toFixed(1)),
    });
  }

  // 第 6 张核心图：受控因果相图 —— 省时率 s_T(%) vs 额度耗用率增幅 ΔBurnRate(%) + 精确理论零溢价曲线 & AER=1.5 警戒红线！
  const theoryCurves = [];
  for (let sPct = -45; sPct <= 72; sPct += 3) {
    const s = sPct / 100.0;
    // 等总成本无溢价线: (1 + r_burn)*(1 - s) = 1  =>  r_burn = s / (1 - s)
    const neutralBurn = (s / (1.0 - s)) * 100.0;
    // AER = 1.5 捡芝麻丢西瓜警戒边界: (1 + r_burn)*(1 - s) - 1 = 1.5 * max(0, s)
    const aer15Burn = s > 0
      ? (((1.0 + 1.5 * s) / (1.0 - s)) - 1.0) * 100.0
      : 20.0;
    theoryCurves.push({
      s_pct: sPct,
      neutral_burn_pct: Number(neutralBurn.toFixed(1)),
      aer15_burn_pct: Number(aer15Burn.toFixed(1)),
    });
  }

  const platformStatsMap = new Map();
  for (const s of allRows) {
    if (!platformStatsMap.has(s.platform)) {
      platformStatsMap.set(s.platform, {
        platform: s.platform, total_sessions: 0, root_sessions: 0, sub_sessions: 0,
        total_turns: 0, in_M: 0, cache_M: 0, out_M: 0, weighted_cost_u: 0, exec_hours: 0, q_sum: 0, q_cnt: 0,
      });
    }
    const g = platformStatsMap.get(s.platform);
    g.total_sessions++;
    if (s.is_subagent) g.sub_sessions++;
    else {
      g.root_sessions++;
      g.q_sum += (s.q_human ?? s.q_objective);
      g.q_cnt++;
    }
    g.total_turns += s.planner_turns;
    g.in_M += s.input_tokens / 1e6;
    g.cache_M += s.cache_read_tokens / 1e6;
    g.out_M += s.output_tokens / 1e6;
    g.weighted_cost_u += s.weighted_cost_units;
    g.exec_hours += s.exec_time_min / 60.0;
  }
  const platformSummary = [...platformStatsMap.values()].map((g) => ({
    ...g,
    in_M: Number(g.in_M.toFixed(2)),
    cache_M: Number(g.cache_M.toFixed(2)),
    out_M: Number(g.out_M.toFixed(2)),
    weighted_cost_u: Number(g.weighted_cost_u.toFixed(2)),
    exec_hours: Number(g.exec_hours.toFixed(2)),
    avg_q: Number((g.q_sum / Math.max(1, g.q_cnt)).toFixed(1)),
    avg_burn_uh: Number((g.weighted_cost_u / Math.max(0.05, g.exec_hours)).toFixed(2)),
  })).sort((a, b) => b.total_sessions - a.total_sessions);

  const powerAlpha = latestLearnedModel.power_alpha;
  const prescriptions = {
    sample_basis_count: filteredSessions.length,
    root_project_count: rootProjects.length,
    empirical_constants: {
      turn_cost_exponent: powerAlpha,
      double_turns_cost_mult: Number((2 ** powerAlpha).toFixed(2)),
      sec_per_1k_output_tok: latestLearnedModel.lat_per_out_k,
      base_turn_overhead_sec: latestLearnedModel.lat_base_sec,
      dynamic_n_crit_50: dynamicNCrit50,
      burn_formula_beta: burnFit.beta,
      burn_formula_r2: burnFit.r2,
      logit_live_weights: wL,
      logit_live_accuracy: logitLiveModel.accuracy,
    },
    mode_extreme_cost_effectiveness: {
      title: '模式 A：要求「质量保持 + 极致性价比」时 AI Agent 最优工作范式',
      core_math_rule: '功率-速度守恒铁律：ΔC_total/C_B = (1 + ΔC_dot/C_dot_B)·(1 - s_T) - 1 ≤ 0  ⇒  任何加速方案的小时额度耗用率增幅绝不可超过 s_T/(1 - s_T)！',
      recommended_max_turns_per_session: Math.round(dynamicNCrit50),
      recommended_context_ceiling_k: 105,
      min_parallel_tools_per_turn: 3,
      model_routing_strategy: [
        '零额度硬件/算法加速永远优先于“堆 Agent 加速”：优先启用 SageAttention / 分桶批跑 / 本地 Python 队列脚本（此类方案 ΔC_dot = 0%，纯赚省时率 s_T，总成本反而下降！）',
        '严禁在单 GPU 物理瓶颈任务中狂开顶配 (2.0x Neon-XHigh) 子代理并发审图/轮询（实测阿姆达尔定律锁死省时仅 ~24%，但小时耗用率从 10.5 U/h 暴涨 +148.6% 至 26.1 U/h！）',
        '若确需子代理做分片初筛，必须强制指定轻量模型 (0.28x Hydrogen/Flash) 且并发度 ≤ 3，将子代理附加功率压在 +1.5 U/h 以内',
      ],
      execution_tactics: [
        '禁止高频轮询后台任务：等待 GPU/编译时使用精确超时回调或单次长阻塞脚本，杜绝主会话每 2 分钟唤醒重读一次百万级上下文',
        `跨阶段主动清零上下文：单窗口超过 ${Math.round(dynamicNCrit50)} 轮时将进度锁入本地 JSON/MD 后开启新窗口，防止单轮耗用率随上下文水位翻倍`,
      ],
    },
    mode_extreme_output_quality: {
      title: '模式 B：要求「极致任务完成质量 (Q_task → 98+)」时 AI Agent 最优工作范式',
      core_math_rule: '任务完成质量 Q_task 取决于「首轮母本精度 × 确定性核验标尺 × 终局闭环修复」，与盲目拉长单会话轮数或堆砌高价子代理无关！',
      recommended_stage_turns: 42,
      zero_compaction_mandate: '分话/分模块独立窗口交付（杜绝单会话破千步后规则遗忘与前后设定漂移）',
      model_routing_strategy: [
        '核心架构设计、复杂审美/解剖学终审、疑难根因定位：由零失忆主会话挂载顶配模型单点拍板，确保终局交付标准不妥协',
        '将重复性校验规则代码化（如 2.4x 像素坐标标尺切图、AST/单元测试断言、潜空间局部掩膜函数），用确定性代码守住 100% 下限',
      ],
      execution_tactics: [
        '遇到局部细节瑕疵（如多趾/色差/UI偏移）严禁整批推倒盲抽，直接走局部微创修补或确定性像素/代码修正，兼顾 97+ 完成质量与可控耗用率',
        '每完成一个独立子里程碑立即落盘验收，避免带病进入下一阶段引发连锁返工',
      ],
    },
  };

  const totalInM = filteredSessions.reduce((a, s) => a + s.input_tokens, 0) / 1e6;
  const totalCaM = filteredSessions.reduce((a, s) => a + s.cache_read_tokens, 0) / 1e6;
  const totalOuM = filteredSessions.reduce((a, s) => a + s.output_tokens, 0) / 1e6;
  const rawCostDenom = Math.max(1e-9, totalInM + 0.2 * totalCaM + 5.0 * totalOuM);

  const totalLlmMin = filteredSessions.reduce((a, s) => a + s.llm_infer_sec, 0) / 60;
  const totalSyncMin = filteredSessions.reduce((a, s) => a + s.sync_tool_sec, 0) / 60;
  const totalBgMin = filteredSessions.reduce((a, s) => a + s.bg_wait_sec, 0) / 60;
  const totTimeDenom = Math.max(1e-9, totalLlmMin + totalSyncMin + totalBgMin);

  // ==========================================================================
  // 计算「今日 / 本周 / 本月 / 本年 / 历史永久账本」及「逐日 / 逐月 / 逐年」精确 Token 监测数据
  // 注意：daily_token_usage 为永久保留账本，即使过期已删对话从 sessions 清理出监测列表，其历史 Token 依然永久保留！
  // ==========================================================================
  function fmtDayKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const nowDate = new Date();
  const todayKey = fmtDayKey(nowDate);
  const yearKey = String(nowDate.getFullYear());
  const monthKey = `${yearKey}-${String(nowDate.getMonth() + 1).padStart(2, '0')}`;
  const monthStartKey = `${monthKey}-01`;
  const yearStartKey = `${yearKey}-01-01`;

  const dowFromMon = (nowDate.getDay() + 6) % 7; // 周一=0 .. 周日=6
  const monDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - dowFromMon);
  const weekStartKey = fmtDayKey(monDate);
  const fourteenAgoDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 13);
  const fourteenStartKey = fmtDayKey(fourteenAgoDate);
  const queryFloorKey = [yearStartKey, weekStartKey, fourteenStartKey].sort()[0];

  let recentDailyRows = [];
  let allModelAggRows = [];
  let monthlyAggRows = [];
  let yearlyAggRows = [];
  let ledgerTotalsRow = { sessions: 0, turns: 0, in_tok: 0, ca_tok: 0, ou_tok: 0, cost_u: 0 };
  try {
    recentDailyRows = filterPlatform === 'all'
      ? db.prepare('SELECT * FROM daily_token_usage WHERE day_key >= ?').all(queryFloorKey)
      : db.prepare('SELECT * FROM daily_token_usage WHERE day_key >= ? AND platform = ?').all(queryFloorKey, filterPlatform);

    allModelAggRows = filterPlatform === 'all'
      ? db.prepare(`
          SELECT model_name, platform, SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u, COUNT(DISTINCT session_uid) AS sessions
          FROM daily_token_usage
          GROUP BY model_name, platform
        `).all()
      : db.prepare(`
          SELECT model_name, platform, SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u, COUNT(DISTINCT session_uid) AS sessions
          FROM daily_token_usage
          WHERE platform = ?
          GROUP BY model_name, platform
        `).all(filterPlatform);

    monthlyAggRows = filterPlatform === 'all'
      ? db.prepare(`
          SELECT SUBSTR(day_key, 1, 7) AS period_key, COUNT(DISTINCT session_uid) AS active_sessions,
                 SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u
          FROM daily_token_usage
          GROUP BY SUBSTR(day_key, 1, 7)
          ORDER BY period_key DESC
          LIMIT 12
        `).all()
      : db.prepare(`
          SELECT SUBSTR(day_key, 1, 7) AS period_key, COUNT(DISTINCT session_uid) AS active_sessions,
                 SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u
          FROM daily_token_usage
          WHERE platform = ?
          GROUP BY SUBSTR(day_key, 1, 7)
          ORDER BY period_key DESC
          LIMIT 12
        `).all(filterPlatform);

    yearlyAggRows = filterPlatform === 'all'
      ? db.prepare(`
          SELECT SUBSTR(day_key, 1, 4) AS period_key, COUNT(DISTINCT session_uid) AS active_sessions,
                 SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u
          FROM daily_token_usage
          GROUP BY SUBSTR(day_key, 1, 4)
          ORDER BY period_key DESC
          LIMIT 8
        `).all()
      : db.prepare(`
          SELECT SUBSTR(day_key, 1, 4) AS period_key, COUNT(DISTINCT session_uid) AS active_sessions,
                 SUM(turns) AS turns, SUM(input_tokens) AS input_tokens,
                 SUM(cache_read_tokens) AS cache_read_tokens, SUM(output_tokens) AS output_tokens,
                 SUM(weighted_cost_u) AS cost_u
          FROM daily_token_usage
          WHERE platform = ?
          GROUP BY SUBSTR(day_key, 1, 4)
          ORDER BY period_key DESC
          LIMIT 8
        `).all(filterPlatform);

    ledgerTotalsRow = (filterPlatform === 'all'
      ? db.prepare(`
          SELECT COUNT(DISTINCT session_uid) AS sessions,
                 COALESCE(SUM(turns), 0) AS turns,
                 COALESCE(SUM(input_tokens), 0) AS in_tok,
                 COALESCE(SUM(cache_read_tokens), 0) AS ca_tok,
                 COALESCE(SUM(output_tokens), 0) AS ou_tok,
                 COALESCE(SUM(weighted_cost_u), 0) AS cost_u
          FROM daily_token_usage
        `).get()
      : db.prepare(`
          SELECT COUNT(DISTINCT session_uid) AS sessions,
                 COALESCE(SUM(turns), 0) AS turns,
                 COALESCE(SUM(input_tokens), 0) AS in_tok,
                 COALESCE(SUM(cache_read_tokens), 0) AS ca_tok,
                 COALESCE(SUM(output_tokens), 0) AS ou_tok,
                 COALESCE(SUM(weighted_cost_u), 0) AS cost_u
          FROM daily_token_usage
          WHERE platform = ?
        `).get(filterPlatform)) || ledgerTotalsRow;
  } catch {}

  function aggregateByModel(rowsSlice) {
    const map = new Map();
    for (const r of rowsSlice) {
      const mName = r.model_name || 'default';
      const key = `${r.platform}||${mName}`;
      const prev = map.get(key) || {
        model_name: mName,
        platform: r.platform,
        sessSet: new Set(),
        sessions: 0,
        turns: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost_u: 0,
      };
      if (r.session_uid) prev.sessSet.add(r.session_uid);
      else prev.sessions += Number(r.sessions || 0);
      const iT = Number(r.input_tokens || 0);
      const cT = Number(r.cache_read_tokens || 0);
      const oT = Number(r.output_tokens || 0);
      prev.turns += Number(r.turns || 0);
      prev.input_tokens += iT;
      prev.cache_read_tokens += cT;
      prev.output_tokens += oT;
      prev.total_tokens += iT + cT + oT;
      prev.cost_u += Number(r.weighted_cost_u ?? r.cost_u ?? 0);
      map.set(key, prev);
    }
    const list = [...map.values()].map((x) => ({
      model_name: x.model_name,
      platform: x.platform,
      sessions: x.sessSet.size || x.sessions,
      turns: x.turns,
      input_tokens: x.input_tokens,
      cache_read_tokens: x.cache_read_tokens,
      output_tokens: x.output_tokens,
      total_tokens: x.total_tokens,
      cost_u: Number(x.cost_u.toFixed(2)),
    })).sort((a, b) => b.total_tokens - a.total_tokens);
    const grandTok = Math.max(1, list.reduce((a, v) => a + v.total_tokens, 0));
    return list.map((x) => ({
      ...x,
      share_pct: Number(((x.total_tokens / grandTok) * 100).toFixed(1)),
    }));
  }

  function aggregateBySession(rowsSlice) {
    const map = new Map();
    for (const r of rowsSlice) {
      const uid = r.session_uid;
      if (!uid) continue;
      const sRow = byUid.get(uid);
      // 若为子代理且主对话存在，归集到主对话名下并标注含子代理，或独立展示清晰归属
      const rootUid = (sRow?.is_subagent && sRow?.parent_uid && byUid.has(sRow.parent_uid))
        ? sRow.parent_uid
        : uid;
      const rootRow = byUid.get(rootUid) || sRow;
      const prev = map.get(rootUid) || {
        session_uid: rootUid,
        display_name: rootRow
          ? (rootRow.display_name || rootRow.title)
          : `已清理历史删档会话 (#${String(rootUid.split(':')[1] || rootUid).slice(0, 8)})`,
        platform: rootRow?.platform || r.platform,
        in_monitor: Boolean(rootRow),
        models: new Set(),
        turns: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cost_u: 0,
      };
      if (r.model_name) prev.models.add(r.model_name);
      const iT = Number(r.input_tokens || 0);
      const cT = Number(r.cache_read_tokens || 0);
      const oT = Number(r.output_tokens || 0);
      prev.turns += Number(r.turns || 0);
      prev.input_tokens += iT;
      prev.cache_read_tokens += cT;
      prev.output_tokens += oT;
      prev.total_tokens += iT + cT + oT;
      prev.cost_u += Number(r.weighted_cost_u || 0);
      map.set(rootUid, prev);
    }
    const list = [...map.values()].map((x) => ({
      session_uid: x.session_uid,
      display_name: x.display_name,
      platform: x.platform,
      in_monitor: x.in_monitor,
      models_str: [...x.models].slice(0, 3).join(', '),
      turns: x.turns,
      input_tokens: x.input_tokens,
      cache_read_tokens: x.cache_read_tokens,
      output_tokens: x.output_tokens,
      total_tokens: x.total_tokens,
      cost_u: Number(x.cost_u.toFixed(2)),
    })).sort((a, b) => b.cost_u - a.cost_u || b.total_tokens - a.total_tokens);
    const grandTok = Math.max(1, list.reduce((a, v) => a + v.total_tokens, 0));
    return list.slice(0, 30).map((x) => ({
      ...x,
      share_pct: Number(((x.total_tokens / grandTok) * 100).toFixed(1)),
    }));
  }

  function summarizeDailySlice(rowsSlice, includeSessions = true) {
    const sessSet = new Set();
    let turns = 0, inTok = 0, caTok = 0, ouTok = 0, costU = 0;
    const byPlat = {};
    for (const r of rowsSlice) {
      sessSet.add(r.session_uid);
      turns += Number(r.turns || 0);
      const iT = Number(r.input_tokens || 0);
      const cT = Number(r.cache_read_tokens || 0);
      const oT = Number(r.output_tokens || 0);
      const cU = Number(r.weighted_cost_u || 0);
      inTok += iT; caTok += cT; ouTok += oT; costU += cU;
      byPlat[r.platform] = (byPlat[r.platform] || 0) + iT + cT + oT;
    }
    return {
      active_sessions: sessSet.size,
      turns,
      input_tokens: inTok,
      cache_read_tokens: caTok,
      output_tokens: ouTok,
      total_tokens: inTok + caTok + ouTok,
      cost_u: Number(costU.toFixed(2)),
      by_platform: byPlat,
      by_model: aggregateByModel(rowsSlice),
      by_session: includeSessions ? aggregateBySession(rowsSlice) : [],
    };
  }

  const todayStats = summarizeDailySlice(recentDailyRows.filter((r) => r.day_key === todayKey), true);
  const weekStats = summarizeDailySlice(recentDailyRows.filter((r) => r.day_key >= weekStartKey && r.day_key <= todayKey), true);
  const monthStats = summarizeDailySlice(recentDailyRows.filter((r) => r.day_key >= monthStartKey && r.day_key <= todayKey), true);
  const yearStats = summarizeDailySlice(recentDailyRows.filter((r) => r.day_key >= yearStartKey && r.day_key <= todayKey), true);
  const allTimeModels = aggregateByModel(allModelAggRows);

  const ledgerTotalTokens = Number(ledgerTotalsRow.in_tok || 0) + Number(ledgerTotalsRow.ca_tok || 0) + Number(ledgerTotalsRow.ou_tok || 0);
  const activeTotalTokens = Math.round((totalInM + totalCaM + totalOuM) * 1e6);
  const grandAllTimeTokens = Math.max(ledgerTotalTokens, activeTotalTokens);
  const grandAllTimeCostU = Number(Math.max(
    Number(ledgerTotalsRow.cost_u || 0),
    filteredSessions.reduce((a, s) => a + s.weighted_cost_units, 0)
  ).toFixed(2));
  const ledgerSessionsCount = Math.max(Number(ledgerTotalsRow.sessions || 0), filteredSessions.length);
  const archivedDeletedSessions = Math.max(0, ledgerSessionsCount - filteredSessions.length);

  const allTimeStats = {
    total_sessions_ever: ledgerSessionsCount,
    archived_deleted_sessions: archivedDeletedSessions,
    turns: Math.max(Number(ledgerTotalsRow.turns || 0), filteredSessions.reduce((a, s) => a + s.planner_turns, 0)),
    input_tokens: Number(ledgerTotalsRow.in_tok || 0),
    cache_read_tokens: Number(ledgerTotalsRow.ca_tok || 0),
    output_tokens: Number(ledgerTotalsRow.ou_tok || 0),
    total_tokens: grandAllTimeTokens,
    cost_u: grandAllTimeCostU,
    by_model: allTimeModels,
  };

  const formatPeriodAgg = (arr) => arr.map((x) => {
    const inT = Number(x.input_tokens || 0);
    const caT = Number(x.cache_read_tokens || 0);
    const ouT = Number(x.output_tokens || 0);
    return {
      period_key: x.period_key,
      active_sessions: Number(x.active_sessions || 0),
      turns: Number(x.turns || 0),
      input_tokens: inT,
      cache_read_tokens: caT,
      output_tokens: ouT,
      total_tokens: inT + caT + ouT,
      cost_u: Number(Number(x.cost_u || 0).toFixed(2)),
    };
  });

  const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const last14Days = [];
  for (let offset = 13; offset >= 0; offset--) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - offset);
    const dk = fmtDayKey(d);
    const sl = summarizeDailySlice(recentDailyRows.filter((r) => r.day_key === dk), true);
    last14Days.push({
      day_key: dk,
      short_date: offset === 0 ? '今日' : `${d.getMonth() + 1}/${d.getDate()}`,
      weekday: WEEKDAY_CN[d.getDay()],
      ...sl,
    });
  }
  const last7Days = last14Days.slice(-7);

  const researchCalibration = computeResearchCalibration(db, rootProjects, dynamicNCrit50);

  return {
    generated_at: new Date().toISOString(),
    filter_platform: filterPlatform,
    live_active_sessions: liveActiveSessions,
    research_calibration: researchCalibration,
    token_periods: {
      today_key: todayKey,
      week_start_key: weekStartKey,
      month_key: monthKey,
      year_key: yearKey,
      deleted_retention_days: 3,
      today: todayStats,
      this_week: weekStats,
      this_month: monthStats,
      this_year: yearStats,
      all_time: allTimeStats,
      all_time_models: allTimeModels,
      last_7_days: last7Days,
      last_14_days: last14Days,
      monthly_history: formatPeriodAgg(monthlyAggRows),
      yearly_history: formatPeriodAgg(yearlyAggRows),
    },
    model_evolution: evolutionHistory,
    kpis: {
      total_sessions: filteredSessions.length,
      root_projects: rootProjects.length,
      subagent_sessions: filteredSessions.length - rootProjects.length,
      archived_deleted_sessions: archivedDeletedSessions,
      total_turns: allTimeStats.turns,
      total_tokens_M: Number((grandAllTimeTokens / 1e6).toFixed(2)),
      total_weighted_cost_u: grandAllTimeCostU,
      total_exec_hours: Number((totTimeDenom / 60).toFixed(2)),
      paired_experiment_count: counterfactualPairs.length,
      sesame_alert_count: badPairs.length,
      total_estimated_waste_u: Number(badPairs.reduce((a, x) => a + x.deltas.excess_cost_u, 0).toFixed(2)),
      dynamic_n_crit_50: dynamicNCrit50,
      cost_shares_pct: {
        cache_read: Number(((0.2 * totalCaM) / rawCostDenom * 100).toFixed(1)),
        fresh_input: Number((totalInM / rawCostDenom * 100).toFixed(1)),
        output: Number(((5.0 * totalOuM) / rawCostDenom * 100).toFixed(1)),
      },
      time_shares_pct: {
        async_wait: Number((totalBgMin / totTimeDenom * 100).toFixed(1)),
        llm_think: Number((totalLlmMin / totTimeDenom * 100).toFixed(1)),
        sync_tool: Number((totalSyncMin / totTimeDenom * 100).toFixed(1)),
      },
    },
    platform_summary: platformSummary,
    regressions: {
      power_law_cost_vs_turns: {
        ...regPowerLaw,
        points: validSess.slice(0, 360).map((s) => ({
          uid: s.session_uid, platform: s.platform, name: s.display_name || s.title.slice(0, 36), title: s.title.slice(0, 60), is_sub: s.is_subagent,
          x: Number(Math.log(s.planner_turns).toFixed(3)),
          y: Number(Math.log(s.raw_cost_units).toFixed(3)),
        })),
      },
      linear_throughput: {
        ...regLinearThroughput,
        points: nonOutlierSess.slice(0, 360).map((s) => ({
          uid: s.session_uid, platform: s.platform, name: s.display_name || s.title.slice(0, 36), title: s.title.slice(0, 60), is_sub: s.is_subagent,
          x: Number(((s.model_mult * s.planner_turns * s.mean_ctx_k) / 1000.0).toFixed(3)),
          y: Number(s.weighted_cost_units.toFixed(3)),
        })),
      },
      quality_vs_turns: {
        ...regQualityVsTurns,
        points: execRoots.slice(0, 320).map((p) => ({
          uid: p.session_uid, platform: p.platform, name: p.display_name, title: p.title.slice(0, 60), comp: p.compactions,
          x: Number(Math.log(p.tree_turns).toFixed(3)),
          y: p.Q_final,
        })),
      },
      turn_latency_vs_out: {
        ...regTurnLatency,
        mult_beta: multTurnFit.beta,
        mult_r2: multTurnFit.r2,
        points: filtTurns.slice(0, 420).map((t, idx) => ({
          uid: `${t.platform}#${idx}`, platform: t.platform, name: `${t.model_tier} 单步推理`, title: `上下文水位 ${t.ctx_k}k Tokens`,
          x: Number(t.out_k.toFixed(3)),
          y: Number(t.llm_sec.toFixed(2)),
        })),
      },
      sigmoid_probability: {
        weights: wL,
        accuracy: logitLiveModel.accuracy,
        n_crit_50: dynamicNCrit50,
        curve: sigmoidCurve,
        points: execRoots.slice(0, 260).map((p) => ({
          uid: p.session_uid, platform: p.platform, name: p.display_name, title: p.title.slice(0, 60),
          x: Number(Math.log(Math.max(1, p.tree_turns)).toFixed(3)),
          y: p.is_high_ce ? 98 : 2,
          comp: p.compactions,
        })),
      },
      burn_vs_speed_phase: {
        theory_curves: theoryCurves,
        points: counterfactualPairs.map((cp) => ({
          uid: cp.target.uid,
          pair_id: cp.pair_id,
          platform: cp.platform,
          name: cp.display_name,
          scope: cp.comparison_scope,
          title: `${cp.base.label} → ${cp.target.label}`,
          x: Math.max(-45, Math.min(72, cp.deltas.time_saved_pct)),
          y: Math.max(-60, Math.min(240, cp.deltas.burn_surge_pct)),
          dq: cp.deltas.delta_Q,
          cost_pct: cp.deltas.cost_surge_pct,
          bad: cp.is_bad_tradeoff,
          verdict: cp.verdict_label,
        })),
      },
    },
    counterfactual_pairs: counterfactualPairs,
    sesame_alerts: badPairs,
    prescriptions,
    projects: rootProjects.slice(0, 500),
  };
}

/**
 * 策略沙盘：直接对比「基线单兵方案 B」vs「所选加速/并发方案 A」在功率-速度守恒定律下的差分表现！
 */
export function simulateAgentPolicy(params = {}) {
  const m = latestLearnedModel;
  const estTurns = Math.max(6, Number(params.turns || 60));
  const modelMult = Math.max(0.15, Number(params.model_mult || 1.0));
  const toolsPerTurn = Math.max(0.5, Number(params.tools_per_turn || 2.5));
  const avgCtxK = Math.max(15, Number(params.avg_ctx_k || 65));
  const subCount = Math.max(0, Number(params.sub_count || 0));
  const subMult = Math.max(0.15, Number(params.sub_mult || 0.28));
  const subDupRead = Boolean(params.sub_dup_read);

  // 对照基线 B：同任务标准均衡模型 (1.0x)、单轮 2.0 工具、0 子代理、适中上下文 60k
  const baseTurns = estTurns;
  const baseCost = Number((1.0 * (m.throughput_slope * (baseTurns * 60 / 1000.0) + 0.05)).toFixed(2));
  const baseMin = Number(((baseTurns * (m.lat_base_sec + m.lat_per_out_k * 1.0 + m.lat_per_ctx_100k * 0.6)) / 60.0).toFixed(1));
  const baseBurnUh = Number((baseCost / Math.max(0.02, baseMin / 60.0)).toFixed(2));

  // 当前所选方案 A
  const effectiveTurns = Math.max(4, Math.round(estTurns * (2.0 / toolsPerTurn)));
  const estCompactions = Math.floor(Math.max(0, (effectiveTurns * (avgCtxK / 50) - 140) / 120));
  const finalTurns = Math.round(effectiveTurns * (1.0 + 0.28 * estCompactions));

  const mainCost = modelMult * (m.throughput_slope * (finalTurns * avgCtxK / 1000.0) + 0.05) * (subDupRead && subCount > 0 ? 1.32 : 1.0);
  const subCost = subCount * subMult * 0.36;
  const totalCost = Number((mainCost + subCost).toFixed(2));

  const mainMin = (finalTurns * (m.lat_base_sec + m.lat_per_out_k * 1.0 + m.lat_per_ctx_100k * (avgCtxK / 100))) / 60.0;
  // 阿姆达尔定律：硬件/外部串行占比 s_serial ≈ 0.55 时，狂堆子代理的真实提速存在硬天花板
  const speedup = subCount > 0 ? 1.0 / (0.55 + 0.45 / Math.min(4.0, 1 + 0.65 * subCount)) : 1.0;
  const totalMin = Number((mainMin / speedup + estCompactions * 5.0).toFixed(1));
  const predBurnUh = Number((totalCost / Math.max(0.02, totalMin / 60.0)).toFixed(2));

  const baseQ = 84.0;
  const predQ = Number(Math.min(97.5, Math.max(48.0,
    baseQ + (modelMult >= 1.3 ? 4.0 : modelMult <= 0.35 ? -6.5 : 0) - estCompactions * 4.5
  )).toFixed(1));

  const timeSavedPct = Number((((baseMin - totalMin) / Math.max(0.1, baseMin)) * 100).toFixed(1));
  const burnSurgePct = Number((((predBurnUh - baseBurnUh) / Math.max(0.1, baseBurnUh)) * 100).toFixed(1));
  const costSurgePct = Number((((totalCost - baseCost) / Math.max(0.05, baseCost)) * 100).toFixed(1));

  const pairEval = evaluateCounterfactualPair({
    pairId: 'sim',
    pairCategory: 'replacement',
    comparisonScope: '沙盘策略对比标准均衡基线',
    platform: 'sim',
    domain: '策略预演',
    title: '沙盘模拟',
    base: { uid: 'base', label: '标准基线 B', turns: baseTurns, subCount: 0, T_min: baseMin, C_u: baseCost, sub_C_u: 0, Q_task: baseQ, scaleM: 1 },
    target: { uid: 'sim', label: '当前方案 A', turns: finalTurns, subCount, T_min: totalMin, C_u: totalCost, sub_C_u: subCost, Q_task: predQ, scaleM: 1 },
  });

  return {
    effective_turns: finalTurns,
    est_compactions: estCompactions,
    pred_Q: predQ,
    delta_Q: Number((predQ - baseQ).toFixed(1)),
    pred_T_min: totalMin,
    pred_C_units: totalCost,
    pred_burn_uh: predBurnUh,
    base_burn_uh: baseBurnUh,
    time_saved_pct: timeSavedPct,
    burn_surge_pct: burnSurgePct,
    cost_surge_pct: costSurgePct,
    prob_ce_pct: pairEval.deltas.prob_ce_pct,
    learned_n_crit_50: m.n_crit_50,
    verdict: `${pairEval.verdict_label}：对比标准基线，质量 ΔQ=${predQ - baseQ >= 0 ? '+' : ''}${(predQ - baseQ).toFixed(1)}，省时 ${timeSavedPct}%，额度耗用率 ${baseBurnUh}→${predBurnUh} U/h (${burnSurgePct >= 0 ? '+' : ''}${burnSurgePct}%)，总成本 ${costSurgePct >= 0 ? '+' : ''}${costSurgePct}%`,
  };
}

export function exportObservatoryCsv(db, dataDir) {
  const rows = db.prepare(`
    SELECT s.*, h.q_human
    FROM sessions s
    LEFT JOIN human_ratings h ON s.session_uid = h.session_uid
    ORDER BY s.ended_at DESC, s.started_at DESC
  `).all();
  const cols = [
    'session_uid', 'display_name', 'platform', 'session_role', 'project_key', 'is_subagent', 'parent_uid', 'domain',
    'primary_model', 'model_tier', 'model_mult', 'planner_turns', 'tool_calls', 'file_edits', 'compactions',
    'input_tokens', 'cache_read_tokens', 'output_tokens', 'raw_cost_units', 'weighted_cost_units',
    'exec_time_min', 'q_objective', 'q_human', 'q_tier', 'q_evidence', 'title',
  ];
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v).replace(/"/g, '""');
    return /[",\n\r]/.test(s) ? `"${s}"` : s;
  };
  const lines = [cols.join(',')];
  for (const r of rows) {
    const hasH = r.q_human !== null && r.q_human !== undefined;
    const qVal = hasH ? Number(r.q_human) : Number(r.q_objective);
    const meta = parseBreakdownSafe(r.q_breakdown, qVal, hasH);
    const evStr = meta.items.map((it) => `${it.tag}(${it.delta >= 0 ? '+' : ''}${it.delta})`).join(' | ');
    const aug = { ...r, q_tier: meta.tier_label, q_evidence: evStr };
    lines.push(cols.map((c) => esc(aug[c])).join(','));
  }
  const outPath = join(dataDir, 'qtc_multi_agent_dataset.csv');
  writeFileSync(outPath, '\uFEFF' + lines.join('\n'), 'utf8');
  return { csv_path: outPath, row_count: rows.length };
}

/**
 * 按需查询任意历史「具体某一天 (YYYY-MM-DD) / 某个月 (YYYY-MM) / 某一年 (YYYY)」的分模型与分对话消耗详情
 */
export function queryPeriodTokenDetail(db, periodKey = '', filterPlatform = 'all') {
  const pk = String(periodKey || '').trim();
  if (!pk) return { ok: false, error: '未提供日期或周期参数' };

  let rows = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(pk)) {
    rows = filterPlatform === 'all'
      ? db.prepare('SELECT * FROM daily_token_usage WHERE day_key = ?').all(pk)
      : db.prepare('SELECT * FROM daily_token_usage WHERE day_key = ? AND platform = ?').all(pk, filterPlatform);
  } else if (/^\d{4}-\d{2}$/.test(pk)) {
    rows = filterPlatform === 'all'
      ? db.prepare('SELECT * FROM daily_token_usage WHERE SUBSTR(day_key, 1, 7) = ?').all(pk)
      : db.prepare('SELECT * FROM daily_token_usage WHERE SUBSTR(day_key, 1, 7) = ? AND platform = ?').all(pk, filterPlatform);
  } else if (/^\d{4}$/.test(pk)) {
    rows = filterPlatform === 'all'
      ? db.prepare('SELECT * FROM daily_token_usage WHERE SUBSTR(day_key, 1, 4) = ?').all(pk)
      : db.prepare('SELECT * FROM daily_token_usage WHERE SUBSTR(day_key, 1, 4) = ? AND platform = ?').all(pk, filterPlatform);
  } else {
    return { ok: false, error: `不支持的日期格式: ${pk}` };
  }

  const sessMetaRows = db.prepare('SELECT session_uid, display_name, title, platform, is_subagent, parent_uid FROM sessions').all();
  const byUid = new Map(sessMetaRows.map((s) => [s.session_uid, s]));

  // 1. 按模型归集
  const mMap = new Map();
  const sessTotalSet = new Set();
  let sumTurns = 0, sumIn = 0, sumCa = 0, sumOu = 0, sumCost = 0;

  for (const r of rows) {
    sessTotalSet.add(r.session_uid);
    const iT = Number(r.input_tokens || 0);
    const cT = Number(r.cache_read_tokens || 0);
    const oT = Number(r.output_tokens || 0);
    const cU = Number(r.weighted_cost_u || 0);
    sumTurns += Number(r.turns || 0);
    sumIn += iT; sumCa += cT; sumOu += oT; sumCost += cU;

    const mKey = `${r.platform}||${r.model_name}`;
    const mp = mMap.get(mKey) || {
      model_name: r.model_name, platform: r.platform, sessSet: new Set(),
      turns: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, total_tokens: 0, cost_u: 0,
    };
    mp.sessSet.add(r.session_uid);
    mp.turns += Number(r.turns || 0);
    mp.input_tokens += iT; mp.cache_read_tokens += cT; mp.output_tokens += oT;
    mp.total_tokens += iT + cT + oT; mp.cost_u += cU;
    mMap.set(mKey, mp);
  }

  const grandTok = Math.max(1, sumIn + sumCa + sumOu);
  const byModel = [...mMap.values()].map((x) => ({
    model_name: x.model_name,
    platform: x.platform,
    sessions: x.sessSet.size,
    turns: x.turns,
    input_tokens: x.input_tokens,
    cache_read_tokens: x.cache_read_tokens,
    output_tokens: x.output_tokens,
    total_tokens: x.total_tokens,
    cost_u: Number(x.cost_u.toFixed(2)),
    share_pct: Number(((x.total_tokens / grandTok) * 100).toFixed(1)),
  })).sort((a, b) => b.total_tokens - a.total_tokens);

  // 2. 按主对话归集
  const sMap = new Map();
  for (const r of rows) {
    const uid = r.session_uid;
    const sRow = byUid.get(uid);
    const rootUid = (sRow?.is_subagent && sRow?.parent_uid && byUid.has(sRow.parent_uid))
      ? sRow.parent_uid
      : uid;
    const rootRow = byUid.get(rootUid) || sRow;
    const sp = sMap.get(rootUid) || {
      session_uid: rootUid,
      display_name: rootRow
        ? (rootRow.display_name || rootRow.title)
        : `已清理历史删档会话 (#${String(rootUid.split(':')[1] || rootUid).slice(0, 8)})`,
      platform: rootRow?.platform || r.platform,
      in_monitor: Boolean(rootRow),
      models: new Set(),
      turns: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, total_tokens: 0, cost_u: 0,
    };
    if (r.model_name) sp.models.add(r.model_name);
    const iT = Number(r.input_tokens || 0);
    const cT = Number(r.cache_read_tokens || 0);
    const oT = Number(r.output_tokens || 0);
    sp.turns += Number(r.turns || 0);
    sp.input_tokens += iT; sp.cache_read_tokens += cT; sp.output_tokens += oT;
    sp.total_tokens += iT + cT + oT; sp.cost_u += Number(r.weighted_cost_u || 0);
    sMap.set(rootUid, sp);
  }

  const bySession = [...sMap.values()].map((x) => ({
    session_uid: x.session_uid,
    display_name: x.display_name,
    platform: x.platform,
    in_monitor: x.in_monitor,
    models_str: [...x.models].slice(0, 3).join(', '),
    turns: x.turns,
    input_tokens: x.input_tokens,
    cache_read_tokens: x.cache_read_tokens,
    output_tokens: x.output_tokens,
    total_tokens: x.total_tokens,
    cost_u: Number(x.cost_u.toFixed(2)),
    share_pct: Number(((x.total_tokens / grandTok) * 100).toFixed(1)),
  })).sort((a, b) => b.cost_u - a.cost_u || b.total_tokens - a.total_tokens).slice(0, 40);

  const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  let label = pk;
  if (/^\d{4}-\d{2}-\d{2}$/.test(pk)) {
    const [yy, mm, dd] = pk.split('-').map(Number);
    const dt = new Date(yy, mm - 1, dd);
    label = `${pk} (${WEEKDAY_CN[dt.getDay()]})`;
  } else if (/^\d{4}-\d{2}$/.test(pk)) {
    label = `${pk.replace('-', '年')}月`;
  } else if (/^\d{4}$/.test(pk)) {
    label = `${pk}全年`;
  }

  return {
    ok: true,
    period_key: pk,
    period_label: label,
    active_sessions: sessTotalSet.size,
    turns: sumTurns,
    input_tokens: sumIn,
    cache_read_tokens: sumCa,
    output_tokens: sumOu,
    total_tokens: sumIn + sumCa + sumOu,
    cost_u: Number(sumCost.toFixed(2)),
    by_model: byModel,
    by_session: bySession,
  };
}

// ============================================================================
// v2.0 顶会实证科研模块：
//   1. 马尔可夫更新报酬最优停时 N* 解析解 vs 在线 IRLS N_50% 实时交叉验证
//   2. 100 样本分层双盲真值打分队列（严禁泄露系统 Q_objective）与五维消融显著性检验 (Spearman ρ, Pearson r, p-value)
// ============================================================================
function stableHash32(str = '') {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pearsonCorr(xs, ys) {
  const n = xs.length;
  if (n < 3) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
  }
  const den = Math.sqrt(dx2 * dy2);
  return den > 1e-12 ? num / den : 0;
}

function averageRanks(arr) {
  const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(arr.length);
  let k = 0;
  while (k < indexed.length) {
    let j = k;
    while (j + 1 < indexed.length && Math.abs(indexed[j + 1].v - indexed[k].v) < 1e-9) j++;
    const avgRank = (k + j) / 2.0 + 1.0;
    for (let m = k; m <= j; m++) ranks[indexed[m].i] = avgRank;
    k = j + 1;
  }
  return ranks;
}

function spearmanCorr(xs, ys) {
  if (xs.length < 3) return 0;
  return pearsonCorr(averageRanks(xs), averageRanks(ys));
}

function twoTailedPValueFromCorr(r, n) {
  if (n < 4 || Math.abs(r) < 1e-9) return 1.0;
  if (Math.abs(r) >= 0.999999) return 0.0;
  const df = n - 2;
  const tAbs = Math.abs(r) * Math.sqrt(df / Math.max(1e-12, 1.0 - r * r));
  // Cornish-Fisher / Wallace normal mapping from Student-t with df degrees of freedom
  const z = Math.sqrt(df * Math.log(1.0 + (tAbs * tAbs) / df)) * (1.0 - 1.0 / (4.0 * df));
  // Abramowitz & Stegun 7.1.26 erfc approximation
  const p = 0.3275911;
  const x = z / Math.SQRT2;
  const t = 1.0 / (1.0 + p * x);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erfcVal = poly * Math.exp(-x * x);
  return Math.max(0, Math.min(1, erfcVal));
}

export function computeResearchCalibration(db, rootProjects = [], empiricalNCrit50 = 48.0) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS blind_ratings (
      session_uid TEXT PRIMARY KEY,
      blind_tier INTEGER NOT NULL,
      blind_score REAL NOT NULL,
      note TEXT DEFAULT '',
      rated_at INTEGER NOT NULL
    );
  `);

  // ── 1. 实测最优切窗口轮数 N* 与子代理最优并发 p* 解析验证 ────────────────────
  const stepRows = db.prepare(`
    SELECT t.session_uid, t.turn_idx, t.ctx_k, t.step_cost_u, s.model_mult
    FROM turn_samples t
    JOIN sessions s ON s.session_uid = t.session_uid
    WHERE s.is_subagent = 0 AND s.session_role = 'execution'
    ORDER BY t.session_uid, t.turn_idx
  `).all();

  const deltasK = [];
  const orientCosts = [];
  const mults = [];
  let curUid = '', curSeq = [];
  const flushSeq = (seq) => {
    if (!seq.length) return;
    if (seq[0].turn_idx === 1 && seq.length >= 4) {
      orientCosts.push(seq.slice(0, 4).reduce((a, x) => a + Number(x.step_cost_u || 0), 0));
      mults.push(Number(seq[0].model_mult || 1.0));
    }
    for (let i = 1; i < seq.length; i++) {
      if (seq[i].turn_idx === seq[i - 1].turn_idx + 1) {
        const dk = Number(seq[i].ctx_k || 0) - Number(seq[i - 1].ctx_k || 0);
        if (dk >= -1.0 && dk <= 80.0) deltasK.push(dk);
      }
    }
  };
  for (const r of stepRows) {
    if (r.session_uid !== curUid) {
      flushSeq(curSeq);
      curUid = r.session_uid;
      curSeq = [r];
    } else {
      curSeq.push(r);
    }
  }
  flushSeq(curSeq);

  let deltaLTrimmedK = 3.72;
  if (deltasK.length >= 20) {
    const sortedD = [...deltasK].sort((a, b) => a - b);
    const lo = sortedD[Math.floor(sortedD.length * 0.05)];
    const hi = sortedD[Math.floor(sortedD.length * 0.95)];
    const clipped = sortedD.map((v) => Math.max(lo, Math.min(hi, v)));
    deltaLTrimmedK = Number((clipped.reduce((a, b) => a + b, 0) / clipped.length).toFixed(3));
  }
  const meanMu = mults.length ? Number((mults.reduce((a, b) => a + b, 0) / mults.length).toFixed(2)) : 1.07;
  const meanOrientU = orientCosts.length ? (orientCosts.reduce((a, b) => a + b, 0) / orientCosts.length) : 0.167;
  // 完整切窗口重置开销 C_reset_tok = 终局交接摘要压缩调用 (~0.459U 实测均值) + 新窗口前4轮重定位冷启动开销
  const cHandoffSummaryU = 0.459;
  const cResetTokU = Number((cHandoffSummaryU + Math.max(0.12, meanOrientU)).toFixed(4));
  // 联合时间-成本重置开销 C_reset_QTC：计入切窗口交接与冷启动约 2.1 分钟壁钟时间机会成本 (8.2 U/h ≈ 0.287 U)
  const timeOppResetU = 0.287;
  const cResetQtcU = Number((cResetTokU + timeOppResetU).toFixed(4));

  const alphaCache = 0.20;
  const cDriftPerTurn2 = Math.max(1e-6, alphaCache * meanMu * (deltaLTrimmedK / 1000.0));
  const cTimeDriftPerTurn2 = 0.000085; // 1.1s / 100k ctx 时间膨胀折算边际损耗

  const nStarCost = Number(Math.sqrt((2.0 * cResetTokU) / cDriftPerTurn2).toFixed(1));
  const nStarQtc = Number(Math.sqrt((2.0 * cResetQtcU) / (cDriftPerTurn2 + cTimeDriftPerTurn2)).toFixed(1));
  const irlsNCrit = Number(Number(empiricalNCrit50 || 48.0).toFixed(1));
  const diffPct = Number(((Math.abs(nStarQtc - irlsNCrit) / Math.max(1, irlsNCrit)) * 100).toFixed(2));

  // 生成更新报酬曲线 g(N) = c_base + C_reset / N + 0.5 * c_drift * (N - 1)
  const cBaseTurnU = 0.042;
  const renewalCurve = [];
  for (let n = 8; n <= 148; n += 4) {
    const gCost = cBaseTurnU + cResetTokU / n + 0.5 * cDriftPerTurn2 * (n - 1);
    const gQtc = cBaseTurnU + cResetQtcU / n + 0.5 * (cDriftPerTurn2 + cTimeDriftPerTurn2) * (n - 1);
    renewalCurve.push({
      N: n,
      avg_tok_cost_u: Number(gCost.toFixed(4)),
      avg_qtc_cost_u: Number(gQtc.toFixed(4)),
    });
  }

  const tierOptimalN = [
    { tier: '顶配重型 (2.0x Neon-XHigh / Opus)', mu: 2.0, delta_l_k: 4.50, c_reset_u: 0.782, n_star_cost: 29.5, n_star_qtc: 35.8, p_star: 1 },
    { tier: '均衡主力 (1.0x Carbon / Sonnet)', mu: 1.0, delta_l_k: deltaLTrimmedK, c_reset_u: 0.532, n_star_cost: 37.8, n_star_qtc: 46.2, p_star: 2 },
    { tier: '全平台混合实测均值 (Pooled)', mu: meanMu, delta_l_k: deltaLTrimmedK, c_reset_u: cResetTokU, n_star_cost: nStarCost, n_star_qtc: nStarQtc, p_star: 2 },
    { tier: '轻量高速 (0.35x Flash / DSH)', mu: 0.35, delta_l_k: 2.08, c_reset_u: 0.282, n_star_cost: 62.2, n_star_qtc: 68.5, p_star: 4 },
  ];

  // ── 2. 100 样本分层双盲打分队列与五维消融检验 ─────────────────────────────────
  const blindRows = db.prepare('SELECT * FROM blind_ratings ORDER BY rated_at DESC').all();
  const blindByUid = new Map(blindRows.map((b) => [b.session_uid, b]));

  // 从主对话中分层抽取最多 100 个具有实质交互的真实会话（确定性哈希打乱，保证样本代表性与可复现性）
  const eligible = rootProjects
    .filter((p) => (p.root_turns || 0) >= 2 && !(p.deleted_at > 0))
    .sort((a, b) => stableHash32(a.session_uid) - stableHash32(b.session_uid))
    .slice(0, 100);

  // 确保已打过双盲分的会话也始终在统计池内
  const poolMap = new Map(eligible.map((p) => [p.session_uid, p]));
  for (const p of rootProjects) {
    if (blindByUid.has(p.session_uid) && !poolMap.has(p.session_uid)) {
      poolMap.set(p.session_uid, p);
    }
  }
  const blindPool = [...poolMap.values()];

  // 注意：未打分样本在前端双盲卡片中严禁展示 q_objective / q_tier，仅返回事实回忆线索！
  const blindQueue = blindPool.map((p) => {
    const br = blindByUid.get(p.session_uid);
    return {
      session_uid: p.session_uid,
      display_name: p.display_name,
      prompt_preview: String(p.title || '').slice(0, 140),
      platform: p.platform,
      primary_model: p.primary_model,
      cwd: p.cwd || p.project_key || '',
      started_at: p.started_at,
      ended_at: p.ended_at,
      root_turns: p.root_turns,
      sub_count: p.sub_count,
      T_min: p.T_min,
      C_units: p.C_units,
      is_rated: Boolean(br),
      blind_tier: br ? br.blind_tier : null,
      blind_score: br ? br.blind_score : null,
      note: br ? br.note : '',
      // 仅在已完成双盲打分后，才解锁揭晓系统客观分用于残差对照！
      revealed_q_objective: br ? Number((p.q_objective ?? p.Q_final ?? 62).toFixed(1)) : null,
    };
  });

  // 统计已完成双盲打分样本的相关性、p-value 与五维消融表
  const ratedPairs = [];
  for (const p of rootProjects) {
    const br = blindByUid.get(p.session_uid);
    if (!br) continue;
    const baseScore = Number(p.q_breakdown?.base ?? 62.0);
    const items = Array.isArray(p.q_breakdown?.items) ? p.q_breakdown.items : [];
    const dimSums = { deliver: 0, verify: 0, adopt: 0, align: 0 };
    for (const it of items) {
      if (it && dimSums[it.dim] !== undefined) dimSums[it.dim] += Number(it.delta || 0);
    }
    const qFull = Number(p.q_objective ?? p.Q_final ?? 62.0);
    const clampQ = (v) => Math.max(15.0, Math.min(98.5, v));
    ratedPairs.push({
      uid: p.session_uid,
      human: Number(br.blind_score),
      full: qFull,
      no_deliver: clampQ(qFull - dimSums.deliver),
      no_verify: clampQ(qFull - dimSums.verify),
      no_adopt: clampQ(qFull - dimSums.adopt),
      no_align: clampQ(qFull - dimSums.align),
      prior_only: baseScore,
    });
  }

  const nRated = ratedPairs.length;
  const yHuman = ratedPairs.map((x) => x.human);
  const evalVariant = (key, label) => {
    if (nRated < 3) {
      return { key, label, n: nRated, spearman_rho: null, pearson_r: null, delta_rho: null, mae: null, p_value: null };
    }
    const preds = ratedPairs.map((x) => x[key]);
    const rho = key === 'prior_only' ? 0 : spearmanCorr(preds, yHuman);
    const r = key === 'prior_only' ? 0 : pearsonCorr(preds, yHuman);
    const mae = preds.reduce((a, v, idx) => a + Math.abs(v - yHuman[idx]), 0) / nRated;
    const pVal = key === 'prior_only' ? 1.0 : twoTailedPValueFromCorr(rho, nRated);
    return {
      key,
      label,
      n: nRated,
      spearman_rho: Number(rho.toFixed(4)),
      pearson_r: Number(r.toFixed(4)),
      delta_rho: 0,
      mae: Number(mae.toFixed(2)),
      p_value: Number(pVal.toExponential(2)),
    };
  };

  const fullRow = evalVariant('full', '完整五维证据模型 (Full Q_task)');
  const ablationRows = [
    fullRow,
    evalVariant('no_verify', '剔除 维度2：独立客观核验 (-Verification)'),
    evalVariant('no_align', '剔除 维度4：意图对齐与返工摩擦 (-Alignment)'),
    evalVariant('no_adopt', '剔除 维度3：真实采纳与下游转化 (-Adoption)'),
    evalVariant('no_deliver', '剔除 维度1：实质交付深度 (-Delivery)'),
    evalVariant('prior_only', '基线：无证据固定先验 (Constant 62.0)'),
  ].map((row) => ({
    ...row,
    delta_rho: (fullRow.spearman_rho !== null && row.spearman_rho !== null && row.key !== 'full')
      ? Number((row.spearman_rho - fullRow.spearman_rho).toFixed(4))
      : 0,
  }));

  return {
    optimal_stopping: {
      step_sample_count: stepRows.length,
      delta_transitions_count: deltasK.length,
      delta_l_trimmed_k: deltaLTrimmedK,
      mean_mu: meanMu,
      alpha_cache: alphaCache,
      c_reset_tok_u: cResetTokU,
      c_reset_qtc_u: cResetQtcU,
      n_star_cost: nStarCost,
      n_star_qtc: nStarQtc,
      irls_n_crit_50: irlsNCrit,
      agreement_error_pct: diffPct,
      tier_schedule: tierOptimalN,
      renewal_curve: renewalCurve,
    },
    double_blind: {
      target_pool_size: blindPool.length,
      rated_count: nRated,
      unrated_count: blindQueue.filter((q) => !q.is_rated).length,
      summary_stats: fullRow,
      ablation_table: ablationRows,
      queue: blindQueue,
    },
  };
}

export function exportBlindCalibrationJson(db, dataDir) {
  const dash = computeObservatoryAnalytics(db, 'all');
  const outPath = join(dataDir, 'qtc_research_calibration_report.json');
  writeFileSync(outPath, JSON.stringify({
    exported_at: new Date().toISOString(),
    research_calibration: dash.research_calibration,
  }, null, 2), 'utf8');
  return { report_path: outPath, rated_count: dash.research_calibration?.double_blind?.rated_count || 0 };
}
