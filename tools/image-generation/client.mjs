import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { safeError } from './config.mjs';

const maximumImageBytes = 32 * 1024 * 1024;
const maximumResponseBytes = 48 * 1024 * 1024;
const sizes = new Set(['auto', '1024x1024', '1536x1024', '1024x1536']);
const qualities = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);

export class ImageApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ImageApiError';
    this.status = status;
  }
}

async function readLimited(response, maximumBytes) {
  if (Number(response.headers.get('content-length')) > maximumBytes) {
    await response.body?.cancel();
    throw new Error('接口响应超过允许的图片大小。');
  }
  if (!response.body) throw new Error('接口返回了空响应。');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) throw new Error('接口响应超过允许的图片大小。');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function requestJson(configuration, suffix, body, fetchImplementation) {
  const headers = new Headers(configuration.headers);
  headers.set('authorization', `Bearer ${configuration.apiKey}`);
  headers.set('accept', 'application/json');
  if (body) headers.set('content-type', 'application/json');
  let response;
  try {
    response = await fetchImplementation(configuration.baseUrl + suffix, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(configuration.timeoutMs),
    });
  } catch (error) {
    if (['TimeoutError', 'AbortError'].includes(error.name)) throw new Error('图像接口请求超时，请稍后检查，避免重复提交生成请求。');
    throw new Error('无法连接图像接口，请检查地址、网络和证书。');
  }
  const bytes = await readLimited(response, response.ok ? maximumResponseBytes : 65536);
  let payload;
  try {
    payload = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ImageApiError(`图像接口返回了非 JSON 响应（HTTP ${response.status}）。`, response.status);
  }
  if (!response.ok) {
    const message = payload?.error?.message || payload?.message || '';
    if (response.status === 403 && /image generation is not enabled for this group/i.test(message)) {
      throw new ImageApiError('当前 API 分组未开通图像生成权限（HTTP 403）。请让接口管理员开通生图，或配置已开通生图的独立接口。', 403);
    }
    if (response.status === 401) throw new ImageApiError('图像接口密钥无效或已过期（HTTP 401）。', 401);
    if (response.status === 403) throw new ImageApiError('图像接口拒绝访问（HTTP 403），请检查账户、分组和模型权限。', 403);
    throw new ImageApiError(`图像接口请求失败（HTTP ${response.status}）：${safeError(message || '请检查模型和请求参数。', configuration)}`, response.status);
  }
  return payload;
}

function inspectImage(bytes) {
  if (bytes.length < 12 || bytes.length > maximumImageBytes) throw new Error('接口返回的图片为空、损坏或过大。');
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { extension: 'png', mimeType: 'image/png' };
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217) {
    return { extension: 'jpg', mimeType: 'image/jpeg' };
  }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { extension: 'webp', mimeType: 'image/webp' };
  }
  throw new Error('接口未返回有效的 PNG、JPEG 或 WebP 图片，未保存该响应。');
}

async function decodeImage(image, configuration, fetchImplementation) {
  if (typeof image?.b64_json === 'string') {
    const encoded = image.b64_json.replace(/\s/g, '');
    if (!encoded || encoded.length > Math.ceil(maximumImageBytes / 3) * 4 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error('接口返回的图片 Base64 数据无效或过大。');
    }
    return Buffer.from(encoded, 'base64');
  }
  if (typeof image?.url === 'string') {
    let url;
    try {
      url = new URL(image.url);
    } catch {
      throw new Error('接口返回的图片下载地址无效。');
    }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('图片下载地址必须使用 HTTPS 且不能包含登录信息。');
    // 图片下载不携带接口密钥，避免把凭据发送到图片存储服务。
    const response = await fetchImplementation(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(configuration.timeoutMs),
    });
    if (!response.ok) throw new Error(`下载生成图片失败（HTTP ${response.status}）。`);
    return readLimited(response, maximumImageBytes);
  }
  throw new Error('接口没有返回图片数据；未生成或保存任何图片。');
}

async function writeNewFile(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
  } finally {
    await file.close();
  }
}

export async function checkStatus(configuration, { probe = false, fetchImplementation = fetch } = {}) {
  const result = {
    configured: true,
    provider: configuration.providerId,
    model: configuration.model,
    tools: ['get_image_generation_status', 'generate_image', 'get_image_generation_result'],
    modelListed: null,
    imageModels: [],
    generationPermission: '未确认',
  };
  try {
    const payload = await requestJson(configuration, '/models', undefined, fetchImplementation);
    const models = Array.isArray(payload.data) ? payload.data.map((model) => model?.id).filter((id) => typeof id === 'string') : [];
    result.modelListed = models.includes(configuration.model);
    result.imageModels = models.filter((id) => /image|dall-e|flux|imagen|seedream|recraft/i.test(id));
  } catch (error) {
    result.modelListError = safeError(error, configuration);
  }
  if (probe) {
    try {
      // 空提示词仅用于检查路由权限，不重试、不要求生成图片。
      await requestJson(configuration, '/images/generations', { model: configuration.model, prompt: '' }, fetchImplementation);
      result.probeMessage = '接口接受了探测请求，仍需一次有效生成确认图像权限。';
    } catch (error) {
      result.generationPermission = error.status === 401 || error.status === 403 ? '被拒绝' : '未确认';
      result.probeMessage = safeError(error, configuration);
      result.httpStatus = error.status || null;
    }
  }
  return result;
}

export async function generateImage(configuration, input, { fetchImplementation = fetch } = {}) {
  if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 32000) {
    throw new Error('请提供 1 至 32000 字符的图片描述。');
  }
  const size = input.size || '1536x1024';
  const quality = input.quality || 'auto';
  if (!sizes.has(size)) throw new Error('图片尺寸必须是 auto、1024x1024、1536x1024 或 1024x1536。');
  if (!qualities.has(quality)) throw new Error('图片质量必须是 auto、low、medium、high、xhigh 或 max。');
  const payload = await requestJson(configuration, '/images/generations', {
    model: configuration.model,
    prompt: input.prompt.trim(),
    size,
    quality,
    n: 1,
  }, fetchImplementation);
  if (!Array.isArray(payload.data) || !payload.data.length) throw new Error('接口未返回生成图片，未创建图片文件。');
  const bytes = await decodeImage(payload.data[0], configuration, fetchImplementation);
  const { extension, mimeType } = inspectImage(bytes);
  const filename = `image-${Date.now()}-${randomUUID()}.${extension}`;
  await mkdir(configuration.outputDirectory, { recursive: true, mode: 0o700 });
  const path = join(configuration.outputDirectory, filename);
  await writeNewFile(path, bytes);
  const result = { generated: true, model: configuration.model, path, mimeType, bytes: bytes.length };
  if (configuration.publicDirectory) {
    try {
      await mkdir(configuration.publicDirectory, { recursive: true, mode: 0o755 });
      await writeNewFile(join(configuration.publicDirectory, filename), bytes);
      result.previewUrl = `${configuration.publicPrefix}/${filename}`;
    } catch {
      result.previewWarning = '图片已保存，但看板预览入口写入失败，请通过 path 指定的文件查看。';
    }
  }
  return result;
}