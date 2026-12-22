// Node 22，直接运行 node --test scripts/monitor.test.js。两个脚本均不接触外网。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const mock = `
  import { readFileSync } from 'node:fs';
  const { current, previous, overview } = JSON.parse(readFileSync(0, 'utf8'));
  globalThis.fetch = async url => {
    const { pathname, searchParams: q } = new URL(url);
    const page = Number(q.get('pageNo'));
    const size = Number(q.get('pageSize'));
    let rows;
    if (pathname.endsWith('/models/overview')) {
      rows = overview;
    } else {
      const range = q.get('startTime') + '/' + q.get('endTime');
      console.log('FETCH', range, q.get('logType'), page);
      if (range === '2026-12-22T11:40:30.000Z/2026-12-22T11:45:30.000Z') rows = current;
      else if (range === '2026-12-22T11:35:30.000Z/2026-12-22T11:40:30.000Z') rows = previous;
      else throw Error('unexpected range ' + range);
      if (!rows) throw Error('query unavailable');
      rows = rows.filter(r => (r.logType || 'MODEL_CALL') === q.get('logType') &&
        (!q.has('modelName') || q.get('modelName') === r.modelName));
    }
    return Response.json({ code: 0, success: true, data: {
      total: rows.length, hasMore: page * size < rows.length, records: rows.slice((page-1)*size, page*size),
    } });
  };
  await import('./monitor.js');
`;

function replay(current, previous = [], overview = []) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const file = join(dir, 'alert.json');
  const env = {
    GLOBALCALL_BASE_URL: 'https://monitor.invalid', GLOBALCALL_ADMIN_KEY: 'test-only',
    ALERT_SUMMARY_FILE: file, MONITOR_END_TIME: '2026-12-22T11:45:30Z',
    DINGTALK_DRY_RUN: '1', NODE_NO_WARNINGS: '1',
  };
  const options = { cwd: import.meta.dirname, env, encoding: 'utf8' };
  try {
    const input = JSON.stringify({ current, previous, overview });
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', mock], { ...options, input });
    assert.equal(run.status, existsSync(file) ? 1 : 0, run.stderr);
    if (!existsSync(file)) return { log: run.stdout, text: '' };
    const payload = JSON.parse(readFileSync(file, 'utf8'));
    const notice = spawnSync(process.execPath, ['notify.js'], options);
    assert.equal(notice.status, 0, notice.stderr);
    return { log: run.stdout, text: notice.stdout, ...payload };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let n = 0;
const agent = { modelName: 'model_example', upstreamModel: 'kimi-k3.2-flash', callerClientName: 'arena-agent:prod:test' };
const chat = { modelName: 'kimi-k3.2-flash', callerClientName: 'arena-client' };
const limited = { errorCode: 'HTTP_429', upstreamStatus: 429 };
const timeout = { errorCode: 'UPSTREAM_TIMEOUT' };
const refusal = { errorCode: 'refusal', upstreamStatus: 200, errorCategory: 'CONTENT_SAFETY' };
function calls(count, fields, error) {
  return Array.from({ length: count }, () => ({
    callId: String(++n), traceId: 'trace-' + n, status: error ? 'FAILED' : 'SUCCESS', ...fields, ...error,
  }));
}
const filler = calls(20, { modelName: 'healthy' });

test('连续两个窗口触发限流，合并真名和别名，Chat 只展示，不改变 Agent 成功率', () => {
  const result = replay([
    ...calls(101, agent), ...calls(82, agent, limited), ...calls(1, agent, { errorCode: 'DOWNSTREAM_DISCONNECT' }),
    ...calls(2, chat), ...calls(3, chat, limited),
  ], [...calls(94, agent), ...calls(95, agent, limited)]);
  assert.equal(result.models.length, 1);
  assert.equal(result.text.match(/kimi-k3\.2-flash/g).length, 1);
  assert.match(result.text, /Agent.*连续两个窗口限流.*54\.9%（101\/184）/);
  assert.match(result.text, /Chat.*样本不足.*40%（2\/5）/);
  assert.match(result.text, /HTTP_429 × 82，DOWNSTREAM_DISCONNECT × 1/);
  assert.doesNotMatch(result.text, /@所有人/);
});

test('单窗口 429、前窗样本不足、前窗只有其他错误或另一端异常均不发群', () => {
  const current = [...calls(4, agent, limited), ...calls(6, agent), ...filler];
  for (const previous of [[], calls(9, agent, limited), calls(10, agent, timeout),
    [...calls(9, agent, timeout), ...calls(1, agent, limited)],
    calls(10, { ...agent, callerClientName: chat.callerClientName }, limited)]) {
    const res = replay(current, previous);
    assert.match(res.log, /限流待确认/);
    assert.equal(res.text, '');
  }
});

test('10 次全部限流立即提醒，9 次全失败不独立触发或 @所有人', () => {
  const res = replay([...calls(10, agent, limited), ...calls(9, chat, timeout), ...filler]);
  assert.match(res.text, /@所有人/);
  assert.doesNotMatch(res.log, /11:35:30/);
  assert.equal(replay([...calls(9, chat, timeout), ...filler]).text, '');
});

test('拒答和非 429 的上游 4xx 计入实际失败，单独不触发', () => {
  const refusalOnly = replay([...calls(17, agent, refusal), ...filler]);
  assert.equal(refusalOnly.text, '');
  assert.match(refusalOnly.log, /refusal.*17/);
  const res = replay([...calls(4, chat, timeout), ...calls(2, chat, refusal), ...calls(1, chat, limited),
    ...calls(1, chat, { upstreamStatus: 403 }), ...calls(2, chat), ...calls(9, agent, timeout), ...filler]);
  assert.doesNotMatch(res.log, /11:35:30/);
  assert.match(res.text, /20%（2\/10）/);
  assert.match(res.text, /拒答 refusal × 2/);
  assert.match(res.text, /HTTP_403 × 1/);
  assert.doesNotMatch(res.text, /@所有人/);
});

test('模型名缺失的 PRE_SEND 413 和 400 只记请求错误，不产生虚构模型', () => {
  const bad = { failureStage: 'PRE_SEND', errorCategory: 'BAD_REQUEST' };
  const res = replay([...calls(11, bad, { errorCode: 'HTTP_413', statusCode: '413' }),
    ...calls(1, bad, { statusCode: '400' }), ...filler]);
  assert.match(res.log, /HTTP_413.*11.*HTTP_400.*1/);
  assert.equal(res.text, '');
});

test('跨页按 callId 去重，保留同 trace 的不同调用和缺失 callId 的记录，展示 ID 去重', () => {
  const failed = calls(8, { ...agent, traceId: 'shared' }, timeout);
  const res = replay([...failed, ...calls(92, { modelName: 'other' }), failed[0],
    ...calls(2, { ...agent, callId: null }, timeout), ...calls(10, { ...chat, traceId: 'shared' }, timeout)]);
  assert.deepEqual(res.models[0].rows.map(r => r.total), [10, 10]);
  assert.equal(res.text.match(/shared/g).length, 1);
  assert.equal(res.text.match(/trace-\d+/g).length, 2);
});

test('平台流量仅统计当前窗口，日志类型独立去重，过期任务不参与模型判定', () => {
  const rows = calls(10, agent, limited);
  const tasks = rows.slice(1).map(r => ({ ...r, logType: 'TASK_SETTLEMENT', status: 'EXPIRED' }));
  const res = replay([...rows, ...tasks, rows[0]]);
  assert.equal(res.volume.calls, 19);
  assert.equal(res.models.length, 1);
  assert.equal(replay([]).volume.calls, 0);
});

test('只有唯一上游映射才合并，查询回退保留匿名告警，映射不输出到 Actions', () => {
  const rows = [...calls(10, { ...agent, upstreamModel: null }, timeout), ...filler];
  const channel = { channelStatus: 1, relationStatus: 1, upstreamModelName: 'private-name' };
  const result = replay(rows, [], [{ name: agent.modelName, channels: [channel] }]);
  assert.match(result.text, /private-name/);
  assert.doesNotMatch(result.log, /private-name/);
  const other = { ...channel, upstreamModelName: 'second-name' };
  const ambiguous = replay(rows, [], [{ name: agent.modelName, channels: [channel, other] }]);
  assert.match(ambiguous.text, /model_example/);
  assert.doesNotMatch(ambiguous.text, /private-name|second-name/);
});

test('上一窗口不可用时明确说明，其他模型的即时告警仍可发送', () => {
  const result = replay([...calls(4, agent, limited), ...calls(6, agent), ...calls(10, chat, timeout)], null);
  assert.match(result.text, /上一窗口日志查询失败/);
  assert.doesNotMatch(result.text, /连续两个窗口限流/);
  assert.match(result.text, /UPSTREAM_TIMEOUT × 10/);
});

test('多个限流模型共用前窗，仅持续的模型触发，前窗调用不计入当前流量', () => {
  const second = { ...chat, modelName: 'another' };
  const current = [...calls(6, second), ...calls(4, second, limited),
    ...calls(6, agent), ...calls(4, agent, { errorCode: 'HTTP_429' })];
  const result = replay(current, [...calls(4, agent, limited), ...calls(6, agent), ...calls(10, second)]);
  assert.equal(result.log.match(/11:35:30/g).length, 1);
  assert.match(result.text, /连续两个窗口限流/);
  assert.doesNotMatch(result.text, /another/);
  assert.equal(result.volume, null);
});

test('缺少模型名称时优先取请求模型，有真实故障但无法识别模型时告警标记为网关异常', () => {
  const res = replay([...calls(10, { modelName: 'unknown' }, { errorCode: 'HTTP_500' }),
    ...calls(10, { requestedModelName: 'requested' }, timeout)]);
  assert.match(res.text, /1 个模型异常.*网关异常/);
  assert.match(res.text, /【问答模型】requested/);
  assert.doesNotMatch(res.text, /unknown/i);
});

test('成功的备用上游不被标成失败。多个失败上游保留独立别名', () => {
  const other = { ...agent, upstreamModel: 'other' };
  const res = replay([...calls(4, agent, timeout), ...calls(6, other), ...filler]);
  assert.doesNotMatch(res.text, /other/);
  assert.match(res.text, /kimi-k3.2-flash/);
  const multi = replay([...calls(5, agent, timeout), ...calls(5, other, timeout), ...filler]);
  assert.match(multi.text, /【问答模型】model_example/);
  assert.match(multi.text, /失败上游 kimi-k3.2-flash、other/);
});
