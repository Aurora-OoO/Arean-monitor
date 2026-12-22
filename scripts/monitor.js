const BASE_URL = process.env.GLOBALCALL_BASE_URL;
const ADMIN_KEY = process.env.GLOBALCALL_ADMIN_KEY;

if (!BASE_URL || !ADMIN_KEY) {
  console.error('Missing required env: GLOBALCALL_BASE_URL, GLOBALCALL_ADMIN_KEY');
  process.exit(1);
}

const ROOT = BASE_URL.replace(/\/+$/, '');

// ─── 配置 ───────────────────────────────────────────
const LOOKBACK_MINUTES = 5;             // 回看最近 5 分钟的日志
const PAGE_SIZE = 100;                  // API 最大支持 100 条/页
const MAX_PAGES = 100;                  // 最多翻 100 页（10,000 条），防止异常时无限请求
const MIN_CALLS_FOR_ALERT = 10;         // 同一模型的 Chat、Agent 分别判断
const SUCCESS_THRESHOLD = 60;
const MIN_TOTAL_CALLS = 20;             // 5 分钟总调用量低于 20 报警
const REQUEST_TIMEOUT_MS = 15_000;
const MODEL_LOOKUP_TIMEOUT_MS = 4_000;

function exceedsErrorThreshold(stats, errors = stats.alertErrors) {
  return stats.total >= MIN_CALLS_FOR_ALERT && errors * 100 >= stats.total * (100 - SUCCESS_THRESHOLD);
}

function successPercent(successes, total) {
  const pct = 100 * successes / total;
  // 单个窗口最多一万条，边界处多保留一位，避免把少量成功或失败抹掉。
  return Number(pct.toFixed(pct < 0.1 || pct > 99.9 ? 2 : 1));
}

// 真名和匿名 ID 的对应关系只在同一运行器内传递，避免出现在 Actions 步骤日志中。
async function writeAlertSummary(text) {
  const fs = await import('node:fs');
  if (process.env.ALERT_SUMMARY_FILE) {
    fs.writeFileSync(process.env.ALERT_SUMMARY_FILE, text, { mode: 0o600 });
    return;
  }
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `alert_summary<<__ALERT_SUMMARY_EOF__\n${text}\n__ALERT_SUMMARY_EOF__\n`
  );
}

// ─── 构造查询时间范围 ───────────────────────────────
// 支持通过环境变量指定固定时间范围（调试用途）
const endTime = process.env.MONITOR_END_TIME ? new Date(process.env.MONITOR_END_TIME) : new Date();
const startTime = process.env.MONITOR_START_TIME ? new Date(process.env.MONITOR_START_TIME) : new Date(endTime.getTime() - LOOKBACK_MINUTES * 60 * 1000);

console.log(`Querying usage logs: ${startTime.toISOString()} ~ ${endTime.toISOString()}`);

// ─── 请求 ───────────────────────────────────────────
// ELB 证书域名与地址不匹配，需要跳过 TLS 校验
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

async function queryGlobalCall(path, params, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)) {
  const res = await fetch(`${ROOT}/api/v1/aignite/${path}?${new URLSearchParams(params)}`, {
    headers: {
      'X-Global-Call-Admin-Key': ADMIN_KEY,
      'Content-Type': 'application/json',
    },
    signal,
  });
  if (!res.ok) throw new Error(`API returned ${res.status} ${res.statusText}`);
  const data = await res.json();
  if (data.code !== 0 || data.success !== true) {
    throw new Error(`API 业务异常: code=${data.code}, message=${data.message}`);
  }
  return data.data;
}

function fetchPage(logType, pageNo, { from, to, modelName, signal }) {
  return queryGlobalCall('usage-logs/query', {
    startTime: from.toISOString(),
    endTime: to.toISOString(),
    ...(modelName ? { modelName } : {}),
    logType,
    pageNo: String(pageNo),
    pageSize: String(PAGE_SIZE),
  }, signal);
}

function modelName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return /^unknown$/i.test(name) ? '' : name;
}

function upstreamName(value) {
  const name = modelName(value);
  return /^model_/i.test(name) ? '' : name;
}

// 选路前失败没有上游名称。只为需要告警的匿名模型查配置，所有分页共用一个超时。
async function resolveMissingNames(models) {
  const missing = new Set(models.filter(m => /^model_/i.test(m.name) && !m.upstreamModels.length)
    .map(m => m.name));
  if (!missing.size) return;

  const keyword = missing.size === 1 ? [...missing][0] : 'model_';
  const signal = AbortSignal.timeout(MODEL_LOOKUP_TIMEOUT_MS);
  const resolved = new Map();
  try {
    for (let pageNo = 1; missing.size && pageNo <= MAX_PAGES; pageNo++) {
      const page = await queryGlobalCall('models/overview', { keyword, pageNo, pageSize: PAGE_SIZE }, signal);
      for (const model of page.records) {
        const alias = model.name ?? model.modelName;
        if (!missing.delete(alias)) continue;
        const bound = (model.channels ?? []).filter(c => c.relationStatus === 1);
        const active = bound.filter(c => c.channelStatus === 1);
        // 全部渠道停用时也能查到绑定关系。存在不同候选名时不猜测故障上游。
        const names = new Set((active.length ? active : bound)
          .map(c => upstreamName(c.upstreamModelName)).filter(Boolean));
        if (names.size === 1) resolved.set(alias, [...names]);
      }
      if (!page.records.length || pageNo * (page.pageSize || PAGE_SIZE) >= (page.total ?? 0)) break;
    }
  } catch {
    console.warn('模型名称查询失败，未解析的模型保留原始 ID');
  }
  for (const model of models) {
    if (!model.upstreamModels.length && resolved.has(model.name)) model.upstreamModels = resolved.get(model.name);
  }
}

async function fetchAllRecords(logType, range = { from: startTime, to: endTime }) {
  const records = [];
  let pageNo = 1;
  let fetched = 0;
  const seen = new Set();

  while (pageNo <= MAX_PAGES) {
    const data = await fetchPage(logType, pageNo, range);
    const pageRecords = data.records ?? [];
    fetched += pageRecords.length;

    // 两种日志独立分页。同一 trace 可能包含不同的重试调用，不能按 trace 合并。
    for (const log of pageRecords) {
      if (!log.logType) log.logType = logType;
      const id = String(log.callId || log.call_id || log.callID || '').trim();
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      records.push(log);
    }

    const hasMore = data.hasMore ?? (data.total != null ? fetched < data.total : pageRecords.length === PAGE_SIZE);
    if (!hasMore && !data.truncated && !data.scanLimitReached) break;
    if (!hasMore || !pageRecords.length || pageNo === MAX_PAGES) throw new Error(`${logType} 日志未取全`);
    pageNo++;
  }

  return { records, pages: pageNo };
}

const logTypes = ['MODEL_CALL', 'TASK_SETTLEMENT'];
const records = [];
try {
  for (const type of logTypes) {
    const result = await fetchAllRecords(type);
    records.push(...result.records);
    console.log(`${type}: 去重后 ${result.records.length} 条（${result.pages} 页）`);
  }
} catch (err) {
  console.error(`[API ERROR] 查询失败: ${err.message}`);
  await writeAlertSummary(`监控接口异常告警：无法查询 Global Call 使用日志，${err.message}`);
  process.exit(1);
}

// 客户端名代表调用方，同一中继渠道可以同时承载 Chat 和 Agent。
function callerType(log) {
  const caller = (log.callerClientName || '').trim();
  if (/^arena-agent(?:[:_-]|$)/i.test(caller)) return 'Agent';
  if (/^arena-(?:client|chat)(?:[:_-]|$)/i.test(caller)) return 'Chat';
  return '其他';
}

function classifyFailure(log) {
  const code = String(log.errorCode || '').split(': ', 1)[0].trim();
  const category = String(log.errorCategory || '').trim();
  // PRE_SEND 在选路前被拒绝时没有 upstreamStatus，例如请求体过大返回的 HTTP_413。
  const httpCode = Number(/^HTTP_(\d{3})$/i.exec(code)?.[1]);
  const status = Number(log.upstreamStatus) || httpCode || Number(log.statusCode);
  const refusal = /^refusal$/i.test(code) || /^refusal$/i.test(category);
  const limited = status === 429 || httpCode === 429;
  const clientError = !limited && (status >= 400 && status < 500 || category === 'BAD_REQUEST');
  const label = refusal ? 'refusal' : code || (status >= 400 ? `HTTP_${status}` : category || '未返回错误码');
  return {
    code: label.replace(/[\r\n]/g, ' ').slice(0, 50),
    limited,
    refusal,
    actionable: !refusal && !clientError,
  };
}

function collectStats(logs) {
  const statsByKey = new Map();
  const unassigned = new Map();
  for (const log of logs) {
    if (log.status === 'EXPIRED') continue;
    const name = modelName(log.modelName) || modelName(log.requestedModelName) || upstreamName(log.upstreamModel);
    const { logType } = log;
    const source = callerType(log);
    const failure = classifyFailure(log);
    const success = ['SUCCESS', 'SUCCEEDED'].includes(log.status) && log.rejected !== true && !failure.refusal;
    if (!name && !success) {
      unassigned.set(failure.code, (unassigned.get(failure.code) || 0) + 1);
      if (!failure.actionable) continue;
    }
    const key = JSON.stringify([logType, name, source]);
    if (!statsByKey.has(key)) {
      statsByKey.set(key, {
        key, name, logType, source, total: 0, successes: 0, alertErrors: 0, limited: 0,
        upstreams: new Set(), failedUpstreams: new Set(), errorCounts: new Map(), tracePairs: [],
        canFilterByName: true,
      });
    }
    const stats = statsByKey.get(key);
    stats.total++;
    if (log.modelName !== name) stats.canFilterByName = false;
    const upstream = upstreamName(log.upstreamModel);
    if (/^model_/i.test(name) && upstream) {
      stats.upstreams.add(upstream);
      if (!success) stats.failedUpstreams.add(upstream);
    }
    if (success) {
      stats.successes++;
      continue;
    }
    stats.errorCounts.set(failure.code, (stats.errorCounts.get(failure.code) || 0) + 1);
    if (!failure.actionable) continue;
    stats.alertErrors++;
    if (failure.limited) stats.limited++;
    if (stats.tracePairs.length >= 5) continue;
    const traceId = findTraceId(log);
    const requestId = findUpstreamRequestId(log);
    const callId = log.callId || log.call_id || log.callID;
    const id = traceId || requestId || callId;
    if (id && !stats.tracePairs.some(pair => (pair.traceId || pair.requestId || pair.callId) === id)) {
      stats.tracePairs.push({ traceId, requestId, callId });
    }
  }
  if (unassigned.size) console.log('未识别模型的失败记录', Object.fromEntries(unassigned));
  return statsByKey;
}

function findTraceId(log) {
  const candidates = ['traceId', 'trace_id', 'traceID'];
  for (const key of candidates) {
    if (log[key]) return String(log[key]);
  }
  return null;
}

// 查找上游 request_id：优先取日志字段，其次从 errorMessage 中解析
function findUpstreamRequestId(log) {
  const fieldCandidates = ['upstreamRequestId', 'requestId', 'request_id', 'upstreamRequestID'];
  for (const key of fieldCandidates) {
    if (log[key]) return String(log[key]);
  }

  const errorMessage = log.errorMessage;
  if (!errorMessage) return null;
  const patterns = [
    /request\s*id[:\s]+([a-zA-Z0-9_-]+)/i,
    /request-id[:\s]+([a-zA-Z0-9_-]+)/i,
    /requestId[:\s]+([a-zA-Z0-9_-]+)/i,
  ];
  for (const pattern of patterns) {
    const match = String(errorMessage).match(pattern);
    if (match) return match[1];
  }
  return null;
}

// 429 是触发阈值的决定因素时才回查，避免延迟独立的超时、5xx 及全部失败告警。
function needsPrevious(stats) {
  return exceedsErrorThreshold(stats) && stats.alertErrors < stats.total &&
    !exceedsErrorThreshold(stats, stats.alertErrors - stats.limited);
}

async function loadPrevious(candidates, previous) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  for (const type of logTypes) {
    const pending = candidates.filter(s => s.logType === type);
    if (!pending.length) continue;
    const name = pending[0].name;
    // GC 时间范围为左闭右开。每种日志最多回查一个窗口，单模型时只取该模型。
    const { records } = await fetchAllRecords(type, {
      from: new Date(startTime.getTime() - LOOKBACK_MINUTES * 60_000),
      to: startTime,
      modelName: pending.every(s => s.canFilterByName && s.name === name) ? name : undefined,
      signal,
    });
    for (const [key, stats] of collectStats(records)) previous.set(key, stats);
  }
}

function alertReason(stats, previous) {
  if (!exceedsErrorThreshold(stats)) return '';
  if (stats.alertErrors === stats.total) return '全部失败';
  if (!needsPrevious(stats)) return '调用异常';
  if (!previous || !(needsPrevious(previous) || exceedsErrorThreshold(previous, previous.limited))) return '';
  return '连续两个窗口限流';
}

function summarize(stats, previous) {
  const reason = alertReason(stats, previous);
  const successRate = successPercent(stats.successes, stats.total);
  const errors = stats.total - stats.successes;
  const errorCounts = [...stats.errorCounts].sort((a, b) => b[1] - a[1]);
  const note = stats.total < MIN_CALLS_FOR_ALERT ? '样本不足' : needsPrevious(stats) ? '限流待确认' : '未触发';
  const state = reason || note;
  // 运行日志只输出原始名称。别名与真名的对应关系只进入私有告警文件。
  console.log(`[${state}] ${stats.logType} ${stats.name || '未识别模型'} ${stats.source} ` +
    `${stats.successes}/${stats.total} 成功，调用成功率 ${successRate}%`, Object.fromEntries(errorCounts));
  return {
    name: stats.name, logType: stats.logType, source: stats.source,
    upstreamModels: [...(reason ? stats.failedUpstreams : stats.upstreams)],
    total: stats.total, errors, successRate, alertErrors: stats.alertErrors, errorCounts,
    state, triggered: Boolean(reason), tracePairs: reason ? stats.tracePairs : [],
  };
}

// 先独立判定，再合并通知。小流量或健康的另一端只提供上下文，不影响告警或全员提醒。
function groupAlerts(rows) {
  const groups = new Map();
  for (const row of rows) {
    const name = row.upstreamModels.length === 1 ? row.upstreamModels[0] : row.name;
    const key = JSON.stringify([row.logType, name]);
    if (!groups.has(key)) {
      const typeLabel = row.logType === 'TASK_SETTLEMENT' ? '生图模型' : '问答模型';
      groups.set(key, { name, typeLabel, rows: [] });
    }
    groups.get(key).rows.push(row);
  }
  const alerts = [...groups.values()].filter(group => group.rows.some(row => row.triggered));
  for (const group of alerts) group.rows.sort((a, b) => Number(b.triggered) - Number(a.triggered));
  return alerts;
}

const current = [...collectStats(records).values()];
const previous = new Map();
let warning;
const pending = current.filter(needsPrevious);
if (pending.length) {
  try {
    await loadPrevious(pending, previous);
  } catch (err) {
    warning = '上一窗口日志查询失败，未确认持续限流';
    console.error(`[API ERROR] ${warning}：${err.message}`);
  }
}
const rows = current.map(stats => summarize(stats, previous.get(stats.key)));
await resolveMissingNames(rows.filter(row => row.triggered));
const models = groupAlerts(rows);
// 已过期任务和未解析出模型的请求仍计入本窗口的平台调用量。
const volume = records.length < MIN_TOTAL_CALLS ? { calls: records.length, threshold: MIN_TOTAL_CALLS } : null;
if (models.length || volume || warning) {
  await writeAlertSummary(JSON.stringify({
    lookbackMinutes: LOOKBACK_MINUTES, threshold: SUCCESS_THRESHOLD, volume, models, warning,
  }));
  process.exit(1);
}
console.log(`[PASS] 未触发告警，近 ${LOOKBACK_MINUTES} 分钟共 ${records.length} 次调用。`);
