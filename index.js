/**
 * dsh-tencent-memory-bridge
 *
 * 把 DSH 会话接到 TencentDB Agent Memory 网关：
 *   1. 捕获：用户/助手消息成对写入网关 /v2/conversation/add。
 *   2. 召回：收到用户消息时查 /v2/atomic/search，结果注入下一轮提示词。
 *
 * 配置全部从 apply(ctx, config) 传入，代码里不写死任何路径或凭据：
 *   baseUrl  网关地址，默认 http://127.0.0.1:8420
 *   token    Bearer 令牌（留空则不带 Authorization 头）
 *   serviceId 网关服务标识，默认 dsh-standard
 *   dataDir  记忆数据目录（用于读 persona.md，留空则不注入画像）
 *   presets  允许注入的预设白名单
 *
 * 硬约束：context text provider 必须同步、绝不抛错；监听器内绝不抛错；
 * 认不出身份一律不注入、不写；零依赖纯 JS。
 */
import { request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8420';
const DEFAULT_SERVICE_ID = 'dsh-standard';
const DEFAULT_PRESETS = ['standard', 'cordis', 'ptc'];
// 召回对齐官方默认：maxResults=5；单条不设字数帽（官方 maxCharsPerMemory 默认 0）。
// 分数门槛不在桥层做：官方 scoreThreshold 由搜索内核用自身 score 体系过滤；
// 网关 /v2/atomic/search 的 score 是双路融合分、跨请求不可比，桥层硬套会误杀全部召回。
const RECALL_LIMIT = 5;
const CAPTURE_TIMEOUT_MS = 8000;

/** 从一条会话事件的 data 里取正文：用户消息在 data.content，助手消息在 data.message.content。 */
const textOfEventData = (data) => {
  if (data === undefined || data === null) return '';
  const blocks = Array.isArray(data.content)
    ? data.content
    : Array.isArray(data.message?.content)
      ? data.message.content
      : [];
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
};

const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/**
 * 把记忆导航段里的相对路径改成绝对路径。
 *
 * 为什么必须改：原厂（TencentDB-Agent-Memory）生成 persona.md 时写的是
 *   `### Path: scene_blocks/xxx.md`
 * 同时在页脚写「Path 是 scene block 的绝对路径，可直接使用 read 工具读取」。
 * 两句自相矛盾——路径其实是相对的。模型据此拼路径时就会去猜根目录，
 * 于是在早已下线的本地旧记忆目录上
 * 反复 not found。
 *
 * 做法：只把 `scene_blocks/` 开头的相对路径补成记忆的真实数据目录，
 * 其余内容一字不动。改完仍满足原厂页脚那句「绝对路径」，模型可直接 read。
 * 原厂程序一行不改，只在我们自己这层桥里做路径矫正。
 */
const absolutizeScenePaths = (text, sceneDir) => {
  if (typeof text !== 'string' || text === '') return text;
  return text.replace(/^### Path: scene_blocks\//gm, `### Path: ${sceneDir}/`);
};

/**
 * 导航段的页脚由原厂写死说「Path 是绝对路径」。我们把路径补成绝对之后，
 * 这句话才成立；再补一句「不要自己拼根目录」，堵住模型凭印象猜目录这条路。
 */
const SCENE_FOOTER_HINT = [
  '',
  '📎 路径说明（本次注入时校正）：上面的 Path 已全部写成绝对路径，直接用 read 工具按原样读取即可。',
  '不要自己拼目录前缀、不要去猜记忆库根目录；本地旧记忆目录早已下线，',
  '那里读到的永远是 not found。',
].join('\n');

export default function apply(ctx, config = {}) {
  const baseUrl = typeof config.baseUrl === 'string' && config.baseUrl !== '' ? config.baseUrl : DEFAULT_BASE_URL;
  const serviceId = typeof config.serviceId === 'string' && config.serviceId !== '' ? config.serviceId : DEFAULT_SERVICE_ID;
  const allowPresets = new Set(Array.isArray(config.presets) && config.presets.length > 0 ? config.presets : DEFAULT_PRESETS);
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.replace(/\s/g, '') !== ''
    ? config.dataDir.replace(/\/+$/, '') : '';
  const personaPath = dataDir === '' ? '' : `${dataDir}/persona.md`;
  const sceneDir = dataDir === '' ? '' : `${dataDir}/scene_blocks`;

  const log = (message) => {
    try {
      ctx.logger?.warn?.(`tdai-bridge: ${message}`);
    } catch {
      /* 日志失败不影响业务 */
    }
  };

  const headers = {
    'Content-Type': 'application/json',
    ...(typeof config.token === 'string' && config.token !== '' ? { Authorization: `Bearer ${config.token}` } : {}),
    'x-tdai-service-id': serviceId,
  };

  /** session.id -> { lastUser, recall: string } */
  const state = new Map();
  const stateOf = (sessionId) => {
    let entry = state.get(sessionId);
    if (entry === undefined) {
      entry = { lastUser: '', recall: '' };
      state.set(sessionId, entry);
    }
    return entry;
  };

  /** 用 node:http 发请求（不用 fetch，规避宿主环境差异）。返回 {ok, status, json()}。 */
  const post = (path, body) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const url = new URL(`${baseUrl}${path}`);
      const req = httpRequest(
        { hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) } },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(data) });
          });
        },
      );
      req.setTimeout(CAPTURE_TIMEOUT_MS, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.write(payload);
      req.end();
    });

  /** 网关没连上时的引导提示：只提示一次，不抛错、不影响 DSH。 */
  const warnGatewayMissing = () => {
    log('连不上记忆网关，捕获/召回暂不可用。请先按官方指南装好 TencentDB Agent Memory 并启动网关（默认 127.0.0.1:8420）：https://github.com/TencentCloud/TencentDB-Agent-Memory/blob/main/INSTALL_CN.md');
  };

  /** 启动自检：GET /health 探一次网关，连不上就打一行安装引导。 */
  let healthChecked = false;
  const checkGateway = () => {
    if (healthChecked) return;
    healthChecked = true;
    try {
      const url = new URL(`${baseUrl}/health`);
      const req = httpRequest(
        { hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET' },
        (res) => {
          res.resume();
          if (!(res.statusCode >= 200 && res.statusCode < 400)) warnGatewayMissing();
        },
      );
      req.setTimeout(CAPTURE_TIMEOUT_MS, () => req.destroy(new Error('timeout')));
      req.on('error', () => warnGatewayMissing());
      req.end();
    } catch {
      warnGatewayMissing();
    }
  };

  /** 捕获一条用户消息：先尝试召回，再等助手消息配成对写入。命中不影响主流程。 */
  const capturePair = (sessionId, user, assistant) => {
    post('/v2/conversation/add', {
      session_id: sessionId,
      messages: [
        { role: 'user', content: user },
        { role: 'assistant', content: assistant },
      ],
    })
      .then((res) => {
        if (!res.ok) log(`捕获失败 HTTP ${res.status}`);
      })
      .catch((error) => log(`捕获失败：${error?.message ?? String(error)}`));
  };

  /** 召回：异步查一次，结果进缓存，下一轮注入。 */
  const remember = (sessionId, query) => {
    if (query === '') return;
    post('/v2/atomic/search', { query: truncate(query, 200), limit: RECALL_LIMIT })
      .then((res) => (res.ok ? res.json() : undefined))
      .then((payload) => {
        const items = payload?.data?.items;
        if (!Array.isArray(items) || items.length === 0) return;
        const lines = [];
        for (const item of items) {
          const content = typeof item?.content === 'string' ? item.content.trim() : '';
          if (content !== '') lines.push(`- ${content}`);
        }
        if (lines.length === 0) return;
        stateOf(sessionId).recall = `【记忆召回】以下是与本轮问题相关的长期记忆：\n${lines.join('\n')}`;
      })
      .catch((error) => log(`召回失败：${error?.message ?? String(error)}`));
  };

  const presetOf = (agent) => {
    try {
      const preset = ctx.get('agentPresets')?.composedPreset?.(agent?.ctx);
      // 认不出就是认不出：绝不回退 session.header.agentPreset。
      return typeof preset === 'string' && preset !== '' ? preset : undefined;
    } catch {
      return undefined;
    }
  };

  const install = (agent) => {
    const preset = presetOf(agent);
    if (preset === undefined || !allowPresets.has(preset)) return undefined;
    const sessionId = agent?.session?.header?.id ?? agent?.session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    try {
      return agent.ctx.systemPrompt.context({
        name: 'tdai-memory-recall',
        order: 60,
        required: false,
        interpolate: false,
        text: () => {
          try {
            const parts = [];
            // 画像层（L4）：从记忆数据目录读 persona.md，带标记注入。
            if (personaPath !== '') {
              try {
                const persona = readFileSync(personaPath, 'utf8').trim();
                if (persona !== '') {
                  const fixed = absolutizeScenePaths(persona, sceneDir);
                  // 只有真有场景导航段时才补路径说明，避免给没导航的会话塞无用文字。
                  const withHint = fixed.includes('### Path: ')
                    ? `${fixed}${SCENE_FOOTER_HINT}`
                    : fixed;
                  parts.push(`【记忆·画像】以下是关于你的长期画像：\n${withHint}`);
                }
              } catch {
                /* 画像文件不存在或读失败，不影响召回 */
              }
            }
            const recall = state.get(sessionId)?.recall ?? '';
            if (recall !== '') parts.push(recall);
            return parts.join('\n\n');
          } catch {
            return '';
          }
        },
      });
    } catch (error) {
      log(`挂载召回注入失败：${error?.message ?? String(error)}`);
      return undefined;
    }
  };

  const installed = new Map();
  const ensure = (agent) => {
    if (agent === undefined) return;
    if (!installed.has(agent)) {
      const dispose = install(agent);
      if (dispose !== undefined) installed.set(agent, { dispose });
    }
  };

  // 启动自检 + 已有 agent（插件热加载时不会重发 agent/created）
  checkGateway();
  try {
    for (const agent of ctx.agents.list()) ensure(agent);
  } catch (error) {
    log(`扫描已有 agent 失败：${error?.message ?? String(error)}`);
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      ensure(agent);
    } catch (error) {
      log(`新 agent 挂载失败：${error?.message ?? String(error)}`);
    }
  });

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const record = installed.get(agent);
      if (record !== undefined) {
        record.dispose?.();
        installed.delete(agent);
      }
    } catch {
      /* 清理失败忽略 */
    }
  });

  // 捕获与召回：所有会话都捕获；召回按会话进行，注入只对白名单内的 agent 生效。
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session?.header?.id ?? session?.id;
      if (typeof sessionId !== 'string' || sessionId === '') return;
      if (event?.type === 'user/message') {
        const sourceKind = event.data?.source?.kind;
        if (sourceKind !== undefined && sourceKind !== 'user') return;
        const text = textOfEventData(event.data);
        if (text === '') return;
        stateOf(sessionId).lastUser = text;
        remember(sessionId, text);
        return;
      }
      if (event?.type === 'assistant/message') {
        const entry = stateOf(sessionId);
        const answer = textOfEventData(event.data);
        if (answer === '' || entry.lastUser === '') return;
        capturePair(sessionId, entry.lastUser, answer);
        entry.lastUser = '';
      }
    } catch (error) {
      log(`处理会话事件失败：${error?.message ?? String(error)}`);
    }
  });

  ctx.effect(
    () => () => {
      for (const record of installed.values()) {
        try {
          record.dispose?.();
        } catch {
          /* 忽略 */
        }
      }
      installed.clear();
      state.clear();
    },
    'tdai-bridge.dispose()',
  );
}
