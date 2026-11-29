import { randomUUID } from 'node:crypto';
import { generateImage } from './client.mjs';
import { safeError } from './config.mjs';

export function createGenerationJobs({ generate = generateImage, waitMs = 40000 } = {}) {
  const jobs = new Map();
  const pending = (jobId) => ({
    value: {
      generated: false,
      pending: true,
      jobId,
      message: '图片仍在生成，请使用 get_image_generation_result 查询同一任务；不要重复提交生成请求，也不要结束当前任务会话。',
    },
    isError: false,
  });

  return {
    async start(configuration, input) {
      for (const [id, job] of jobs) {
        if (job.outcome && Date.now() - job.createdAt > 24 * 60 * 60 * 1000) jobs.delete(id);
      }
      if (jobs.size >= 100) throw new Error('当前会话的图像任务过多，请在完成现有任务后启动新会话。');
      const jobId = randomUUID();
      const job = { createdAt: Date.now(), outcome: null };
      jobs.set(jobId, job);
      const completion = Promise.resolve().then(() => generate(configuration, input)).then(
        (value) => ({ value, isError: false }),
        (error) => ({ value: { generated: false, error: safeError(error, configuration) }, isError: true }),
      ).then((outcome) => {
        job.outcome = outcome;
        return outcome;
      });
      let timer;
      try {
        return await Promise.race([
          completion,
          new Promise((resolve) => { timer = setTimeout(() => resolve(pending(jobId)), waitMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },

    get(jobId) {
      if (typeof jobId !== 'string' || !jobs.has(jobId)) {
        return { value: { generated: false, error: '未找到该图像任务，请确认任务编号且仍在原会话中。' }, isError: true };
      }
      return jobs.get(jobId).outcome || pending(jobId);
    },
  };
}