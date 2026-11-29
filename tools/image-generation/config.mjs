import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const workspaceDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const defaultImageModel = 'gpt-image-2.5-flare';

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('无法读取图像工具的配置文件，请检查 JSON 格式和文件权限。');
  }
}

export async function loadConfiguration(environment = process.env) {
  const settingsDirectory = join(homedir(), '.cline/data/settings');
  const imageSettingsPath = environment.IMAGE_GEN_SETTINGS_PATH || join(settingsDirectory, 'image_generation.json');
  const imageSettings = await readOptionalJson(imageSettingsPath);
  const providersPath = environment.IMAGE_GEN_PROVIDERS_PATH || join(settingsDirectory, 'providers.json');
  const providers = await readOptionalJson(providersPath);
  const providerId = environment.IMAGE_GEN_PROVIDER_ID || providers.lastUsedProvider;
  const provider = providers.providers?.[providerId]?.settings || {};
  const environmentOverride = Boolean(environment.IMAGE_GEN_BASE_URL || environment.IMAGE_GEN_API_KEY);
  const independentBase = environmentOverride ? environment.IMAGE_GEN_BASE_URL : imageSettings.baseUrl;
  const independentKey = environmentOverride ? environment.IMAGE_GEN_API_KEY : imageSettings.apiKey;
  if (Boolean(independentBase) !== Boolean(independentKey)) {
    throw new Error('独立生图接口必须同时设置 baseUrl 和 apiKey，避免把现有密钥发送给其他服务。');
  }
  if (!independentBase && !['openai-native', 'openai-compatible'].includes(providerId)) {
    throw new Error('请配置独立的 OpenAI 兼容生图接口，或选择已配置的 OpenAI 提供商。');
  }
  const apiKey = independentKey || provider.apiKey;
  const baseUrl = independentBase || provider.baseUrl || 'https://api.openai.com/v1';
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('未找到生图接口密钥，请在 Cline 提供商设置或独立生图配置中填写。');
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('生图接口地址不是有效的 HTTP 或 HTTPS URL。');
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('生图接口地址必须使用 HTTP 或 HTTPS，且不能包含登录信息、查询参数或片段。');
  }
  const timeoutMs = Number(environment.IMAGE_GEN_TIMEOUT_MS || 180000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
    throw new Error('生图超时必须在 1000 至 600000 毫秒之间。');
  }
  const publicPrefix = environment.IMAGE_GEN_PUBLIC_PREFIX || '/task-images/generated';
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(publicPrefix)) {
    throw new Error('图片预览前缀必须是仅含字母、数字、斜杠、下划线和连字符的网站路径。');
  }
  return {
    apiKey: apiKey.trim(),
    baseUrl: parsed.href.replace(/\/+$/, ''),
    headers: independentBase ? {} : (provider.headers || {}),
    model: environment.IMAGE_GEN_MODEL || imageSettings.model || defaultImageModel,
    providerId: independentBase ? 'independent-image-provider' : providerId,
    outputDirectory: resolve(environment.IMAGE_GEN_OUTPUT_DIR || join(workspaceDirectory, 'generated-images')),
    publicDirectory: environment.IMAGE_GEN_PUBLIC_DIR ? resolve(environment.IMAGE_GEN_PUBLIC_DIR) : null,
    publicPrefix: publicPrefix.replace(/\/+$/, ''),
    timeoutMs,
  };
}

export function safeError(error, configuration) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [configuration?.apiKey, configuration?.baseUrl, ...Object.values(configuration?.headers || {})]) {
    if (typeof secret === 'string' && secret) message = message.split(secret).join('（已隐藏）');
  }
  return message.replace(/https?:\/\/[^\s"'<>]+/g, '（接口地址已隐藏）').slice(0, 1000);
}