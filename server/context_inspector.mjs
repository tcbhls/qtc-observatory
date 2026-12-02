/**
 * QTC Observatory v1.5.0 — 跨平台零干扰只读「对话上下文实时透视引擎」
 * 按需只读解析 Antigravity / DSH (.zstd) / OpenAI Codex / Claude Code / Custom 会话原始日志，
 * 还原：
 *   1. 逐轮上下文水位锯齿轨迹 (ctx_k = input_tokens + cache_read_tokens) 与单步增量 Δctx_k
 *   2. 上下文物理构成拆解（系统与规则底座 / 用户指令 / 文件与工具回显注入 / 模型生成）
 *   3. 上下文膨胀热源榜（对话读取/修改的具体工作区文件、视觉原图、单步暴涨元凶、压缩失忆断崖）
 *   4. 结构化对话上下文实况流（用户提问、模型思考摘要、正式回复、工具动作与当步精确上下文大小）
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { classifyQualityTier, resolveModelPricing } from './collector.mjs';

function parseIsoSec(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val > 1e11 ? val / 1000.0 : val;
  const ms = Date.parse(String(val));
  return Number.isNaN(ms) ? 0 : ms / 1000.0;
}

function estTokK(str = '') {
  if (!str) return 0;
  return Number((Buffer.byteLength(String(str), 'utf8') / 3.2 / 1000.0).toFixed(2));
}

function cleanPathDisplay(p = '') {
  return String(p || '').replace(/\\\\/g, '/').replace(/\\/g, '/').trim();
}

function shortFileName(p = '') {
  const norm = cleanPathDisplay(p).replace(/\/+$/, '');
  const segs = norm.split('/').filter(Boolean);
  if (segs.length <= 2) return norm;
  return `${segs[segs.length - 2]}/${segs[segs.length - 1]}`;
}

function recordFileTouch(fileMap, rawPath, opLabel) {
  if (!rawPath) return;
  const norm = cleanPathDisplay(rawPath);
  if (!norm || norm.length < 3) return;
  const isMedia = /\.(png|jpg|jpeg|webp|pdf|svg|mp4|wav|mp3)$/i.test(norm);
  const key = norm.toLowerCase();
  const prev = fileMap.get(key) || {
    path: norm,
    short_name: shortFileName(norm),
    opsSet: new Set(),
    count: 0,
    is_media: isMedia,
  };
  prev.opsSet.add(opLabel);
  prev.count++;
  if (isMedia) prev.is_media = true;
  fileMap.set(key, prev);
}

function trimText(str = '', maxChars = 900) {
  const s = String(str || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}…`;
}

/**
 * 解析 Antigravity transcript.jsonl（若关键消息被截断且同目录存在适中体积 transcript_full.jsonl，按行精准补全）
 */
function parseAntigravityContext(sourcePath, mult) {
  const rawLines = readFileSync(sourcePath, 'utf8').split('\n');
  const steps = [];
  const truncatedLineIndices = new Set();

  for (let idx = 0; idx < rawLines.length; idx++) {
    const t = rawLines[idx].trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      o._lineIdx = idx;
      steps.push(o);
      if (
        Array.isArray(o.truncated_fields) &&
        o.truncated_fields.includes('content') &&
        (o.type === 'USER_INPUT' || (o.type === 'PLANNER_RESPONSE' && (!o.tool_calls || !o.tool_calls.length)))
      ) {
        truncatedLineIndices.add(idx);
      }
    } catch {}
  }

  // 若存在未截断全量日志且体积可控 (< 45MB)，精准水合用户提问与终局回复原文
  if (truncatedLineIndices.size > 0) {
    const fullPath = join(dirname(sourcePath), 'transcript_full.jsonl');
    if (existsSync(fullPath)) {
      try {
        const st = statSync(fullPath);
        if (st.size <= 45 * 1024 * 1024) {
          const fullLines = readFileSync(fullPath, 'utf8').split('\n');
          for (const s of steps) {
            if (truncatedLineIndices.has(s._lineIdx) && fullLines[s._lineIdx]) {
              try {
                const fullObj = JSON.parse(fullLines[s._lineIdx]);
                if (fullObj.content) s.content = fullObj.content;
              } catch {}
            }
          }
        }
      } catch {}
    }
  }

  steps.sort((a, b) => Number(a.step_index ?? 0) - Number(b.step_index ?? 0));

  let extractedCwd = '';
  let turnIdx = 0;
  let prevCtxK = 0;
  let justCompacted = false;
  let userTextTokK = 0;
  let pendingSysInjectK = 0;
  let lastToolsTrigger = '';

  const fileMap = new Map();
  const trajectory = [];
  const compactions = [];
  const rawTimeline = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const ts = parseIsoSec(s.created_at);
    const tp = s.type;
    const ct = String(s.content || '');

    if (!extractedCwd && ct.includes('Command Working Directory:')) {
      const mCwd = /Command Working Directory:\s*([^\r\n<]+)/.exec(ct);
      if (mCwd) extractedCwd = mCwd[1].trim();
    }

    if (tp === 'SYSTEM_MESSAGE') {
      pendingSysInjectK = Number((pendingSysInjectK + estTokK(ct)).toFixed(2));
    } else if (tp === 'USER_INPUT') {
      let clean = ct;
      if (ct.includes('<USER_REQUEST>')) {
        clean = ct.split('<USER_REQUEST>')[1].split('</USER_REQUEST>')[0].trim();
      } else {
        clean = ct.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
      }
      if (!clean && ct.includes('Comments on the file')) {
        clean = `[文件审阅批注] ${ct.slice(0, 360)}`;
      }
      if (clean) {
        userTextTokK += estTokK(clean);
        rawTimeline.push({
          kind: 'user',
          turn_ref: turnIdx + 1,
          ts,
          text: trimText(clean, 1200),
          sys_inject_k: pendingSysInjectK,
          ctx_at_k: prevCtxK,
        });
        pendingSysInjectK = 0;
      }
    } else if (tp === 'CHECKPOINT') {
      const beforeK = Number(((Number(s.input_tokens || 0) + Number(s.cache_read_tokens || 0)) / 1000).toFixed(2)) || prevCtxK;
      const sumOutK = Number((Number(s.output_tokens || 0) / 1000).toFixed(2));
      compactions.push({
        after_turn: turnIdx,
        ts,
        before_k: beforeK,
        after_k: sumOutK,
        dropped_k: Number(Math.max(0, beforeK - sumOutK).toFixed(2)),
        summary: trimText(ct.replace(/^# Resuming from a compaction\s*/i, ''), 320),
      });
      rawTimeline.push({
        kind: 'compaction',
        turn_ref: turnIdx,
        ts,
        before_k: beforeK,
        after_k: sumOutK,
        dropped_k: Number(Math.max(0, beforeK - sumOutK).toFixed(2)),
        summary: trimText(ct.replace(/^# Resuming from a compaction\s*/i, ''), 280),
      });
      justCompacted = true;
    } else if (tp === 'PLANNER_RESPONSE') {
      turnIdx++;
      const inp = Number(s.input_tokens || 0);
      const cac = Number(s.cache_read_tokens || 0);
      const out = Number(s.output_tokens || 0);
      const ctxK = Number(((inp + cac) / 1000.0).toFixed(2));
      const outK = Number((out / 1000.0).toFixed(2));
      const deltaK = turnIdx === 1 ? ctxK : Number((ctxK - prevCtxK).toFixed(2));
      const { mult: stepMult } = resolveModelPricing(s.model || '', 'antigravity');
      const useM = stepMult || mult || 1.0;
      const stepCostU = Number(((useM * (inp + 0.2 * cac + 5.0 * out)) / 1e6).toFixed(4));

      if (justCompacted && compactions.length > 0) {
        const lastComp = compactions[compactions.length - 1];
        lastComp.after_k = ctxK;
        lastComp.dropped_k = Number(Math.max(0, lastComp.before_k - ctxK).toFixed(2));
      }

      const tcs = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      const toolSummaries = [];
      for (const tc of tcs) {
        const tn = tc.name || tc.tool_name || 'tool';
        let argsObj = tc.args || tc.arguments || {};
        if (typeof argsObj === 'string') {
          try { argsObj = JSON.parse(argsObj); } catch { argsObj = {}; }
        }
        let target = '';
        if (tn === 'read_file' || tn === 'write_file' || tn === 'edit_file') {
          const p = argsObj.Path || argsObj.file_path || argsObj.TargetFile || '';
          target = shortFileName(p);
          const opLbl = tn === 'read_file' ? '读取' : '修改';
          recordFileTouch(fileMap, p, opLbl);
        } else if (tn === 'run_command') {
          target = String(argsObj.toolSummary || argsObj.CommandLine || '').replace(/\s+/g, ' ').slice(0, 48);
        } else if (tn === 'search_web') {
          target = String(argsObj.query || '').slice(0, 42);
        } else if (tn === 'invoke_subagent') {
          target = `${argsObj.Role || argsObj.TypeName || 'subagent'}`;
        } else if (tn === 'update_focus') {
          target = String(argsObj.focus || '').slice(0, 36);
        }
        toolSummaries.push({ name: tn, target });
      }

      const triggerDesc = lastToolsTrigger || (turnIdx === 1 ? '首轮系统提示词 + 规则 + 工具定义底座' : '历史消息与工具回显累积');
      trajectory.push({
        turn: turnIdx,
        ts,
        ctx_k: ctxK,
        delta_k: deltaK,
        out_k: outK,
        cost_u: stepCostU,
        tools_cnt: tcs.length,
        is_post_compact: justCompacted,
        trigger: triggerDesc,
      });

      lastToolsTrigger = toolSummaries
        .filter((x) => x.name !== 'update_focus' && x.name !== 'update_steps')
        .map((x) => `${x.name}${x.target ? `(${x.target})` : ''}`)
        .slice(0, 3)
        .join(' + ');

      const replyText = trimText(ct, 1100);
      const thinkText = trimText(s.thinking || '', 260);
      rawTimeline.push({
        kind: 'assistant',
        turn: turnIdx,
        ts,
        model: s.model || '',
        thinking: thinkText,
        text: replyText,
        tools: toolSummaries.slice(0, 8),
        ctx_k: ctxK,
        delta_k: deltaK,
        out_k: outK,
        cost_u: stepCostU,
        is_milestone: Boolean(replyText) || tcs.length === 0,
      });

      prevCtxK = ctxK;
      justCompacted = false;
    }
  }

  return { extractedCwd, userTextTokK, fileMap, trajectory, compactions, rawTimeline };
}

/**
 * 解析 DSH session.v4.jsonl(.zstd) 上下文轨迹与对话流
 */
function parseDshContext(sourcePath, mult) {
  const buf = readFileSync(sourcePath);
  const rawText = sourcePath.endsWith('.zstd') ? zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8');

  let extractedCwd = '';
  let turnIdx = 0;
  let runningCtxTokens = 0;
  let prevCtxK = 0;
  let justCompacted = false;
  let userTextTokK = 0;
  let modelName = 'deepseek-dsh';
  let lastToolsTrigger = '';
  let currentAssistantItem = null;

  const fileMap = new Map();
  const trajectory = [];
  const compactions = [];
  const rawTimeline = [];

  for (const line of rawText.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let o;
    try { o = JSON.parse(t); } catch { continue; }
    const ts = parseIsoSec(o.time || o.createdAt);
    const tp = o.type || '';
    const d = o.data || {};

    if (tp === 'session' && o.cwd) extractedCwd = String(o.cwd);
    else if ((tp === 'model/selection' || tp === 'request/context') && d.model) {
      modelName = `${d.provider ? d.provider + '/' : ''}${d.model}`;
    } else if (tp === 'system/message') {
      runningCtxTokens += Math.ceil(Buffer.byteLength(JSON.stringify(d.message || d), 'utf8') / 3.2);
    } else if (tp.includes('compaction') || tp.includes('summary/replace')) {
      const beforeK = prevCtxK || Number((runningCtxTokens / 1000).toFixed(2));
      runningCtxTokens = Math.floor(runningCtxTokens * 0.35);
      const afterK = Number((runningCtxTokens / 1000).toFixed(2));
      compactions.push({
        after_turn: turnIdx,
        ts,
        before_k: beforeK,
        after_k: afterK,
        dropped_k: Number(Math.max(0, beforeK - afterK).toFixed(2)),
        summary: '触发 DSH 会话历史摘要压缩替换',
      });
      rawTimeline.push({
        kind: 'compaction',
        turn_ref: turnIdx,
        ts,
        before_k: beforeK,
        after_k: afterK,
        dropped_k: Number(Math.max(0, beforeK - afterK).toFixed(2)),
        summary: '触发 DSH 会话历史摘要压缩替换',
      });
      justCompacted = true;
    } else if (tp === 'user/message') {
      const rawStr = JSON.stringify(d.content || d.message || '');
      const mTxt = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(rawStr);
      let cleanU = mTxt ? mTxt[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') : rawStr.slice(0, 400);
      cleanU = cleanU.replace(/Current runtime context\.[\s\S]*$/i, '').trim();
      const tok = Math.ceil(Buffer.byteLength(rawStr, 'utf8') / 3.2);
      runningCtxTokens += tok;
      if (cleanU) {
        userTextTokK += estTokK(cleanU);
        rawTimeline.push({
          kind: 'user',
          turn_ref: turnIdx + 1,
          ts,
          text: trimText(cleanU, 1000),
          sys_inject_k: 0,
          ctx_at_k: prevCtxK,
        });
      }
    } else if (tp === 'assistant/message') {
      turnIdx++;
      const msgObj = d.message || {};
      let replyTxt = '';
      let thinkTxt = '';
      if (Array.isArray(msgObj.content)) {
        for (const blk of msgObj.content) {
          if (blk?.type === 'text' && blk.text) replyTxt += blk.text + '\n';
          if ((blk?.type === 'thinking' || blk?.type === 'reasoning') && (blk.thinking || blk.text)) {
            thinkTxt += (blk.thinking || blk.text) + '\n';
          }
        }
      } else if (typeof msgObj.content === 'string') {
        replyTxt = msgObj.content;
      }

      const u = d.usage || msgObj.usage || null;
      const outTok = Number(u?.output_tokens || Math.ceil(Buffer.byteLength(JSON.stringify(msgObj), 'utf8') / 3.2));
      let ctxTokens = runningCtxTokens;
      if (u?.input_tokens) {
        ctxTokens = Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || u.cached_tokens || 0);
      } else {
        runningCtxTokens += outTok;
      }
      const ctxK = Number((ctxTokens / 1000.0).toFixed(2));
      const outK = Number((outTok / 1000.0).toFixed(2));
      const deltaK = turnIdx === 1 ? ctxK : Number((ctxK - prevCtxK).toFixed(2));
      const stepCostU = Number((((mult || 0.65) * (0.2 * ctxTokens + 5.0 * outTok)) / 1e6).toFixed(4));

      trajectory.push({
        turn: turnIdx,
        ts,
        ctx_k: ctxK,
        delta_k: deltaK,
        out_k: outK,
        cost_u: stepCostU,
        tools_cnt: 0,
        is_post_compact: justCompacted,
        trigger: lastToolsTrigger || (turnIdx === 1 ? 'DSH 系统与工具底座' : '工具回显与多轮累积'),
      });
      lastToolsTrigger = '';

      currentAssistantItem = {
        kind: 'assistant',
        turn: turnIdx,
        ts,
        model: modelName,
        thinking: trimText(thinkTxt, 260),
        text: trimText(replyTxt, 1000),
        tools: [],
        ctx_k: ctxK,
        delta_k: deltaK,
        out_k: outK,
        cost_u: stepCostU,
        is_milestone: Boolean(replyTxt.trim()),
      };
      rawTimeline.push(currentAssistantItem);
      prevCtxK = ctxK;
      justCompacted = false;
    } else if (tp === 'tool/call') {
      const nm = String(d.name || 'tool');
      const inp = d.input || d.arguments || {};
      const p = inp.filePath || inp.path || inp.file_path || '';
      if (p) {
        const opLbl = /write|edit|patch/i.test(nm) ? '修改' : '读取';
        recordFileTouch(fileMap, p, opLbl);
      }
      const target = p ? shortFileName(p) : String(inp.command || inp.cmd || inp.pattern || '').replace(/\s+/g, ' ').slice(0, 44);
      if (currentAssistantItem && currentAssistantItem.tools.length < 8) {
        currentAssistantItem.tools.push({ name: nm, target });
        const trajLast = trajectory[trajectory.length - 1];
        if (trajLast) trajLast.tools_cnt++;
      }
      lastToolsTrigger = `${nm}${target ? `(${target})` : ''}`;
    } else if (tp === 'tool/result') {
      const resStr = JSON.stringify(d.message?.content || '');
      runningCtxTokens += Math.ceil(Buffer.byteLength(resStr, 'utf8') / 3.2);
    }
  }

  return { extractedCwd, userTextTokK, fileMap, trajectory, compactions, rawTimeline };
}

/**
 * 解析 OpenAI Codex / Claude Code 通用上下文轨迹
 */
function parseCodexOrClaudeContext(sourcePath, platform, mult) {
  const lines = readFileSync(sourcePath, 'utf8').split('\n').filter(Boolean);
  let extractedCwd = '';
  let turnIdx = 0;
  let prevCtxK = 0;
  let justCompacted = false;
  let userTextTokK = 0;
  let modelName = platform;
  let pendingTools = [];

  const fileMap = new Map();
  const trajectory = [];
  const compactions = [];
  const rawTimeline = [];

  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = parseIsoSec(o.timestamp || o.created_at);

    if (platform === 'codex') {
      const tp = o.type;
      const pl = o.payload || {};
      if (tp === 'session_meta' && pl.cwd) extractedCwd = pl.cwd;
      else if (tp === 'world_state' && pl.state?.collaboration_mode?.model) {
        modelName = pl.state.collaboration_mode.model;
      } else if (tp === 'event_msg' && pl.type === 'compacted') {
        compactions.push({ after_turn: turnIdx, ts, before_k: prevCtxK, after_k: 0, dropped_k: 0, summary: 'Codex 上下文压缩' });
        rawTimeline.push({ kind: 'compaction', turn_ref: turnIdx, ts, before_k: prevCtxK, after_k: 0, dropped_k: 0, summary: 'Codex 上下文压缩' });
        justCompacted = true;
      } else if (tp === 'response_item' && pl.type === 'message' && pl.role === 'user') {
        const raw = JSON.stringify(pl.content || '');
        const m = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
        const cleanU = m ? m[1].replace(/\\n/g, '\n') : raw.slice(0, 400);
        if (cleanU && !cleanU.startsWith('<environment_context>')) {
          userTextTokK += estTokK(cleanU);
          rawTimeline.push({ kind: 'user', turn_ref: turnIdx + 1, ts, text: trimText(cleanU, 900), sys_inject_k: 0, ctx_at_k: prevCtxK });
        }
      } else if (tp === 'response_item' && (pl.type === 'custom_tool_call' || pl.type === 'function_call')) {
        const nm = String(pl.name || 'tool');
        const inpStr = String(pl.input || pl.arguments || '');
        const mFile = /\*\*\* (?:Update|Add) File:\s*([^\r\n]+)/.exec(inpStr);
        if (mFile) recordFileTouch(fileMap, mFile[1].trim(), '修改');
        pendingTools.push({ name: nm, target: mFile ? shortFileName(mFile[1].trim()) : inpStr.replace(/\s+/g, ' ').slice(0, 42) });
      } else if (tp === 'response_item' && pl.type === 'message' && pl.role === 'assistant') {
        const raw = JSON.stringify(pl.content || '');
        const m = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
        const txt = m ? m[1].replace(/\\n/g, '\n') : '';
        if (txt) {
          rawTimeline.push({
            kind: 'assistant',
            turn: Math.max(1, turnIdx),
            ts,
            model: modelName,
            thinking: '',
            text: trimText(txt, 900),
            tools: pendingTools.splice(0, 8),
            ctx_k: prevCtxK,
            delta_k: 0,
            out_k: estTokK(txt),
            cost_u: 0,
            is_milestone: true,
          });
        }
      } else if (tp === 'event_msg' && pl.type === 'token_count' && pl.info) {
        turnIdx++;
        const last = pl.info.last_token_usage || {};
        const inp = Math.max(0, Number(last.input_tokens || 0) - Number(last.cached_input_tokens || 0));
        const cac = Number(last.cached_input_tokens || 0);
        const out = Number(last.output_tokens || 0);
        const ctxK = Number(((inp + cac) / 1000).toFixed(2));
        const outK = Number((out / 1000).toFixed(2));
        const deltaK = turnIdx === 1 ? ctxK : Number((ctxK - prevCtxK).toFixed(2));
        const stepCostU = Number((((mult || 1.35) * (inp + 0.2 * cac + 5.0 * out)) / 1e6).toFixed(4));
        trajectory.push({
          turn: turnIdx, ts, ctx_k: ctxK, delta_k: deltaK, out_k: outK,
          cost_u: stepCostU, tools_cnt: pendingTools.length, is_post_compact: justCompacted,
          trigger: pendingTools.map((x) => x.name).join(' + ') || 'Codex 推理步',
        });
        prevCtxK = ctxK;
        justCompacted = false;
      }
    } else {
      // Claude Code
      if (o.cwd && !extractedCwd) extractedCwd = o.cwd;
      if (o.type === 'summary' || o.type === 'compact_boundary') {
        compactions.push({ after_turn: turnIdx, ts, before_k: prevCtxK, after_k: 0, dropped_k: 0, summary: 'Claude Code 上下文压缩' });
        rawTimeline.push({ kind: 'compaction', turn_ref: turnIdx, ts, before_k: prevCtxK, after_k: 0, dropped_k: 0, summary: 'Claude Code 上下文压缩' });
        justCompacted = true;
      }
      const msg = o.message || {};
      if (o.type === 'user' && msg.role === 'user') {
        const cStr = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
        if (!cStr.includes('tool_result') && cStr.trim()) {
          userTextTokK += estTokK(cStr);
          rawTimeline.push({ kind: 'user', turn_ref: turnIdx + 1, ts, text: trimText(cStr, 900), sys_inject_k: 0, ctx_at_k: prevCtxK });
        }
      } else if (o.type === 'assistant' && msg.role === 'assistant') {
        if (msg.model && msg.model !== '<synthetic>') modelName = msg.model;
        const u = msg.usage || {};
        const inp = Number(u.input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
        const cac = Number(u.cache_read_input_tokens || 0);
        const out = Number(u.output_tokens || 0);
        if (inp + cac + out > 0) {
          turnIdx++;
          const ctxK = Number(((inp + cac) / 1000).toFixed(2));
          const outK = Number((out / 1000).toFixed(2));
          const deltaK = turnIdx === 1 ? ctxK : Number((ctxK - prevCtxK).toFixed(2));
          const stepCostU = Number((((mult || 1.35) * (inp + 0.2 * cac + 5.0 * out)) / 1e6).toFixed(4));

          const tools = [];
          let replyTxt = '';
          for (const blk of (Array.isArray(msg.content) ? msg.content : [])) {
            if (blk?.type === 'text' && blk.text) replyTxt += blk.text + '\n';
            if (blk?.type === 'tool_use') {
              const p = blk.input?.file_path || blk.input?.path || '';
              if (p) recordFileTouch(fileMap, p, /edit|write/i.test(blk.name) ? '修改' : '读取');
              tools.push({ name: blk.name || 'tool', target: p ? shortFileName(p) : String(blk.input?.command || '').slice(0, 42) });
            }
          }
          trajectory.push({
            turn: turnIdx, ts, ctx_k: ctxK, delta_k: deltaK, out_k: outK,
            cost_u: stepCostU, tools_cnt: tools.length, is_post_compact: justCompacted,
            trigger: tools.map((x) => x.name).join(' + ') || 'Claude 推理步',
          });
          rawTimeline.push({
            kind: 'assistant', turn: turnIdx, ts, model: modelName, thinking: '',
            text: trimText(replyTxt, 900), tools: tools.slice(0, 8),
            ctx_k: ctxK, delta_k: deltaK, out_k: outK, cost_u: stepCostU,
            is_milestone: Boolean(replyTxt.trim()),
          });
          prevCtxK = ctxK;
          justCompacted = false;
        }
      }
    }
  }

  return { extractedCwd, userTextTokK, fileMap, trajectory, compactions, rawTimeline };
}

/**
 * 对超长会话的实况时间线进行智能保真裁剪（100% 保留所有用户提问、压缩节点、里程碑正式回复、大暴涨步与最近 60 步）
 */
function compactTimelineForTransport(rawTimeline) {
  if (rawTimeline.length <= 200) return rawTimeline;
  const tailCutoff = rawTimeline.length - 65;
  return rawTimeline.filter((item, idx) => {
    if (idx >= tailCutoff) return true;
    if (item.kind === 'user' || item.kind === 'compaction') return true;
    if (item.is_milestone || Math.abs(item.delta_k || 0) >= 10.0) return true;
    return false;
  });
}

export function inspectSessionContext(db, sessionUid) {
  const row = db.prepare(`
    SELECT s.*, h.q_human
    FROM sessions s
    LEFT JOIN human_ratings h ON h.session_uid = s.session_uid
    WHERE s.session_uid = ?
  `).get(sessionUid);

  if (!row) {
    return { ok: false, error: `未找到会话: ${sessionUid}` };
  }

  const parentRow = row.parent_uid
    ? db.prepare('SELECT session_uid, display_name, title, planner_turns, max_ctx_k FROM sessions WHERE session_uid = ?').get(row.parent_uid)
    : null;
  const childRows = db.prepare(`
    SELECT session_uid, display_name, title, primary_model, planner_turns, current_ctx_k, max_ctx_k, weighted_cost_units
    FROM sessions
    WHERE parent_uid = ?
    ORDER BY weighted_cost_units DESC, planner_turns DESC
    LIMIT 30
  `).all(sessionUid);

  let parsed = {
    extractedCwd: '',
    userTextTokK: 0,
    fileMap: new Map(),
    trajectory: [],
    compactions: [],
    rawTimeline: [],
  };

  if (row.source_path && existsSync(row.source_path)) {
    try {
      if (row.platform === 'antigravity') {
        parsed = parseAntigravityContext(row.source_path, row.model_mult);
      } else if (row.platform === 'dsh') {
        parsed = parseDshContext(row.source_path, row.model_mult);
      } else if (row.platform === 'codex' || row.platform === 'claude-code') {
        parsed = parseCodexOrClaudeContext(row.source_path, row.platform, row.model_mult);
      }
    } catch {}
  }

  // 若原始日志不存在，回退使用 turn_samples 表还原轨迹曲线
  if (!parsed.trajectory.length) {
    const dbTurns = db.prepare('SELECT turn_idx, ctx_k, out_k, n_tools, step_cost_u FROM turn_samples WHERE session_uid = ? ORDER BY turn_idx ASC').all(sessionUid);
    let prev = 0;
    parsed.trajectory = dbTurns.map((t, i) => {
      const dk = i === 0 ? t.ctx_k : Number((t.ctx_k - prev).toFixed(2));
      prev = t.ctx_k;
      return {
        turn: t.turn_idx, ts: 0, ctx_k: t.ctx_k, delta_k: dk, out_k: t.out_k,
        cost_u: t.step_cost_u, tools_cnt: t.n_tools, is_post_compact: false, trigger: '采样缓存记录',
      };
    });
  }

  const traj = parsed.trajectory;
  const baseSystemK = traj.length ? Number(traj[0].ctx_k.toFixed(2)) : 0;
  const currentCtxK = traj.length ? Number(traj[traj.length - 1].ctx_k.toFixed(2)) : Number(row.current_ctx_k || row.max_ctx_k || 0);
  const maxCtxK = traj.length ? Math.max(Number(row.max_ctx_k || 0), ...traj.map((x) => x.ctx_k)) : Number(row.max_ctx_k || 0);
  const outTotalK = Number(((row.output_tokens || 0) / 1000.0).toFixed(2));
  const peakGrowthAboveBase = Math.max(0, maxCtxK - baseSystemK);
  const userK = Number(Math.min(peakGrowthAboveBase * 0.45 + 2.0, parsed.userTextTokK).toFixed(2));
  const filesAndToolsK = Number(Math.max(0, peakGrowthAboveBase - userK).toFixed(2));

  const workspaceFiles = [...parsed.fileMap.values()]
    .map((f) => ({
      path: f.path,
      short_name: f.short_name,
      ops: [...f.opsSet].join('/'),
      count: f.count,
      is_media: f.is_media,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 14);

  const ctxSpikes = traj
    .filter((t) => t.turn > 1 && t.delta_k >= 5.0)
    .sort((a, b) => b.delta_k - a.delta_k)
    .slice(0, 6)
    .map((t) => ({
      turn: t.turn,
      delta_k: t.delta_k,
      ctx_k: t.ctx_k,
      trigger: t.trigger || `第 ${t.turn} 轮工具返回注入`,
    }));

  const hasHuman = row.q_human !== null && row.q_human !== undefined;
  const qFinal = hasHuman ? Number(row.q_human) : Number(row.q_objective || 62.0);
  const qTier = classifyQualityTier(qFinal, hasHuman);
  const nowSec = Date.now() / 1000;
  const execMin = Math.max(0.15, Number(row.exec_time_min || 0.15));
  const subCostSum = childRows.reduce((a, c) => a + Number(c.weighted_cost_units || 0), 0);
  const totalTreeCost = Number((Number(row.weighted_cost_units || 0) + subCostSum).toFixed(3));
  const burnUh = Number((totalTreeCost / Math.max(0.02, execMin / 60.0)).toFixed(2));

  // 统计该对话（含全部派生子代理）内每个模型实际消耗的 Token 明细，保证总 Token 与分模型加和 100% 严丝合缝
  let modelRows = [];
  try {
    modelRows = db.prepare(`
      SELECT d.model_name, SUM(d.turns) AS turns,
             SUM(d.input_tokens) AS input_tokens,
             SUM(d.cache_read_tokens) AS cache_read_tokens,
             SUM(d.output_tokens) AS output_tokens,
             SUM(d.weighted_cost_u) AS cost_u
      FROM daily_token_usage d
      JOIN sessions s ON s.session_uid = d.session_uid
      WHERE s.session_uid = ? OR s.parent_uid = ?
      GROUP BY d.model_name
      ORDER BY (SUM(d.input_tokens) + SUM(d.cache_read_tokens) + SUM(d.output_tokens)) DESC
    `).all(sessionUid, sessionUid);
  } catch {}

  const treeTokAgg = db.prepare(`
    SELECT COALESCE(SUM(input_tokens), 0) AS in_tok,
           COALESCE(SUM(cache_read_tokens), 0) AS ca_tok,
           COALESCE(SUM(output_tokens), 0) AS out_tok,
           COALESCE(SUM(weighted_cost_units), 0) AS cost_u
    FROM sessions
    WHERE session_uid = ? OR parent_uid = ?
  `).get(sessionUid, sessionUid);

  const treeInputTokens = Number(treeTokAgg?.in_tok || row.input_tokens || 0);
  const treeCacheTokens = Number(treeTokAgg?.ca_tok || row.cache_read_tokens || 0);
  const treeOutputTokens = Number(treeTokAgg?.out_tok || row.output_tokens || 0);
  const totalSessTokens = treeInputTokens + treeCacheTokens + treeOutputTokens;

  // 下采样超长轨迹点（最多传 260 个点给前端 SVG，保留全部峰值与压缩拐点）
  let compactTraj = traj;
  if (traj.length > 260) {
    const stride = Math.ceil(traj.length / 220);
    compactTraj = traj.filter((pt, idx) => idx === 0 || idx === traj.length - 1 || pt.is_post_compact || Math.abs(pt.delta_k) >= 12 || idx % stride === 0);
  }

  return {
    ok: true,
    session: {
      session_uid: row.session_uid,
      display_name: row.display_name || row.title,
      title: row.title,
      platform: row.platform,
      session_role: row.session_role || 'execution',
      primary_model: row.primary_model,
      model_tier: row.model_tier,
      cwd: cleanPathDisplay(row.cwd || parsed.extractedCwd || row.project_key || ''),
      project_key: row.project_key || '',
      started_at: row.started_at,
      ended_at: row.ended_at,
      is_active: row.ended_at > 0 && (nowSec - row.ended_at) <= 900,
      seconds_ago: row.ended_at > 0 ? Math.max(0, Math.round(nowSec - row.ended_at)) : 0,
      user_turns: row.user_turns,
      planner_turns: row.planner_turns,
      tool_calls: row.tool_calls,
      file_edits: row.file_edits,
      compactions: Math.max(row.compactions || 0, parsed.compactions.length),
      cache_tax_share_pct: Number(((row.cache_tax_share || 0) * 100).toFixed(1)),
      base_ctx_k: baseSystemK,
      current_ctx_k: currentCtxK,
      mean_ctx_k: row.mean_ctx_k,
      max_ctx_k: Number(maxCtxK.toFixed(2)),
      input_tokens: treeInputTokens,
      cache_read_tokens: treeCacheTokens,
      output_tokens: treeOutputTokens,
      total_tokens: totalSessTokens,
      models_used: modelRows.map((m) => {
        const tot = Number(m.input_tokens || 0) + Number(m.cache_read_tokens || 0) + Number(m.output_tokens || 0);
        return {
          model_name: m.model_name,
          turns: Number(m.turns || 0),
          total_tokens: tot,
          share_pct: totalSessTokens > 0 ? Number(((tot * 100) / totalSessTokens).toFixed(1)) : 0,
          input_tokens: Number(m.input_tokens || 0),
          cache_read_tokens: Number(m.cache_read_tokens || 0),
          output_tokens: Number(m.output_tokens || 0),
          cost_u: Number(Number(m.cost_u || 0).toFixed(3)),
        };
      }),
      cost_u: totalTreeCost,
      burn_uh: burnUh,
      exec_min: execMin,
      Q_final: Number(qFinal.toFixed(1)),
      q_tier_code: qTier.code,
      q_tier_label: qTier.label,
      parent_session: parentRow ? {
        session_uid: parentRow.session_uid,
        display_name: parentRow.display_name || parentRow.title,
        turns: parentRow.planner_turns,
        max_ctx_k: parentRow.max_ctx_k,
      } : null,
      subagents: childRows.map((c) => ({
        session_uid: c.session_uid,
        display_name: c.display_name || c.title,
        model: c.primary_model,
        turns: c.planner_turns,
        current_ctx_k: c.current_ctx_k || c.max_ctx_k,
        max_ctx_k: c.max_ctx_k,
        cost_u: Number(Number(c.weighted_cost_units || 0).toFixed(3)),
      })),
    },
    composition: {
      base_system_k: baseSystemK,
      user_dialogue_k: userK,
      files_and_tools_k: filesAndToolsK,
      model_output_k: outTotalK,
    },
    hotspots: {
      workspace_files: workspaceFiles,
      ctx_spikes: ctxSpikes,
      compactions: parsed.compactions,
    },
    trajectory: compactTraj,
    timeline: compactTimelineForTransport(parsed.rawTimeline),
  };
}
