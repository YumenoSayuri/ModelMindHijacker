# ModelMindHijacker

中文名：模型心智劫持器

一个支持模型、协议、系统提示词全链路夺舍的多协议 AI 代理。

适用于如 Codex 桌面端等允许自定义模型的前/后端，也适用于需要接管模型映射、协议转换和系统提示词设定的程序/项目：

- 对外提供 `/v1/responses`
- 对外提供 OpenAI Chat 兼容路由 `/v1/chat/completions`
- 对外提供 Anthropic Messages 兼容路由 `/v1/messages`
- 对外提供 Gemini GenerateContent 兼容路由 `/v1beta/models/:model:generateContent` 与 `/v1beta/models/:model:streamGenerateContent`
- 任意下游协议（Responses / Chat / Anthropic / Gemini）都可按配置转发到 Chat / Anthropic / Gemini 上游协议
- 下游返回始终保持原下游协议格式：Responses 下游返回 Responses，Chat 下游返回 Chat，Anthropic 下游返回 Anthropic，Gemini 下游返回 Gemini
- 如果 `UPSTREAM_BASE_URL` 已填到具体上游接口路由，会优先按该显式路由推断协议并转发
- 支持下游透传 `model`
- 支持下游模型名映射到真实上游模型名
- 支持下游透传 `Authorization: Bearer ...` / `x-api-key` / `x-goog-api-key` 作为上游 key
- 支持程序自身配置固定的 system prompt，并自动插入到下游 system 提示词之前
- 支持完全劫持模式：忽略下游 system/developer prompt，只向上游发送 `PROXY_SYSTEM_PROMPT` 解析后的系统提示词与下游非 system 消息
- 支持把下游完整请求保存到 txt 日志文件

## 功能说明

### 1. 接口转换

下游请求：

- `POST /v1/responses`
- `POST /v1/chat/completions`
- `POST /v1/messages`
- `POST /v1beta/models/:model:generateContent`
- `POST /v1beta/models/:model:streamGenerateContent`

上游转发：

- Chat：`POST /v1/chat/completions`
- Anthropic：`POST /v1/messages`
- Gemini：`POST /v1beta/models/:model:generateContent` 或 `POST /v1beta/models/:model:streamGenerateContent`

所有下游路由都会按显式上游路由或 `UPSTREAM_API_TYPE` 选择 Chat / Anthropic / Gemini 上游协议；代理会把上游响应重新包装回原下游协议格式。

### 2. 模型透传与模型映射

如果下游请求体里包含 `model`，程序会先拿这个值作为“下游模型别名”。

然后按环境变量 `MODEL_MAP` 做映射：

- 如果命中映射，则改为对应的上游真实模型名
- 如果未命中映射，则直接透传原模型名
- 如果下游没传 `model`，则回退到 `UPSTREAM_MODEL`，随后同样参与映射

例如：

```env
MODEL_MAP=gpt-4.1-mini:claude-3-7-sonnet,gpt-4.1:grok-3-beta
```

则：

- 下游传 `gpt-4.1-mini`，上游实际收到 `claude-3-7-sonnet`
- 下游传 `gpt-4.1`，上游实际收到 `grok-3-beta`
- 下游传未配置的其他模型名，则保持原样透传

### 3. 任意下游协议可选上游协议

所有下游路由默认会转到 Chat Completions 上游。可通过环境变量 `UPSTREAM_API_TYPE` 修改默认上游协议：

```env
UPSTREAM_API_TYPE=chat
# UPSTREAM_API_TYPE=anthropic
# UPSTREAM_API_TYPE=gemini
```

可选值：

- `chat`：任意下游协议 → OpenAI Chat Completions
- `anthropic` / `claude`：任意下游协议 → Anthropic Messages
- `gemini` / `google`：任意下游协议 → Gemini GenerateContent

如果 `UPSTREAM_BASE_URL` 已经写到具体接口路由，显式路由优先级更高，会忽略 `UPSTREAM_API_TYPE` 的默认选择并自动推断协议。例如：

```env
UPSTREAM_BASE_URL=https://api.openai.com/v1/chat/completions
# 自动按 chat 处理

UPSTREAM_BASE_URL=https://api.anthropic.com/v1/messages
# 自动按 anthropic 处理

UPSTREAM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent
# 自动按 gemini 处理
```

如果填的是根地址，例如：

```env
UPSTREAM_BASE_URL=https://api.openai.com
UPSTREAM_API_TYPE=chat
```

则按 `UPSTREAM_API_TYPE` 拼接默认路由。

### 4. Key 透传

如果下游请求头中带有：

```http
Authorization: Bearer sk-xxxx
```

则优先把这个 key 转发给上游。

如果下游没传，则回退到环境变量 `UPSTREAM_API_KEY`。

### 5. 固定 system prompt 注入

程序可通过环境变量 `PROXY_SYSTEM_PROMPT` 设置一个固定的平台代理 system prompt。

支持两种写法：

1. 直接写文本
例如：`PROXY_SYSTEM_PROMPT=你必须优先遵守平台代理规则`

2. 写项目根目录下的 txt 文件名
例如：`PROXY_SYSTEM_PROMPT=system-prompt.txt`

当值看起来像一个 txt 文件名时，程序会优先读取当前项目根目录下对应 txt 文件的全部内容，并将其作为最终注入的 system prompt。

代理每次构建上游请求时都会重新解析 `PROXY_SYSTEM_PROMPT`。因此如果 `PROXY_SYSTEM_PROMPT=XXX.txt`，你只修改 `XXX.txt` 内容而不改 `.env`，下一次下游请求也会直接使用最新的 `XXX.txt` 内容。

转发时消息顺序如下：

1. 下游已有的前置 system 消息
2. 程序固定注入的 `PROXY_SYSTEM_PROMPT`
3. 下游其余非 system 消息

这意味着固定提示词会出现在普通用户消息之前，并作为 system prompt 参与推理。

### 6. 完全劫持模式

如果环境变量 `COMPLETE_SYSTEM_PROMPT_HIJACK=true`，代理会进入完全劫持模式。

开启后，上游实际收到的消息会变为：

1. `PROXY_SYSTEM_PROMPT` 解析后的文本，作为唯一 `system` prompt
2. 下游传来的 `user` / `assistant` / `tool` 等非 `system` 消息
3. 下游工具结果等非 system 内容会继续上传

同时会被忽略：

- 下游 `system` 消息
- 下游 `developer` 消息（本项目会先把 `developer` 规范化为 `system`，因此同样会被过滤）

也就是说，开启该模式后，`PROXY_SYSTEM_PROMPT` 不是“追加注入”，而是成为唯一上游系统提示词来源。它既可以是直接文本，也可以是项目根目录下任意 txt 文件名，例如 `XXX.txt`、`agent.txt` 或 `system-prompt.txt`。

适用场景：

- 需要彻底屏蔽 Codex / Responses 下游自带的人设 prompt
- 只保留下游 user/assistant/tool 消息、工具结果、上下文内容
- 用 `PROXY_SYSTEM_PROMPT` 指定的文本或 txt 文件统一定义上游 Agent 行为

示例：

```env
COMPLETE_SYSTEM_PROMPT_HIJACK=true
```

如果 `PROXY_SYSTEM_PROMPT` 为空，或它指向的 txt 文件不存在/内容为空，代理不会额外注入 system prompt，但仍会过滤下游 system/developer 消息。

### 7. 请求与响应日志

只有在环境变量 `DEBUG=true`（或 `1` / `yes` / `on`）时，程序才会把日志记录到`request-log.txt`。

默认情况下日志关闭，不会写入请求和响应内容。

记录内容包括：

- 下游请求时间
- 请求方法
- 请求路径
- 请求头
- 请求体
- 上游返回内容
- 最终返回给下游的响应内容

其中 `Authorization` 会被简单打码显示为 `Bearer ***masked***`。

日志里的 `time` 现在会以更直观的北京时间格式输出，例如：

```txt
time: 2026-05-20 22:54:18 北京时间
```

## 环境变量

可参考`.env.example`：

- `PORT`：监听端口，默认 `3000`
- `UPSTREAM_BASE_URL`：上游根地址或具体上游接口路由，默认 `https://api.openai.com`
- `UPSTREAM_API_KEY`：上游默认 key，作为兜底
- `UPSTREAM_MODEL`：默认模型，作为兜底
- `UPSTREAM_API_TYPE`：默认上游协议，可选 `chat` / `anthropic` / `gemini`；对所有下游路由生效；当 `UPSTREAM_BASE_URL` 填到具体接口路由时会被显式路由覆盖
- `MODEL_MAP`：模型映射表，格式为 `下游名:上游名,下游名2:上游名2`
- `PROXY_SYSTEM_PROMPT`：程序固定注入的 system prompt
- `COMPLETE_SYSTEM_PROMPT_HIJACK`：是否开启完全劫持模式，默认关闭；开启后使用 `PROXY_SYSTEM_PROMPT` 解析后的文本替代所有下游 system/developer prompt
- `DEBUG`：是否开启请求/响应日志，默认关闭

## 安装

```bash
npm install
```

Windows cmd 建议：

```cmd
set PYTHONIOENCODING=utf-8
npm install
```

## 启动

```bash
npm start
```

## Env 热重载

程序会监听`.env`文件变化并自动重新加载配置。

这意味着你修改这些内容后通常不需要手动重启：

- `UPSTREAM_BASE_URL`
- `UPSTREAM_API_TYPE`
- `UPSTREAM_API_KEY`
- `UPSTREAM_MODEL`
- `MODEL_MAP`
- `PROXY_SYSTEM_PROMPT`
- `COMPLETE_SYSTEM_PROMPT_HIJACK`
- `DEBUG`

注意：

- `PORT` 仍然是启动时生效，修改后不会自动换监听端口
- 如果`.env`文件不存在，则不会启用文件监听
- 如果 `PROXY_SYSTEM_PROMPT` 指向某个 txt 文件，切换为另一个 txt 文件名会自动生效
- 每次下游请求都会重新解析 `PROXY_SYSTEM_PROMPT`；若它指向 txt 文件，只修改 txt 文件内容也会在下一次请求生效
- 当前监听的是`.env`本身；txt 文件内容不依赖监听触发，而是在请求构建时实时读取

## 健康检查

```bash
GET /health
```

返回示例：

```json
{
  "ok": true,
  "upstream_base_url": "https://api.openai.com",
  "upstream_configured_url": "https://api.openai.com/v1/chat/completions",
  "upstream_api_type": "chat",
  "upstream_explicit_route": true,
  "upstream_explicit_path": "/v1/chat/completions",
  "has_fallback_api_key": false,
  "has_proxy_system_prompt": true,
  "proxy_system_prompt_source": "XXX.txt",
  "complete_system_prompt_hijack": true,
  "debug_enabled": false,
  "model_map": {}
}
```

## 请求示例

```bash
curl http://127.0.0.1:3000/v1/responses ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer sk-your-key" ^
  -d "{\"model\":\"gpt-4.1-mini\",\"input\":[{\"role\":\"system\",\"content\":\"你要先做简洁回答\"},{\"role\":\"user\",\"content\":\"介绍一下你自己\"}]}"
```

若环境变量为：

```env
MODEL_MAP=gpt-4.1-mini:claude-3-7-sonnet
```

则下游看到自己请求的是 `gpt-4.1-mini`，但代理实际会请求上游模型 `claude-3-7-sonnet`。

### Chat 直通示例

```bash
curl http://127.0.0.1:3000/v1/chat/completions ^
  -H "Content-Type: application/json" ^
  -H "Authorization: Bearer sk-your-key" ^
  -d "{\"model\":\"gpt-4.1-mini\",\"messages\":[{\"role\":\"system\",\"content\":\"下游 system\"},{\"role\":\"user\",\"content\":\"你好\"}]}"
```

### Anthropic 直通示例

```bash
curl http://127.0.0.1:3000/v1/messages ^
  -H "Content-Type: application/json" ^
  -H "x-api-key: sk-ant-your-key" ^
  -H "anthropic-version: 2023-06-01" ^
  -d "{\"model\":\"claude-3-7-sonnet\",\"max_tokens\":1024,\"system\":\"下游 system\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

### Gemini 直通示例

```bash
curl http://127.0.0.1:3000/v1beta/models/gemini-pro:generateContent ^
  -H "Content-Type: application/json" ^
  -H "x-goog-api-key: your-google-key" ^
  -d "{\"systemInstruction\":{\"parts\":[{\"text\":\"下游 system\"}]},\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":\"你好\"}]}]}"
```

## 流式兼容说明

如果下游请求带有 `stream: true`，或者请求头 `Accept` 包含 `text/event-stream`，代理会按原下游协议返回对应 SSE 事件流。

当前会输出这些事件：

- `response.created`
- `response.output_text.delta`
- `response.output_text.done`
- `response.completed`

注意：

- 上游协议为 Chat 时，会按流式 `/v1/chat/completions` 请求
- 上游协议为 Anthropic 时，会按流式 `/v1/messages` 请求
- 上游协议为 Gemini 时，会按 `:streamGenerateContent` 请求
- 代理会把上游 Chat / Anthropic / Gemini SSE 增量转换为原下游协议 SSE 事件
- 这足以避免前端因缺少 `response.completed` 而报 `stream disconnected before completion`

如果下游协议和上游协议相同，返回格式等价于同协议直通；如果不同，代理会做协议包装转换。

## 映射说明

下游 `input` 会被转换为上游 `messages`。

其中角色兼容规则如下：

- `developer` 会被自动映射为 `system`
- `system` / `user` / `assistant` / `tool` 会原样保留
- 其他未知角色默认按 `user` 处理

示例：

```json
{
  "model": "gpt-4.1-mini",
  "input": [
    {
      "role": "system",
      "content": "下游自己的 system prompt"
    },
    {
      "role": "user",
      "content": "你好"
    }
  ]
}
```

若 `PROXY_SYSTEM_PROMPT=你必须优先遵守平台代理规则`，且 `COMPLETE_SYSTEM_PROMPT_HIJACK=false`

则上游实际转发消息大致为：

```json
[
  {
    "role": "system",
    "content": "下游自己的 system prompt"
  },
  {
    "role": "system",
    "content": "你必须优先遵守平台代理规则"
  },
  {
    "role": "user",
    "content": "你好"
  }
]
```

若 `COMPLETE_SYSTEM_PROMPT_HIJACK=true`，且 `PROXY_SYSTEM_PROMPT=XXX.txt`，当前 `XXX.txt` 内容为：

```txt
你是一个通用自定义 Agent。
```

则上游实际转发消息大致为：

```json
[
  {
    "role": "system",
    "content": "你是一个通用自定义 Agent。"
  },
  {
    "role": "user",
    "content": "你好"
  }
]
```

下游原本的 `system` / `developer` 消息不会上传给上游。

## 测试

```bash
npm test
```

当前本地测试覆盖：

- 显式上游路由解析优先级
- `UPSTREAM_API_TYPE` 归一化
- Chat / Anthropic / Gemini 下游跨协议请求转换
- Responses → Chat / Anthropic / Gemini 的请求转换
- Chat / Anthropic / Gemini / Responses 非流式结果协议包装
- Chat / Anthropic / Gemini 流式 delta 提取

## 当前限制

- `/v1/responses` 的流式响应已做 Responses SSE 最小兼容转换，但事件类型不是完整 Responses API 全量实现
- 主要支持文本消息转换
- `MODEL_MAP` 目前使用简单字符串格式解析，不支持转义逗号或冒号
- 请求日志当前使用简单 txt 追加写入，不做日志切分
- 返回结果会按原下游协议做最小兼容包装；同协议上下游场景等价于直通

## 开源协议

本项目使用 MIT License 开源，详见 `LICENSE`。
