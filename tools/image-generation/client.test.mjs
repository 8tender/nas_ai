import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkStatus, generateImage } from './client.mjs';
import { loadConfiguration, safeError } from './config.mjs';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMZkAAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cline-image-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    apiKey: 'local-test-key-only',
    baseUrl: 'https://image-test.invalid/v1',
    headers: {},
    model: 'gpt-image-2.5-flare',
    providerId: 'openai-native',
    outputDirectory: join(directory, 'output'),
    publicDirectory: join(directory, 'public'),
    publicPrefix: '/task-images/generated',
    timeoutMs: 1000,
    directory,
  };
}

test('生成图片时传递描述和尺寸，并保存可访问的相同图片', async (t) => {
  const configuration = await fixture(t);
  let calls = 0;
  const result = await generateImage(configuration, { prompt: '写实山间日落', size: '1536x1024', quality: 'high' }, {
    fetchImplementation: async (url, options) => {
      calls += 1;
      assert.equal(url, configuration.baseUrl + '/images/generations');
      assert.equal(options.headers.get('authorization'), `Bearer ${configuration.apiKey}`);
      assert.deepEqual(JSON.parse(options.body), { model: configuration.model, prompt: '写实山间日落', size: '1536x1024', quality: 'high', n: 1 });
      return Response.json({ data: [{ b64_json: image.toString('base64') }] });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.generated, true);
  assert.equal(result.mimeType, 'image/png');
  assert.deepEqual(await readFile(result.path), image);
  assert.deepEqual(await readFile(join(configuration.publicDirectory, result.previewUrl.split('/').at(-1))), image);
});

test('服务拒绝生图权限时不保存假图片、不重试，并给出可操作原因', async (t) => {
  const configuration = await fixture(t);
  let calls = 0;
  await assert.rejects(generateImage(configuration, { prompt: '写实山间日落' }, {
    fetchImplementation: async () => {
      calls += 1;
      return Response.json({ error: { message: 'Image generation is not enabled for this group' } }, { status: 403 });
    },
  }), /当前 API 分组未开通图像生成权限/);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(configuration.directory), []);
});

test('下载生成图片时不会向图片存储服务发送接口密钥', async (t) => {
  const configuration = await fixture(t);
  let calls = 0;
  const result = await generateImage(configuration, { prompt: '真实山景' }, {
    fetchImplementation: async (url, options) => {
      calls += 1;
      if (calls === 1) return Response.json({ data: [{ url: 'https://images-test.invalid/result.png' }] });
      assert.equal(String(url), 'https://images-test.invalid/result.png');
      assert.equal(options.headers, undefined);
      assert.equal(options.redirect, 'error');
      return new Response(image, { headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(await readFile(result.path), image);
});

test('接口没有返回图片或返回无效数据时不会创建图片文件', async (t) => {
  const configuration = await fixture(t);
  for (const payload of [{ data: [] }, { data: [{ b64_json: Buffer.from('这不是图片').toString('base64') }] }, { data: [{ b64_json: '%%%%' }] }]) {
    await assert.rejects(generateImage(configuration, { prompt: '山间日落' }, { fetchImplementation: async () => Response.json(payload) }));
  }
  assert.deepEqual(await readdir(configuration.directory), []);
});

test('状态探测返回真实权限错误，不泄露配置和密钥', async (t) => {
  const configuration = await fixture(t);
  const result = await checkStatus(configuration, {
    probe: true,
    fetchImplementation: async (url, options) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6.1-sol' }] });
      assert.equal(JSON.parse(options.body).prompt, '');
      return Response.json({ error: { message: 'Image generation is not enabled for this group' } }, { status: 403 });
    },
  });
  assert.equal(result.generationPermission, '被拒绝');
  assert.equal(result.httpStatus, 403);
  assert.equal(result.modelListed, false);
  assert.ok(!JSON.stringify(result).includes(configuration.apiKey));
  assert.ok(!JSON.stringify(result).includes(configuration.baseUrl));
});

test('支持复用提供商配置，独立接口地址必须同时提供自己的密钥', async (t) => {
  const configuration = await fixture(t);
  const providersPath = join(configuration.directory, 'providers.json');
  const settingsPath = join(configuration.directory, 'image.json');
  await writeFile(providersPath, JSON.stringify({ lastUsedProvider: 'openai-native', providers: { 'openai-native': { settings: { apiKey: configuration.apiKey, baseUrl: configuration.baseUrl } } } }));
  const environment = { IMAGE_GEN_PROVIDERS_PATH: providersPath, IMAGE_GEN_SETTINGS_PATH: settingsPath };
  const loaded = await loadConfiguration(environment);
  assert.equal(loaded.apiKey, configuration.apiKey);
  assert.equal(loaded.baseUrl, configuration.baseUrl);
  await assert.rejects(loadConfiguration({ ...environment, IMAGE_GEN_BASE_URL: 'https://other-test.invalid/v1' }), /同时设置 baseUrl 和 apiKey/);
  await writeFile(settingsPath, JSON.stringify({ baseUrl: 'https://other-test.invalid/v1', apiKey: '独立测试密钥', model: 'custom-image' }));
  const independent = await loadConfiguration(environment);
  assert.equal(independent.apiKey, '独立测试密钥');
  assert.equal(independent.model, 'custom-image');
  assert.deepEqual(independent.headers, {});
  await assert.rejects(loadConfiguration({ ...environment, IMAGE_GEN_BASE_URL: 'https://third-test.invalid/v1' }), /同时设置 baseUrl 和 apiKey/);
  await assert.rejects(loadConfiguration({ ...environment, IMAGE_GEN_API_KEY: 'local-env-key' }), /同时设置 baseUrl 和 apiKey/);
});

test('返回的错误隐藏接口密钥、地址和自定义请求头', async () => {
  const result = safeError(new Error('key=test-secret url=https://private-test.invalid/v1 header=test-header'), {
    apiKey: 'test-secret', baseUrl: 'https://private-test.invalid/v1', headers: { 'x-key': 'test-header' },
  });
  assert.ok(!result.includes('test-secret'));
  assert.ok(!result.includes('private-test.invalid'));
  assert.ok(!result.includes('test-header'));
});