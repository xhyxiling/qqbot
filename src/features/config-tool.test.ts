/**
 * qqbot_config 工具单测
 *
 * 重点：只有主人/管理员能读写；set 走点路径 + ConfigSchema 校验后最小写入；
 * get 回显遮蔽敏感字段；凭据/只读字段与非法值一律拒绝。
 */
import { describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionRecord } from '../session/types.ts';
import { CONFIG_TOOL_NAME, registerConfigTool, type ConfigToolResult } from './config-tool.ts';

function makeConfig(): ImQQBotConfig {
  return {
    backend: 'official',
    appId: 'app',
    appSecret: 'secret',
    provider: 'trae',
    model: 'deepseek-v4.1-flash',
    preset: '',
    cwd: '',
    onebot: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001', accessToken: 'tok', selfId: '' },
    requireMention: true,
    streaming: true,
    replySplitMode: 'none',
    replySplitIntervalMs: 0,
    showToolResults: false,
    debug: false,
    identity: { enabled: true, ownerOpenIds: ['owner1'], adminOpenIds: [], friendOpenIds: [] },
    vision: {
      enabled: true,
      provider: 'trae',
      model: 'deepseek-v4-flash-vision-exp',
      defaultPrompt: '描述图片',
      maxBytes: 1024,
      maxTokens: 1024,
      timeoutMs: 120000,
    },
    voice: {
      enabled: false,
      apiKey: 'sk-secret',
      model: 'qwen-audio',
      voice: 'v1',
      instruction: '',
      presets: [],
      baseUrl: '',
      workspace: '',
      maxChars: 300,
      timeoutMs: 30000,
    },
    media: { enabled: true, maxMB: 200, ttlHours: 24 },
  } as unknown as ImQQBotConfig;
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionKey: 'qqbot:app:c2c:owner1',
    sessionId: 's1',
    scope: 'c2c',
    peerId: 'owner1',
    senderId: 'owner1',
    agent: {},
    handle: {},
    replyTarget: { scope: 'c2c', targetId: 'owner1', msgId: 'm1' },
    lastActivity: 0,
    ...overrides,
  } as unknown as SessionRecord;
}

function setup(record: SessionRecord) {
  const config = makeConfig();
  const manager = { findByAgent: vi.fn(() => record) };
  let definition: {
    execute: (args: unknown, exec: { agent?: unknown }) => Promise<ConfigToolResult>;
  } | undefined;
  const tools = { register: (def: unknown) => { definition = def as typeof definition; } };
  const ctx = { get: (name: string) => (name === 'tools' ? tools : undefined) } as unknown as Context;

  registerConfigTool(ctx, {
    manager: manager as never,
    config,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never,
    resolveProfileDir: () => 'C:/profile',
  });
  if (definition === undefined) throw new Error('tool not registered');
  return { definition, record };
}

describe('qqbot_config', () => {
  it('工具名稳定', () => {
    expect(CONFIG_TOOL_NAME).toBe('qqbot_config');
  });

  it('非主人/管理员：ok=false 且不安排写入', async () => {
    const { definition, record } = setup(makeRecord({ senderId: 'stranger' }));
    const result = await definition.execute({ action: 'set', key: 'vision.model', value: 'x' }, { agent: {} });
    expect(result).toEqual({ ok: false, text: '' });
    expect(record.pendingControl).toBeUndefined();
  });

  it('主人 set 点路径：安排轮末按顶层键最小写入并回显新值', async () => {
    const { definition, record } = setup(makeRecord());
    const result = await definition.execute(
      { action: 'set', key: 'vision.model', value: 'minimax-m3.1-flash' },
      { agent: {} },
    );
    expect(result.ok).toBe(true);
    expect(result.text).toContain('minimax-m3.1-flash');
    const pending = record.pendingControl;
    expect(pending?.action).toBe('config');
    expect(pending?.configLabel).toBe('vision.model');
    const patch = pending?.configPatch ?? {};
    expect(Object.keys(patch)).toEqual(['vision']);
    expect((patch.vision as { model: string }).model).toBe('minimax-m3.1-flash');
    // 未修改的兄弟字段保持原值
    expect((patch.vision as { provider: string }).provider).toBe('trae');
  });

  it('同一轮多次 set：基于上一份待写补丁继续改，不覆盖回旧值', async () => {
    const { definition, record } = setup(makeRecord());
    await definition.execute({ action: 'set', key: 'vision.model', value: 'minimax-m3.1-flash' }, { agent: {} });
    await definition.execute({ action: 'set', key: 'vision.enabled', value: false }, { agent: {} });
    const vision = record.pendingControl?.configPatch?.vision as {
      model: string;
      enabled: boolean;
    };
    expect(vision.model).toBe('minimax-m3.1-flash');
    expect(vision.enabled).toBe(false);
    expect(record.pendingControl?.configLabel).toBe('vision.model、vision.enabled');
  });

  it('非法值被 ConfigSchema 拒绝，不安排写入', async () => {
    const { definition, record } = setup(makeRecord());
    const result = await definition.execute(
      { action: 'set', key: 'vision.enabled', value: 'yes' },
      { agent: {} },
    );
    expect(result.ok).toBe(false);
    expect(record.pendingControl).toBeUndefined();
  });

  it('不存在的路径被拒绝', async () => {
    const { definition, record } = setup(makeRecord());
    const result = await definition.execute(
      { action: 'set', key: 'vision.nope', value: 1 },
      { agent: {} },
    );
    expect(result.ok).toBe(false);
    expect(record.pendingControl).toBeUndefined();
  });

  it('凭据与 cwd 不允许通过聊天修改', async () => {
    const { definition, record } = setup(makeRecord());
    for (const key of ['appSecret', 'appId', 'cwd']) {
      const result = await definition.execute({ action: 'set', key, value: 'x' }, { agent: {} });
      expect(result.ok).toBe(false);
    }
    expect(record.pendingControl).toBeUndefined();
  });

  it('get 回显遮蔽 apiKey 等敏感字段', async () => {
    const { definition } = setup(makeRecord());
    const result = await definition.execute({ action: 'get' }, { agent: {} });
    expect(result.ok).toBe(true);
    expect(result.text).toContain('"apiKey": "***"');
    expect(result.text).toContain('"appSecret": "***"');
    expect(result.text).not.toContain('sk-secret');
  });

  it('get 单键返回当前值', async () => {
    const { definition } = setup(makeRecord());
    const result = await definition.execute({ action: 'get', key: 'vision.model' }, { agent: {} });
    expect(result.ok).toBe(true);
    expect(result.text).toContain('deepseek-v4-flash-vision-exp');
  });
});
