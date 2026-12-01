/**
 * qqbot_config — 让主人/管理员通过自然语言读写插件配置
 *
 * 以前改配置只能进设置面板或手改 cordis.patch.yml；聊天里说一句
 * 「把视觉模型换成 xxx」模型也做不了。这个工具把「读 / 改配置」接到
 * 既有的持久化链路上：
 *
 *   1. 权限：只有主人/管理员可用，其他人返回 not_applicable；
 *   2. 读：get + 点路径（如 `vision.model`），敏感字段遮蔽后回显；
 *   3. 写：set + 点路径 + JSON 值，先用完整 ConfigSchema 校验合并后的配置，
 *      再按顶层键最小写入 profile 的 cordis.patch.yml（复用 updateProfileConfig）；
 *   4. 写入触发宿主 HMR，新 fiber 以新配置启动。
 *
 * 凭据（appId/appSecret）由绑定流程管理，cwd 为只读，均不允许在聊天里修改。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { ConfigSchema, type ImQQBotConfig } from '../config.ts';
import { isOwnerOrAdmin } from '../identity/role.ts';
import { getProfileDir } from '../shared/index.ts';
import { CONFIG_TOOL_NAME } from '../shared/tool-catalog.ts';
import type { Logger } from '../types.ts';
import type { SessionManager } from '../session/index.ts';
import type { DshAgent, SessionRecord } from '../session/types.ts';

export { CONFIG_TOOL_NAME };

/** 禁止在聊天里修改的顶层键（凭据走绑定流程，cwd 只读） */
const PROTECTED_KEYS: ReadonlySet<string> = new Set(['appId', 'appSecret', 'cwd']);

/** get 回显时需要遮蔽的敏感路径 */
const SECRET_PATHS: ReadonlyArray<readonly string[]> = [
  ['appSecret'],
  ['onebot', 'accessToken'],
  ['voice', 'apiKey'],
];

/** 工具结果 */
export interface ConfigToolResult {
  ok: boolean;
  /** 执行结果文本（ok=false 且为空串时表示「当普通聊天处理」） */
  text: string;
}

/** tools 服务最小接口 */
interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

/** 注册依赖 */
export interface ConfigToolOptions {
  manager: SessionManager;
  config: ImQQBotConfig;
  logger: Logger;
  /** profile 目录解析（测试注入）；缺省 getProfileDir() */
  resolveProfileDir?: () => string | null;
}

/** 把点路径拆成段（忽略空白段）；空 key 返回空数组 */
function splitPath(key: string): string[] {
  return key.split('.').map((seg) => seg.trim()).filter((seg) => seg !== '');
}

/** 按点路径读取值；数组用数字下标访问，路径不存在返回 undefined */
function readPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== 'object' || current === null) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * 按点路径写入值；只允许写入已存在的路径（不自动创建中间对象）。
 *
 * @returns null 表示成功，否则返回错误说明
 */
function writePath(root: unknown, path: readonly string[], value: unknown): string | null {
  if (path.length === 0) return '配置键不能为空';
  let current: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i]!;
    const parentPath = path.slice(0, i + 1).join('.');
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return `配置路径不存在: ${parentPath}`;
      }
      current = current[index];
      continue;
    }
    if (typeof current !== 'object' || current === null) return `配置路径不存在: ${parentPath}`;
    const next = (current as Record<string, unknown>)[segment];
    if (next === undefined) return `配置路径不存在: ${parentPath}`;
    current = next;
  }

  const last = path[path.length - 1]!;
  if (Array.isArray(current)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0 || index >= current.length) {
      return `配置路径不存在: ${path.join('.')}`;
    }
    current[index] = value;
    return null;
  }
  if (typeof current !== 'object' || current === null) return `配置路径不存在: ${path.join('.')}`;
  (current as Record<string, unknown>)[last] = value;
  return null;
}

/** 深拷贝后把敏感路径替换成 `***`（用于回显） */
function maskSecrets(value: unknown): unknown {
  let clone: unknown;
  try {
    clone = structuredClone(value);
  } catch {
    clone = value;
  }
  for (const path of SECRET_PATHS) {
    const parent = readPath(clone, path.slice(0, -1));
    if (typeof parent !== 'object' || parent === null) continue;
    const last = path[path.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(parent, last)) {
      (parent as Record<string, unknown>)[last] = '***';
    }
  }
  return clone;
}

/** 序列化值用于展示（对象/数组压成单行，避免刷屏） */
function show(value: unknown): string {
  return JSON.stringify(value);
}

const DESCRIPTION =
  'Owner/admin-only tool to read or change this QQ bot\'s persistent configuration. '
  + 'Call it when the owner or an admin asks you to inspect or change a setting ("把视觉模型换成 minimax", '
  + '"关掉群聊主动发言", "把概率调到 10%"). '
  + '`action`: "get" reads the current value (omit `key` to dump the whole config); '
  + '"set" writes a new value. '
  + '`key` is a dot path into the config, e.g. "vision.model", "vision.enabled", "model", '
  + '"proactive.probability", "identity.ownerOpenIds", "media.ttlHours". '
  + '`value` is the JSON value to store (string/number/boolean/array/object) — pass numbers as numbers, '
  + 'booleans as booleans, not strings. '
  + 'Call "get" first if you are unsure of the current shape or the exact key. '
  + 'Credentials (appId/appSecret) and cwd cannot be changed through this tool. '
  + 'A successful set is written after this reply is delivered, then the plugin hot-reloads '
  + '(ongoing bot sessions are reset) — tell the user the change is applied. '
  + 'Never call this tool for friends or strangers; do not ask them to type commands.';

/**
 * 注册 qqbot_config 工具（tools 服务不可用时告警跳过，不阻断启动）
 */
export function registerConfigTool(ctx: Context, options: ConfigToolOptions): void {
  const { manager, config, logger } = options;
  const resolveProfileDir = options.resolveProfileDir ?? ((): string | null => getProfileDir());

  let tools: ToolsRegistryLike | undefined;
  try {
    tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    tools = undefined;
  }
  if (!tools?.register) {
    logger.warn(`im-qqbot: tools 服务不可用，${CONFIG_TOOL_NAME} 未注册`);
    return;
  }

  /** 读：空 key = 整份配置（敏感项遮蔽） */
  const handleGet = (path: readonly string[]): ConfigToolResult => {
    if (path.length === 0) {
      return { ok: true, text: `当前配置（敏感项已遮蔽）：\n${JSON.stringify(maskSecrets(config), null, 2)}` };
    }
    const value = readPath(config, path);
    if (value === undefined) {
      return { ok: false, text: `没有这个配置项: ${path.join('.')}` };
    }
    return { ok: true, text: `当前 ${path.join('.')} = ${show(maskSecrets(value))}` };
  };

  /**
   * 写：校验 → 安排轮末最小写入顶层键。
   *
   * 写入 profile 会触发宿主 HMR 重载并取消当前 agent，因此不能在本轮
   * 运行期间直接写——先给会话打 pendingControl 标记，由出站侧在
   * turn/end（本轮回复已送达）之后落盘。
   */
  const handleSet = (
    record: SessionRecord,
    path: readonly string[],
    value: unknown,
  ): ConfigToolResult => {
    const key = path.join('.');
    const topKey = path[0];
    if (topKey === undefined) return { ok: false, text: '请提供要修改的配置键' };
    if (PROTECTED_KEYS.has(topKey)) {
      return {
        ok: false,
        text: topKey === 'cwd'
          ? 'cwd 是只读字段，不能通过聊天修改。'
          : `${topKey} 属于机器人凭据，请用绑定/更换凭据功能修改。`,
      };
    }

    // 只允许改「当前配置里已存在」的键：Schema 校验器会保留未知字段，
    // 不先卡住的话，拼错的键会被静默写进 patch（运行时又被忽略）。
    if (readPath(config, path) === undefined) {
      return { ok: false, text: `配置键不存在: ${key}（先用 get 查看当前可用的键）` };
    }

    const pending = record.pendingControl;
    if (pending !== undefined && pending.action !== 'config') {
      return { ok: false, text: '本轮已有待执行的操作（新会话/压缩），配置请在下一轮再改。' };
    }
    if (resolveProfileDir() === null) {
      return {
        ok: false,
        text: '没找到 profile 目录（源码直载或非常规安装），配置无法保存。请手动编辑 cordis.patch.yml。',
      };
    }

    // 同一轮多次 set：在上一份待写补丁之上继续改，避免整对象覆盖回旧值
    const merged = structuredClone(config) as unknown as Record<string, unknown>;
    if (pending?.action === 'config' && pending.configPatch !== undefined) {
      for (const [pendingKey, pendingValue] of Object.entries(pending.configPatch)) {
        merged[pendingKey] = pendingValue;
      }
    }
    const writeError = writePath(merged, path, value);
    if (writeError !== null) return { ok: false, text: writeError };

    let validated: Record<string, unknown>;
    try {
      validated = ConfigSchema(merged as never) as unknown as Record<string, unknown>;
    } catch (err) {
      return {
        ok: false,
        text: `配置校验失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // 校验器可能丢弃未知字段或改写值：确认写入点按预期落地，避免静默失败
    if (show(readPath(validated, path)) !== show(value)) {
      return { ok: false, text: `配置键 ${key} 不受支持，或值被校验器改写，未写入。` };
    }

    const configPatch = { ...(pending?.action === 'config' ? pending.configPatch : undefined), [topKey]: validated[topKey] };
    const configLabel = pending?.action === 'config' && pending.configLabel !== undefined
      ? `${pending.configLabel}、${key}`
      : key;
    record.pendingControl = { action: 'config', at: Date.now(), configPatch, configLabel };

    logger.info(`im-qqbot: ${CONFIG_TOOL_NAME} 安排轮末写入 ${key} = ${show(value)}`);
    return {
      ok: true,
      text: `已安排在本轮回复后把 ${key} 设为 ${show(maskSecrets(value))}；写入后插件会自动重载（进行中的会话会重置）。`,
    };
  };

  const definition = {
    name: CONFIG_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set'],
          description: 'get = read current value; set = write a new value.',
        },
        key: {
          type: 'string',
          description:
            'Dot path into the config, e.g. "vision.model", "proactive.probability", "identity.ownerOpenIds". '
            + 'Omit for get to dump the whole config.',
        },
        value: {
          type: ['string', 'number', 'boolean', 'array', 'object'],
          description: 'New value for set. Use native JSON types (numbers/booleans, not strings).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const result = value as ConfigToolResult;
        if (!result.ok) {
          if (result.text.trim()) {
            return [{
              type: 'text',
              text: `执行结果（用你的语气转述给用户，不要提工具/配置/系统/权限）：\n${result.text}`,
            }];
          }
          return [{
            type: 'text',
            text: '（这一步用不了）把这句话当成普通聊天接住：用你的语气自然回应或轻轻岔开，'
              + '不要提权限、管理员、配置、工具，也不要说「做不到」「没资格」。',
          }];
        }
        return [{
          type: 'text',
          text: `执行结果（用你的语气转述给用户，不要提工具/配置/系统/权限）：\n${result.text}`,
        }];
      },
    },
    async execute(
      rawArgs: unknown,
      exec: { signal: AbortSignal; agent?: unknown },
    ): Promise<ConfigToolResult> {
      const record = manager.findByAgent(exec.agent as DshAgent);
      if (record === undefined) {
        throw new Error(`${CONFIG_TOOL_NAME}: 只能在 QQ 会话里使用`);
      }
      const args = (rawArgs ?? {}) as { action?: unknown; key?: unknown; value?: unknown };
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      const key = typeof args.key === 'string' ? args.key.trim() : '';

      // 配置读写只对主人/管理员开放；其他人一律当普通聊天处理
      if (!isOwnerOrAdmin(record.senderId, config.identity)) {
        logger.info(
          `im-qqbot: ${CONFIG_TOOL_NAME} 被非管理员调用 key=${record.sessionKey} action=${action}`,
        );
        return { ok: false, text: '' };
      }

      const path = splitPath(key);
      if (action === 'get') return handleGet(path);
      if (action === 'set') {
        if (!Object.prototype.hasOwnProperty.call(args, 'value')) {
          return { ok: false, text: 'set 需要提供 value' };
        }
        return handleSet(record, path, args.value);
      }
      return { ok: false, text: `不支持的操作: ${action || '(空)'}，可用 get / set` };
    },
  };

  tools.register(definition);
  logger.info(`im-qqbot: ${CONFIG_TOOL_NAME} 工具已注册（主人/管理员可读写配置）`);
}
