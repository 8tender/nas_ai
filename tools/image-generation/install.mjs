import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { workspaceDirectory } from './config.mjs';

const settingsPath = resolve(process.env.CLINE_MCP_SETTINGS_PATH || join(homedir(), '.cline/data/settings/cline_mcp_settings.json'));
const serverPath = join(workspaceDirectory, 'tools/image-generation/server.mjs');
const environment = {
  IMAGE_GEN_OUTPUT_DIR: join(workspaceDirectory, 'generated-images'),
};

if (process.env.IMAGE_GEN_PUBLIC_DIR) {
  environment.IMAGE_GEN_PUBLIC_DIR = resolve(process.env.IMAGE_GEN_PUBLIC_DIR);
  environment.IMAGE_GEN_PUBLIC_PREFIX = process.env.IMAGE_GEN_PUBLIC_PREFIX || '/task-images/generated';
}
for (const name of ['IMAGE_GEN_SETTINGS_PATH', 'IMAGE_GEN_PROVIDERS_PATH', 'IMAGE_GEN_PROVIDER_ID']) {
  if (process.env[name]) environment[name] = process.env[name];
}

await access(serverPath);
await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
const unlock = await lockfile.lock(settingsPath, { realpath: false, retries: 0 });
try {
  let original;
  let settings = { mcpServers: {} };
  try {
    original = await readFile(settingsPath, 'utf8');
    settings = JSON.parse(original);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('已有 MCP 配置无法读取，未覆盖该配置。');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !settings.mcpServers || typeof settings.mcpServers !== 'object' || Array.isArray(settings.mcpServers)) {
    throw new Error('已有 MCP 配置结构无效，未覆盖该配置。');
  }
  settings.mcpServers['image-generation'] = {
    type: 'stdio',
    command: process.execPath,
    args: [serverPath],
    cwd: workspaceDirectory,
    env: environment,
    disabled: false,
  };
  const updated = JSON.stringify(settings, null, 2) + '\n';
  if (original === updated) {
    console.log('图像生成 MCP 工具已经注册，配置无需更改。');
  } else {
    if (original !== undefined) {
      await writeFile(`${settingsPath}.backup-${Date.now()}-${randomUUID()}`, original, { flag: 'wx', mode: 0o600 });
    }
    const temporaryPath = `${settingsPath}.tmp-${randomUUID()}`;
    await writeFile(temporaryPath, updated, { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, settingsPath);
    console.log('图像生成 MCP 工具已注册；其他 MCP 服务配置已保留。');
  }
  console.log('MCP 配置文件：' + settingsPath);
  console.log('工具：get_image_generation_status、generate_image、get_image_generation_result。');
  console.log('看板在启动新任务会话时加载 MCP 工具；已运行的会话需要重新启动。');
} finally {
  await unlock();
}