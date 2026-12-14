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

// 单个错误最多展示 5 条 ID：优先 traceId，无 traceId 才回退 request_id；标签独占一行
const MAX_IDS_PER_ERROR = 5;
const LINE_BREAK = '  \n';   // 钉钉 markdown 里单 \n 是软换行（会并成一行），行尾两个空格才是硬换行

function renderTraceLines(pairs = []) {
  const traceIds = pairs.map(pair => pair.traceId).filter(Boolean).slice(0, MAX_IDS_PER_ERROR);
  if (traceIds.length > 0) return ['traceId:', ...traceIds];

  const requestIds = pairs.map(pair => pair.requestId).filter(Boolean).slice(0, MAX_IDS_PER_ERROR);
  if (requestIds.length > 0) return ['request_id:', ...requestIds];

  return [];
}

// 每个模型三行：模型名 / 指标 / 错误码，下面再跟一组排查 ID
function renderModelLines(m) {
  const displayName = m.upstreamModels?.length
    ? `${m.upstreamModels.join('、')}（${m.name}）`
    : m.name;
  const lines = [
    `**【${m.typeLabel}】${displayName}**`,
    `失败 ${m.errors} / 总 ${m.total} 次 · 成功率 ${m.successRate}%（阈值 ${m.threshold}%）`,
  ];
  if (m.errorCode) lines.push(`错误码 ${m.errorCode}`);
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
    if (payload.models?.length > 0) subtitle.push(`${payload.models.length} 个模型异常`);
    blocks.push([`> ${subtitle.join(' · ')}`]);

    if (payload.volume) {
      blocks.push(['**平台总调用量异常**', `近 ${payload.lookbackMinutes} 分钟仅 ${payload.volume.calls} 次调用（阈值 ${payload.volume.threshold} 次）`]);
    }

    for (const m of payload.models ?? []) {
      blocks.push(renderModelLines(m));
    }

    // 任一模型成功率为 0 时，追加加粗提示并 @所有人（markdown 内嵌 <at> 不生效，靠消息体 at 字段触发）
    if (payload.models?.some(m => m.successRate === 0)) {
      atAll = true;
      blocks.push(['**模型成功率为0**', '@所有人']);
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
