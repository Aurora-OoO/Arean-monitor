import { existsSync, readFileSync } from 'node:fs';

const WEBHOOK_URL = process.env.DINGTALK_WEBHOOK_URL;
const ADMIN_URL = process.env.GLOBALCALL_BASE_URL || '';
const summaryFile = process.env.ALERT_SUMMARY_FILE;
const ALERT_SUMMARY = summaryFile && existsSync(summaryFile)
  ? readFileSync(summaryFile, 'utf8')
  : process.env.ALERT_SUMMARY || '';

const DRY_RUN = process.env.DINGTALK_DRY_RUN === '1';

if (!WEBHOOK_URL && !DRY_RUN) {
  console.error('Missing required env: DINGTALK_WEBHOOK_URL');
  process.exit(1);
}

// monitor.js 输出的结构化摘要；解析失败时按旧版纯文本兜底
function parseSummary(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && ('models' in parsed || 'volume' in parsed)) {
      return parsed;
    }
  } catch {
    // 非 JSON：接口异常等单行告警
  }
  return null;
}

const MAX_IDS_PER_MODEL = 5;
const LINE_BREAK = '  \n';

function renderTraceLines(pairs = []) {
  for (const [key, label] of [['traceId', 'traceId'], ['requestId', 'request_id'], ['callId', 'callId']]) {
    const ids = [...new Set(pairs.map(pair => pair[key]).filter(Boolean))];
    if (ids.length) return [`${label}:`, ...ids.slice(0, MAX_IDS_PER_MODEL)];
  }
  return [];
}

function renderGroup(group) {
  const title = group.name ? `【${group.typeLabel}】${group.name}` : '【网关】未识别模型的请求';
  const lines = [`**${title}**`];
  for (const row of group.rows) {
    const alias = row.name && row.name !== group.name ? `（${row.name}）` : '';
    const source = row.source === '其他' && !alias && group.rows.length === 1 ? '' : `${row.source}${alias} · `;
    const status = row.triggered ? `**${row.state}**` : row.state;
    lines.push(`${source}${status} · 调用成功率 ${row.successRate}%（${row.total - row.errors}/${row.total}）`);
    if (row.triggered && row.upstreamModels.length > 1) {
      lines.push(`失败上游 ${row.upstreamModels.join('、')}`);
    }
    if (row.errorCounts.length) {
      const codes = row.errorCounts.map(([code, count]) => `${code === 'refusal' ? '拒答 refusal' : code} × ${count}`);
      lines.push(`失败 ${row.errors} 次 · ${codes.join('，')}`);
    }
  }
  lines.push(...renderTraceLines(group.rows.flatMap(row => row.tracePairs)));
  return lines;
}

// 兼容旧版摘要中的单个错误码。
function renderModelLines(m) {
  const displayName = m.upstreamModels?.length
    ? `${m.upstreamModels.join('、')}（${m.name}）`
    : m.name;
  const lines = [
    `**【${m.typeLabel}】${displayName}**`,
    `失败 ${m.errors} / 总 ${m.total} 次 · 成功率 ${m.successRate}%（阈值 ${m.threshold}%）`,
  ];
  if (m.errorCounts?.length) {
    for (const [code, count] of m.errorCounts) lines.push(`- ${code} × ${count}`);
  } else if (m.errorCode) {
    lines.push(`错误码 ${m.errorCode}`);
  }
  lines.push(...renderTraceLines(m.tracePairs));
  return lines;
}

function renderMessage() {
  const blocks = [['### ⚠️ Global Call 监控告警']];
  const payload = parseSummary(ALERT_SUMMARY);
  let atAll = false;

  if (payload) {
    const subtitle = [`近 ${payload.lookbackMinutes} 分钟`];
    if (payload.volume) subtitle.push('总调用量偏低');
    const groups = payload.models ?? [];
    const modelCount = groups.filter(group => group.name).length;
    if (modelCount) subtitle.push(`${modelCount} 个模型异常`);
    if (groups.some(group => !group.name)) subtitle.push('网关异常');
    if (groups.length && payload.threshold != null) subtitle.push(`告警类错误占比 ≥ ${100 - payload.threshold}%`);
    blocks.push([`> ${subtitle.join(' · ')}`]);
    if (payload.warning) blocks.push([payload.warning]);

    if (payload.volume) {
      blocks.push(['**平台总调用量异常**', `近 ${payload.lookbackMinutes} 分钟仅 ${payload.volume.calls} 次调用（阈值 ${payload.volume.threshold} 次）`]);
    }

    for (const m of groups) {
      blocks.push(m.rows ? renderGroup(m) : renderModelLines(m));
    }

    // 保持原有全员提醒范围：每一次请求都命中告警失败条件才 @所有人。
    if (groups.some(m => m.rows
      ? m.rows.some(row => row.triggered && row.alertErrors === row.total)
      : m.alertErrors == null ? m.successRate === 0 : m.alertErrors === m.total)) {
      atAll = true;
      blocks.push(['**有一组调用全部失败**', '@所有人']);
    }
  } else {
    const fallback = ALERT_SUMMARY || `监控脚本执行失败告警：无法查询 Global Call 使用日志（API 异常或请求超时）`;
    blocks.push(fallback.split('|').map(s => s.trim()));
  }

  if (ADMIN_URL) {
    blocks.push([`[查看日志](${ADMIN_URL})`]);
  }
  return { text: blocks.map(lines => lines.join(LINE_BREAK)).join('\n\n'), atAll };
}

const { text, atAll } = renderMessage();

if (DRY_RUN) {
  console.log('--- DingTalk markdown (dry run) ---');
  console.log(text);
  process.exit(0);
}

const payload = {
  msgtype: 'markdown',
  markdown: {
    title: 'Global Call 监控告警',
    text,
  },
  // @所有人 必须走 at 字段（isAtAll: true），markdown 文本里的 <at> 标签钉钉不渲染
  ...(atAll ? { at: { isAtAll: true } } : {}),
};

console.log('Sending DingTalk alert ...');

const res = await fetch(WEBHOOK_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

const body = await res.text();
console.log(`DingTalk response: ${res.status} ${body}`);

if (!res.ok) {
  console.error('Failed to send DingTalk alert.');
  process.exit(1);
}

console.log('Alert sent successfully.');
