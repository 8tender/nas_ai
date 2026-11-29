import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { checkStatus } from './client.mjs';
import { loadConfiguration, safeError } from './config.mjs';
import { createGenerationJobs } from './jobs.mjs';

const tools = [
  {
    name: 'get_image_generation_status',
    description: '检查图像生成接口、模型和权限状态。probe=true 使用空提示词检查访问权限，不生成图片。',
    inputSchema: {
      type: 'object',
      properties: { probe: { type: 'boolean', default: false } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'generate_image',
    description: '根据文字描述调用真实图像生成 API，生成一张图片并返回保存路径和可用的预览链接。较慢时返回 pending 和 jobId，使用 get_image_generation_result 查询，切勿重复提交。需要接口已开通生图权限。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 32000, description: '图片内容、风格、构图和光线。写实风景应明确要求摄影质感。' },
        size: { type: 'string', enum: ['auto', '1024x1024', '1536x1024', '1024x1536'], default: '1536x1024' },
        quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'auto' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'get_image_generation_result',
    description: '查询当前会话中已提交的图像任务，不创建新的生成请求。pending=true 时继续查询同一个 jobId，完成后返回图片路径和预览链接。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string', description: 'generate_image 返回的任务编号。' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function textResult(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

if (process.argv.includes('--status')) {
  let configuration;
  try {
    configuration = await loadConfiguration();
    console.log(JSON.stringify(await checkStatus(configuration, { probe: process.argv.includes('--probe') }), null, 2));
  } catch (error) {
    console.error(safeError(error, configuration));
    process.exitCode = 1;
  }
} else {
  const server = new Server({ name: 'image-generation', version: '1.0.0' }, { capabilities: { tools: {} } });
  const jobs = createGenerationJobs();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let configuration;
    try {
      const args = request.params.arguments || {};
      if (request.params.name === 'get_image_generation_result') {
        const result = jobs.get(args.jobId);
        return textResult(result.value, result.isError);
      }
      configuration = await loadConfiguration();
      if (request.params.name === 'get_image_generation_status') {
        if ('probe' in args && typeof args.probe !== 'boolean') throw new Error('probe 必须是布尔值。');
        return textResult(await checkStatus(configuration, { probe: args.probe === true }));
      }
      if (request.params.name === 'generate_image') {
        const result = await jobs.start(configuration, args);
        return textResult(result.value, result.isError);
      }
      throw new Error('未知的图像工具名称。');
    } catch (error) {
      return textResult({ generated: false, error: safeError(error, configuration) }, true);
    }
  });
  await server.connect(new StdioServerTransport());
}