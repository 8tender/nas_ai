import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationJobs } from './jobs.mjs';

test('生成较慢时返回可查询的任务编号，重复查询不会重复调用接口', async () => {
  let complete;
  let calls = 0;
  const jobs = createGenerationJobs({
    waitMs: 5,
    generate: () => {
      calls += 1;
      return new Promise((resolve) => { complete = resolve; });
    },
  });
  const started = await jobs.start({}, { prompt: '写实山间日落' });
  assert.equal(started.value.pending, true);
  assert.equal(started.isError, false);
  assert.equal(jobs.get(started.value.jobId).value.pending, true);
  complete({ generated: true, path: '/tmp/本地模拟图片.png' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jobs.get(started.value.jobId).value.generated, true);
  assert.equal(jobs.get(started.value.jobId).value.path, '/tmp/本地模拟图片.png');
  assert.equal(calls, 1);
});

test('异步任务的接口错误经过脱敏且不会被标记为成功', async () => {
  const jobs = createGenerationJobs({ generate: async () => { throw new Error('拒绝 local-secret'); } });
  const result = await jobs.start({ apiKey: 'local-secret' }, { prompt: '测试' });
  assert.equal(result.isError, true);
  assert.equal(result.value.generated, false);
  assert.ok(!result.value.error.includes('local-secret'));
  assert.equal(jobs.get('不存在的任务').isError, true);
});