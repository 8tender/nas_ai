import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMZkAAAAASUVORK5CYII=', 'base64');
const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url));

test('MCP 握手、工具发现和真实调用链可用，错误不会被误报为生成成功', { timeout: 20000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cline-image-mcp-'));
  const api = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id: 'gpt-image-2.5-flare' }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.prompt === '权限失败测试') {
      response.statusCode = 403;
      response.end(JSON.stringify({ error: { message: 'Image generation is not enabled for this group' } }));
      return;
    }
    response.end(JSON.stringify({ data: [{ b64_json: image.toString('base64') }] }));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const settingsPath = join(directory, 'settings.json');
  await writeFile(settingsPath, JSON.stringify({ baseUrl: `http://127.0.0.1:${api.address().port}/v1`, apiKey: 'local-test-only' }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      IMAGE_GEN_SETTINGS_PATH: settingsPath,
      IMAGE_GEN_PROVIDERS_PATH: join(directory, 'providers.json'),
      IMAGE_GEN_OUTPUT_DIR: join(directory, 'images'),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'image-tool-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise((resolve) => api.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name), ['get_image_generation_status', 'generate_image', 'get_image_generation_result']);
  const status = await client.callTool({ name: 'get_image_generation_status', arguments: {} });
  assert.equal(JSON.parse(status.content[0].text).modelListed, true);
  const generated = await client.callTool({ name: 'generate_image', arguments: { prompt: '写实山间日落' } });
  const result = JSON.parse(generated.content[0].text);
  assert.equal(result.generated, true);
  assert.deepEqual(await readFile(result.path), image);
  const rejected = await client.callTool({ name: 'generate_image', arguments: { prompt: '权限失败测试' } });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0].text).generated, false);
  assert.match(rejected.content[0].text, /未开通图像生成权限/);
});

test('安装器保留其他服务并可重复执行，不会把密钥写入 MCP 配置', { timeout: 20000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cline-image-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'mcp.json');
  const original = { mcpServers: { existing: { command: 'existing-tool', args: ['--existing'] } }, extraSetting: true };
  await writeFile(path, JSON.stringify(original));
  const installer = fileURLToPath(new URL('./install.mjs', import.meta.url));
  const run = () => new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, [installer], {
      env: { ...globalThis.process.env, CLINE_MCP_SETTINGS_PATH: path, IMAGE_GEN_API_KEY: '不应写入配置的测试密钥' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = '';
    process.stderr.on('data', (chunk) => { errors += chunk; });
    process.on('error', reject);
    process.on('close', (code) => code === 0 ? resolve() : reject(new Error(errors)));
  });
  await run();
  const first = await readFile(path, 'utf8');
  const installed = JSON.parse(first);
  assert.deepEqual(installed.mcpServers.existing, original.mcpServers.existing);
  assert.equal(installed.extraSetting, true);
  assert.equal(installed.mcpServers['image-generation'].disabled, false);
  assert.ok(!first.includes('不应写入配置的测试密钥'));
  await run();
  assert.equal(await readFile(path, 'utf8'), first);
});