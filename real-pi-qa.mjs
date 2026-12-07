import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { PiRpcAgentClient } from '../../packages/server/dist/server/server/agent/providers/pi/agent.js';
import { PiCliRuntime } from '../../packages/server/dist/server/server/agent/providers/pi/cli-runtime.js';

const root = await mkdtemp(path.join(tmpdir(), 'paseo-real-pi-compact-'));
console.log({ scratch: root });
const cwd = path.join(root, 'workspace');
const agentDir = path.join(root, 'pi-agent');
const sessionDir = path.join(root, 'sessions');
await Promise.all([cwd, agentDir, sessionDir].map((directory) => mkdir(directory)));
await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'qa-offline', defaultModel: 'qa-offline', compaction: { keepRecentTokens: 1000 }, quietStartup: true }));
await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { 'qa-offline': {
  baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'offline-fixture', api: 'openai-completions',
  models: [{ id: 'qa-offline', name: 'Offline QA', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 8192 }],
} } }));
const extension = path.join(root, 'offline-fixture.mjs');
await writeFile(extension, `export default function (pi) {
  pi.registerCommand('qa-read-usage', { description: 'Complete a local fixture turn without sending a prompt', handler: async () => {} });
  pi.on('session_before_compact', async ({ preparation }) => ({ compaction: {
    summary: 'Summarized synthetic fixture messages without contacting a model.',
    tokensBefore: preparation.tokensBefore,
    firstKeptEntryId: preparation.firstKeptEntryId,
  } }));
}\n`);

const installedPi = path.join(homedir(), '.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
const { SessionManager } = await import(pathToFileURL(installedPi));
const fixture = SessionManager.create(cwd, sessionDir);
fixture.appendModelChange('qa-offline', 'qa-offline');
for (let turn = 1; turn <= 4; turn++) {
  fixture.appendMessage({ role: 'user', content: `Fixture turn ${turn}. ` + 'red green blue violet. '.repeat(750), timestamp: Date.now() });
  fixture.appendMessage({
    role: 'assistant', api: 'openai-completions', provider: 'qa-offline', model: 'qa-offline',
    content: [{ type: 'text', text: 'Offline synthetic reply.' }],
    usage: { input: turn * 4_000, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: turn * 4_000 + 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: Date.now(),
  });
}

const logger = pino({ level: 'silent' });
const runtime = new PiCliRuntime({ logger, command: [path.join(homedir(), '.pi/agent/bin/pi'), '--agent-dir', agentDir, '--no-extensions', '--no-mcp', '--extension', extension, '--no-tools'] });
const diagnostic = await runtime.startSession({ cwd, session: fixture.getSessionFile() });
console.log({ model: (await diagnostic.getState()).model?.id, stats: (await diagnostic.getSessionStats()).contextUsage });
await diagnostic.close();
const client = new PiRpcAgentClient({ logger, runtime });
const session = await client.resumeSession({ provider: 'pi', nativeHandle: fixture.getSessionFile(), metadata: { cwd } });
const usage = [];
session.subscribe((event) => {
  if (event.type === 'usage_updated') usage.push(event.usage);
  else if (event.type === 'turn_failed') console.log(event);
});
try {
  await session.startTurn('/qa-read-usage');
  for (let i = 0; usage.length === 0 && i < 100; i++) await delay(50);
  assert.ok(usage[0]?.contextWindowUsedTokens > 0, 'Pi populated the initial context count');
  const compact = session.tryHandleOutOfBand('/compact');
  assert.ok(compact, 'Pi handles the native compaction command');
  const compaction = [];
  await compact.run({ emit: (event) => {
    if (event.type === 'timeline' && event.item.type === 'compaction') compaction.push(event.item.status);
    if (event.type === 'timeline' && event.item.type === 'assistant_message') throw new Error(event.item.text);
  } });
  assert.deepEqual(compaction, ['loading', 'completed']);
  assert.ok(usage[1]?.contextWindowUsedTokens > 0, 'Pi returned a post-compaction usage estimate');
  assert.ok(usage[1].contextWindowUsedTokens < usage[0].contextWindowUsedTokens, 'Pi estimate replaces the pre-compaction usage');
  console.log(JSON.stringify({ runtime: 'Pi 1.8.0', before: usage[0].contextWindowUsedTokens, after: usage[1].contextWindowUsedTokens, contextWindow: usage[1].contextWindowMaxTokens, compaction }, null, 2));
} finally {
  await session.close();
}
