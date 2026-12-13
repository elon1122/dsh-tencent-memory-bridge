# dsh-tencent-memory-bridge

[TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（腾讯云数据库团队开源的分层记忆服务）官方只支持 OpenClaw 与 Hermes，DeepSeek Harness（DSH）用户一直用不上。这个桥就是补这个空档——一个文件、不改官方代码，让 DSH 也能接上它。

- **捕获**：每条用户/助手消息成对写入网关 `/v2/conversation/add`，由网关侧自动提炼成记忆。
- **召回**：收到用户消息时查 `/v2/atomic/search`，结果缓存在内存，注入下一轮提示词。
- **零依赖**：纯 Node.js，不 import 任何第三方包。

> ⚠️ 免责声明：这是**个人非官方**项目，与腾讯云、DeepSeek 官方无关。请只连接你自己的记忆网关与账号，凭据自备、各连各的库。作者不对数据内容承担任何责任。

## 配置

在 `apply(ctx, config)` 里传配置，代码里不写死任何路径或凭据：

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `baseUrl` | TencentDB Agent Memory 网关地址 | `http://127.0.0.1:8420` |
| `token` | Bearer 令牌；留空则不带 `Authorization` 头 | 空 |
| `serviceId` | 网关服务标识（`x-tdai-service-id` 头） | `dsh-standard` |
| `dataDir` | 记忆数据目录，用于读 `persona.md` 注入画像；留空则不注入 | 空 |
| `presets` | 允许注入的预设白名单 | `['standard','cordis','ptc']` |

## 用法

```js
import apply from 'dsh-tencent-memory-bridge';

apply(ctx, {
  baseUrl: process.env.TDAI_BASE_URL || 'http://127.0.0.1:8420',
  token: process.env.TDAI_TOKEN,       // 从环境变量读，别写进代码
  dataDir: process.env.TDAI_DATA_DIR,  // 你本机的记忆数据目录
});
```

| 环境变量 | 说明 |
| --- | --- |
| `TDAI_BASE_URL` | 网关地址 |
| `TDAI_TOKEN` | Bearer 令牌 |
| `TDAI_DATA_DIR` | 记忆数据目录（含 `persona.md` 与 `scene_blocks/`） |

## 注意

- `systemPrompt.context` 的 text provider 必须**同步、且绝不抛错**；所有监听器内也不抛错。
- 认不出身份（`composedPreset` 返回 undefined）时不注入画像/召回；所有会话的对话默认都会捕获并发送到你配置的网关。
- `baseUrl` 目前仅支持 http；配置 https 地址将不可用。
- 令牌、密钥、个人数据一律不要提交进仓库。

## License

MIT
