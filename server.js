require('dotenv').config();
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const express = require('express');

const app = express();
app.use(express.json({ limit: '2mb' }));

const envFilePath = path.join(__dirname, '.env');
const requestLogPath = path.join(__dirname, 'request-log.txt');

function parseBooleanEnv(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function resolveProxySystemPrompt(rawValue) {
  const trimmedValue = String(rawValue || '').trim();

  if (!trimmedValue) {
    return '';
  }

  if (/^[^\\\/:*?"<>|\r\n]+\.txt$/i.test(trimmedValue)) {
    const txtFilePath = path.join(__dirname, trimmedValue);

    if (fs.existsSync(txtFilePath) && fs.statSync(txtFilePath).isFile()) {
      return fs.readFileSync(txtFilePath, 'utf8').trim();
    }
  }

  return trimmedValue;
}

function normalizeUpstreamApiType(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'anthropic' || normalized === 'claude') {
    return 'anthropic';
  }
  if (normalized === 'gemini' || normalized === 'google') {
    return 'gemini';
  }
  return 'chat';
}

function parseConfiguredUpstream(rawBaseUrl, fallbackApiType) {
  const cleaned = String(rawBaseUrl || 'https://api.openai.com').trim().replace(/\/+$/, '');
  const lower = cleaned.toLowerCase();
  const explicitRoutes = [
    { type: 'chat', marker: '/v1/chat/completions' },
    { type: 'anthropic', marker: '/v1/messages' }
  ];

  for (const route of explicitRoutes) {
    const index = lower.indexOf(route.marker);
    if (index !== -1) {
      return {
        baseUrl: cleaned.slice(0, index),
        explicitPath: cleaned.slice(index),
        apiType: route.type,
        explicitRoute: true,
        configuredUrl: cleaned
      };
    }
  }

  const geminiIndex = lower.search(/\/v1beta\/models\/.+:(generatecontent|streamgeneratecontent)$/);
  if (geminiIndex !== -1) {
    return {
      baseUrl: cleaned.slice(0, geminiIndex),
      explicitPath: cleaned.slice(geminiIndex),
      apiType: 'gemini',
      explicitRoute: true,
      configuredUrl: cleaned
    };
  }

  return {
    baseUrl: cleaned,
    explicitPath: '',
    apiType: fallbackApiType,
    explicitRoute: false,
    configuredUrl: cleaned
  };
}

function getCurrentProxySystemPrompt() {
  const currentPrompt = resolveProxySystemPrompt(runtimeConfig.proxySystemPromptSource);

  if (currentPrompt) {
    return currentPrompt;
  }

  return runtimeConfig.proxySystemPrompt || '';
}

function loadRuntimeConfig() {
  const envFromFile = fs.existsSync(envFilePath) ? dotenv.parse(fs.readFileSync(envFilePath, 'utf8')) : {};
  const mergedEnv = { ...process.env, ...envFromFile };
  const completeSystemPromptHijack = parseBooleanEnv(mergedEnv.COMPLETE_SYSTEM_PROMPT_HIJACK);
  const upstreamApiType = normalizeUpstreamApiType(mergedEnv.UPSTREAM_API_TYPE);
  const upstream = parseConfiguredUpstream(mergedEnv.UPSTREAM_BASE_URL, upstreamApiType);

  return {
    port: Number(mergedEnv.PORT || 3000),
    upstreamBaseUrl: upstream.baseUrl,
    upstreamConfiguredUrl: upstream.configuredUrl,
    upstreamExplicitPath: upstream.explicitPath,
    upstreamExplicitRoute: upstream.explicitRoute,
    upstreamApiType: upstream.apiType,
    fallbackApiKey: mergedEnv.UPSTREAM_API_KEY || '',
    fallbackModel: mergedEnv.UPSTREAM_MODEL || 'gpt-4.1-mini',
    proxySystemPrompt: resolveProxySystemPrompt(mergedEnv.PROXY_SYSTEM_PROMPT),
    proxySystemPromptSource: String(mergedEnv.PROXY_SYSTEM_PROMPT || '').trim(),
    completeSystemPromptHijack,
    modelMap: parseModelMap(mergedEnv.MODEL_MAP || ''),
    debugEnabled: parseBooleanEnv(mergedEnv.DEBUG)
  };
}

let runtimeConfig = loadRuntimeConfig();

function reloadRuntimeConfig() {
  try {
    runtimeConfig = loadRuntimeConfig();
    console.log(`[config] Reloaded .env at ${formatLocalTime()}`);
  } catch (error) {
    console.error(`[config] Failed to reload .env: ${error.message}`);
  }
}

function parseModelMap(raw) {
  if (!raw || typeof raw !== 'string') {
    return {};
  }

  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .reduce((acc, pair) => {
      const separatorIndex = pair.indexOf(':');
      if (separatorIndex === -1) {
        return acc;
      }

      const alias = pair.slice(0, separatorIndex).trim();
      const target = pair.slice(separatorIndex + 1).trim();

      if (alias && target) {
        acc[alias] = target;
      }

      return acc;
    }, {});
}

function resolveUpstreamModel(requestedModel) {
  const candidate = requestedModel || runtimeConfig.fallbackModel;
  return runtimeConfig.modelMap[candidate] || candidate;
}

function normalizeTextContent(content) {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }

        if (item && typeof item === 'object') {
          if (item.type === 'text' && typeof item.text === 'string') {
            return item.text;
          }

          if (item.type === 'input_text' && typeof item.text === 'string') {
            return item.text;
          }
        }

        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  return '';
}

function normalizeMessageRole(role) {
  if (!role) {
    return null;
  }

  if (role === 'developer') {
    return 'system';
  }

  if (role === 'system' || role === 'user' || role === 'assistant' || role === 'tool') {
    return role;
  }

  return 'user';
}

function extractMessagesFromResponsesInput(input) {
  if (typeof input === 'string') {
    return [{ role: 'user', content: input }];
  }

  if (!Array.isArray(input)) {
    return [];
  }

  const messages = [];

  for (const item of input) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const role = normalizeMessageRole(item.role || (item.type === 'message' ? 'user' : null));
    const content = normalizeTextContent(item.content);

    if (role && content) {
      messages.push({ role, content });
      continue;
    }

    if (item.type === 'message' && Array.isArray(item.content)) {
      const nestedContent = normalizeTextContent(item.content);
      if (nestedContent) {
        messages.push({
          role: normalizeMessageRole(item.role || 'user'),
          content: nestedContent
        });
      }
    }
  }

  return messages;
}

function getMessageRole(message) {
  return normalizeMessageRole(message?.role);
}

function isSystemLikeRole(role) {
  return role === 'system' || role === 'developer';
}

function buildUpstreamMessages(messages) {
  const normalizedMessages = Array.isArray(messages) ? [...messages] : [];
  const proxySystemPrompt = getCurrentProxySystemPrompt();

  if (runtimeConfig.completeSystemPromptHijack) {
    const nonSystemMessages = normalizedMessages.filter((message) => !isSystemLikeRole(message.role));
    const hijackSystemMessages = proxySystemPrompt
      ? [{ role: 'system', content: proxySystemPrompt }]
      : [];

    return [...hijackSystemMessages, ...nonSystemMessages];
  }

  if (!proxySystemPrompt) {
    return normalizedMessages;
  }

  const injected = { role: 'system', content: proxySystemPrompt };
  const firstNonSystemIndex = normalizedMessages.findIndex((message) => message.role !== 'system');

  if (firstNonSystemIndex === -1) {
    return [injected, ...normalizedMessages];
  }

  return [
    ...normalizedMessages.slice(0, firstNonSystemIndex),
    injected,
    ...normalizedMessages.slice(firstNonSystemIndex)
  ];
}

function buildOpenAiChatMessages(messages) {
  const normalizedMessages = Array.isArray(messages)
    ? messages
        .filter((message) => message && typeof message === 'object')
        .map((message) => {
          const role = getMessageRole(message);
          return role ? { ...message, role } : { ...message };
        })
    : [];
  const proxySystemPrompt = getCurrentProxySystemPrompt();

  if (runtimeConfig.completeSystemPromptHijack) {
    const nonSystemMessages = normalizedMessages.filter((message) => !isSystemLikeRole(message.role));
    const hijackSystemMessages = proxySystemPrompt
      ? [{ role: 'system', content: proxySystemPrompt }]
      : [];

    return [...hijackSystemMessages, ...nonSystemMessages];
  }

  if (!proxySystemPrompt) {
    return normalizedMessages;
  }

  const injected = { role: 'system', content: proxySystemPrompt };
  const firstNonSystemIndex = normalizedMessages.findIndex((message) => message.role !== 'system');

  if (firstNonSystemIndex === -1) {
    return [injected, ...normalizedMessages];
  }

  return [
    ...normalizedMessages.slice(0, firstNonSystemIndex),
    injected,
    ...normalizedMessages.slice(firstNonSystemIndex)
  ];
}

function toOpenAiChatBody(body, options = {}) {
  return {
    ...body,
    model: resolveUpstreamModel(body.model),
    messages: buildOpenAiChatMessages(body.messages),
    stream: options.stream === true
  };
}

function stringifyAnthropicSystem(systemValue) {
  if (!systemValue) {
    return '';
  }

  if (typeof systemValue === 'string') {
    return systemValue;
  }

  if (Array.isArray(systemValue)) {
    return systemValue
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }

        if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
          return item.text;
        }

        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  return '';
}

function buildAnthropicSystem(systemValue) {
  const proxySystemPrompt = getCurrentProxySystemPrompt();

  if (runtimeConfig.completeSystemPromptHijack) {
    return proxySystemPrompt || undefined;
  }

  const originalSystem = stringifyAnthropicSystem(systemValue);

  if (originalSystem && proxySystemPrompt) {
    return `${originalSystem}\n\n${proxySystemPrompt}`;
  }

  return originalSystem || proxySystemPrompt || undefined;
}

function buildAnthropicMessages(messages) {
  const normalizedMessages = Array.isArray(messages) ? [...messages] : [];

  if (!runtimeConfig.completeSystemPromptHijack) {
    return normalizedMessages;
  }

  return normalizedMessages.filter((message) => !isSystemLikeRole(message?.role));
}

function toAnthropicMessagesBody(body) {
  const nextBody = {
    ...body,
    model: resolveUpstreamModel(body.model),
    messages: buildAnthropicMessages(body.messages)
  };
  const system = buildAnthropicSystem(body.system);

  if (system) {
    nextBody.system = system;
  } else {
    delete nextBody.system;
  }

  return nextBody;
}

function geminiTextPart(text) {
  return {
    parts: [{ text }]
  };
}

function stringifyGeminiSystemInstruction(systemInstruction) {
  if (!systemInstruction || typeof systemInstruction !== 'object') {
    return '';
  }

  const parts = Array.isArray(systemInstruction.parts) ? systemInstruction.parts : [];
  return parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function buildGeminiSystemInstruction(systemInstruction) {
  const proxySystemPrompt = getCurrentProxySystemPrompt();

  if (runtimeConfig.completeSystemPromptHijack) {
    return proxySystemPrompt ? geminiTextPart(proxySystemPrompt) : undefined;
  }

  const originalSystem = stringifyGeminiSystemInstruction(systemInstruction);
  const mergedSystem = [originalSystem, proxySystemPrompt].filter(Boolean).join('\n\n');

  return mergedSystem ? geminiTextPart(mergedSystem) : systemInstruction;
}

function buildGeminiContents(contents) {
  const normalizedContents = Array.isArray(contents) ? [...contents] : [];

  if (!runtimeConfig.completeSystemPromptHijack) {
    return normalizedContents;
  }

  return normalizedContents.filter((content) => !isSystemLikeRole(content?.role));
}

function buildGeminiGeneratePath(model, stream) {
  const upstreamModel = encodeURIComponent(resolveUpstreamModel(model));
  return `/v1beta/models/${upstreamModel}:${stream ? 'streamGenerateContent' : 'generateContent'}`;
}

function toGeminiGenerateContentBody(body) {
  const nextBody = {
    ...body,
    contents: buildGeminiContents(body.contents)
  };
  const systemInstruction = buildGeminiSystemInstruction(body.systemInstruction);

  if (systemInstruction) {
    nextBody.systemInstruction = systemInstruction;
  } else {
    delete nextBody.systemInstruction;
  }

  return nextBody;
}

function resolveResponsesUpstreamEndpoint({ model, stream }) {
  if (runtimeConfig.upstreamExplicitRoute) {
    let explicitPath = runtimeConfig.upstreamExplicitPath;

    if (runtimeConfig.upstreamApiType === 'gemini' && stream) {
      explicitPath = explicitPath.replace(/:generateContent$/i, ':streamGenerateContent');
    }

    return {
      apiType: runtimeConfig.upstreamApiType,
      path: explicitPath,
      url: `${runtimeConfig.upstreamBaseUrl}${explicitPath}`
    };
  }

  if (runtimeConfig.upstreamApiType === 'anthropic') {
    return {
      apiType: 'anthropic',
      path: '/v1/messages',
      url: `${runtimeConfig.upstreamBaseUrl}/v1/messages`
    };
  }

  if (runtimeConfig.upstreamApiType === 'gemini') {
    const path = buildGeminiGeneratePath(model, stream);
    return {
      apiType: 'gemini',
      path,
      url: `${runtimeConfig.upstreamBaseUrl}${path}`
    };
  }

  return {
    apiType: 'chat',
    path: '/v1/chat/completions',
    url: `${runtimeConfig.upstreamBaseUrl}/v1/chat/completions`
  };
}

function toChatCompletionsBody(body, options = {}) {
  const inputMessages = extractMessagesFromResponsesInput(body.input);
  const finalMessages = buildUpstreamMessages(inputMessages);
  const model = resolveUpstreamModel(body.model);

  return {
    model,
    messages: finalMessages,
    temperature: body.temperature,
    top_p: body.top_p,
    max_tokens: body.max_output_tokens,
    stream: options.stream === true
  };
}

function toAnthropicBodyFromResponses(body, options = {}) {
  const inputMessages = extractMessagesFromResponsesInput(body.input);
  const systemMessages = buildUpstreamMessages(inputMessages).filter((message) => message.role === 'system');
  const nonSystemMessages = buildUpstreamMessages(inputMessages)
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content
    }));

  const anthropicBody = {
    model: resolveUpstreamModel(body.model),
    messages: nonSystemMessages,
    max_tokens: body.max_output_tokens || body.max_tokens || 4096,
    temperature: body.temperature,
    top_p: body.top_p,
    stream: options.stream === true
  };

  const system = systemMessages.map((message) => message.content).filter(Boolean).join('\n\n');
  if (system) {
    anthropicBody.system = system;
  }

  return anthropicBody;
}

function toGeminiBodyFromResponses(body) {
  const inputMessages = extractMessagesFromResponsesInput(body.input);
  const finalMessages = buildUpstreamMessages(inputMessages);
  const systemText = finalMessages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .filter(Boolean)
    .join('\n\n');

  const contents = finalMessages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }]
    }));

  const geminiBody = {
    contents,
    generationConfig: {}
  };

  if (typeof body.temperature !== 'undefined') {
    geminiBody.generationConfig.temperature = body.temperature;
  }

  if (typeof body.top_p !== 'undefined') {
    geminiBody.generationConfig.topP = body.top_p;
  }

  if (typeof body.max_output_tokens !== 'undefined') {
    geminiBody.generationConfig.maxOutputTokens = body.max_output_tokens;
  }

  if (systemText) {
    geminiBody.systemInstruction = geminiTextPart(systemText);
  }

  if (Object.keys(geminiBody.generationConfig).length === 0) {
    delete geminiBody.generationConfig;
  }

  return geminiBody;
}

function buildProtocolBodyFromMessages(apiType, { model, messages, temperature, topP, maxTokens, stream }) {
  const upstreamModel = resolveUpstreamModel(model);

  if (apiType === 'anthropic') {
    const finalMessages = buildUpstreamMessages(messages);
    const system = finalMessages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .filter(Boolean)
      .join('\n\n');

    const anthropicBody = {
      model: upstreamModel,
      messages: finalMessages
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role === 'assistant' ? 'assistant' : 'user',
          content: message.content
        })),
      max_tokens: maxTokens || 4096,
      temperature,
      top_p: topP,
      stream: stream === true
    };

    if (system) {
      anthropicBody.system = system;
    }

    return anthropicBody;
  }

  if (apiType === 'gemini') {
    const finalMessages = buildUpstreamMessages(messages);
    const systemText = finalMessages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .filter(Boolean)
      .join('\n\n');

    const geminiBody = {
      contents: finalMessages
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }]
        })),
      generationConfig: {}
    };

    if (typeof temperature !== 'undefined') {
      geminiBody.generationConfig.temperature = temperature;
    }

    if (typeof topP !== 'undefined') {
      geminiBody.generationConfig.topP = topP;
    }

    if (typeof maxTokens !== 'undefined') {
      geminiBody.generationConfig.maxOutputTokens = maxTokens;
    }

    if (systemText) {
      geminiBody.systemInstruction = geminiTextPart(systemText);
    }

    if (Object.keys(geminiBody.generationConfig).length === 0) {
      delete geminiBody.generationConfig;
    }

    return geminiBody;
  }

  return {
    model: upstreamModel,
    messages: buildOpenAiChatMessages(messages),
    temperature,
    top_p: topP,
    max_tokens: maxTokens,
    stream: stream === true
  };
}

function buildGenericUpstreamRequest({ model, messages, temperature, topP, maxTokens, stream }) {
  const endpoint = resolveResponsesUpstreamEndpoint({ model, stream });

  return {
    endpoint,
    upstreamBody: buildProtocolBodyFromMessages(endpoint.apiType, {
      model,
      messages,
      temperature,
      topP,
      maxTokens,
      stream
    }),
    extraHeaders: endpoint.apiType === 'anthropic'
      ? { 'anthropic-version': '2023-06-01' }
      : {}
  };
}

function buildResponsesUpstreamRequest(body, options = {}) {
  const endpoint = resolveResponsesUpstreamEndpoint({
    model: body.model,
    stream: options.stream === true
  });

  if (endpoint.apiType === 'anthropic') {
    return {
      endpoint,
      upstreamBody: toAnthropicBodyFromResponses(body, options),
      extraHeaders: {
        'anthropic-version': '2023-06-01'
      }
    };
  }

  if (endpoint.apiType === 'gemini') {
    return {
      endpoint,
      upstreamBody: toGeminiBodyFromResponses(body),
      extraHeaders: {}
    };
  }

  return {
    endpoint,
    upstreamBody: toChatCompletionsBody(body, options),
    extraHeaders: {}
  };
}

function buildUpstreamHeaders(req, extraHeaders = {}) {
  const requestToken = extractBearerToken(req.headers.authorization);
  const upstreamApiKey = requestToken || runtimeConfig.fallbackApiKey;
  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders
  };

  if (upstreamApiKey) {
    headers.Authorization = `Bearer ${upstreamApiKey}`;
  }

  if (req.headers['x-api-key']) {
    headers['x-api-key'] = req.headers['x-api-key'];
  }

  if (req.headers['anthropic-version']) {
    headers['anthropic-version'] = req.headers['anthropic-version'];
  }

  if (req.headers['anthropic-beta']) {
    headers['anthropic-beta'] = req.headers['anthropic-beta'];
  }

  if (req.headers['x-goog-api-key']) {
    headers['x-goog-api-key'] = req.headers['x-goog-api-key'];
  }

  return { headers, upstreamApiKey };
}

function buildUpstreamUrl(upstreamPath) {
  if (/^https?:\/\//i.test(upstreamPath)) {
    return upstreamPath;
  }

  return `${runtimeConfig.upstreamBaseUrl}${upstreamPath}`;
}

function appendUpstreamSuccessLog({ req, upstreamUrl, upstreamResponse, upstreamRequestBody, upstreamResponsePayload }) {
  appendResponseLog({
    stage: 'success',
    status: upstreamResponse.status,
    downstream_url: req.originalUrl || req.url,
    upstream_url: upstreamUrl,
    upstream_request: upstreamRequestBody,
    upstream_response: upstreamResponsePayload
  });
}

async function sendRawUpstreamResponse(req, res, upstreamResponse, { upstreamUrl, upstreamRequestBody }) {
  res.status(upstreamResponse.status);

  upstreamResponse.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'content-encoding' || lowerKey === 'transfer-encoding' || lowerKey === 'content-length') {
      return;
    }

    res.setHeader(key, value);
  });

  if (!upstreamResponse.body) {
    const rawText = await upstreamResponse.text();
    appendUpstreamSuccessLog({
      req,
      upstreamUrl,
      upstreamResponse,
      upstreamRequestBody,
      upstreamResponsePayload: rawText
    });
    return res.send(rawText);
  }

  if (String(upstreamResponse.headers.get('content-type') || '').includes('text/event-stream')) {
    appendUpstreamSuccessLog({
      req,
      upstreamUrl,
      upstreamResponse,
      upstreamRequestBody,
      upstreamResponsePayload: '[stream passthrough]'
    });
  }

  for await (const chunk of upstreamResponse.body) {
    res.write(chunk);
  }

  return res.end();
}

async function proxyJsonToUpstream(req, res, { upstreamPath, upstreamBody, extraHeaders = {} }) {
  appendRequestLog(req, req.body || {});

  const { headers, upstreamApiKey } = buildUpstreamHeaders(req, extraHeaders);
  if (!upstreamApiKey && !headers['x-api-key'] && !headers['x-goog-api-key']) {
    return res.status(400).json({
      error: {
        message: 'Missing upstream API key. Provide Authorization Bearer token from downstream request or configure UPSTREAM_API_KEY.',
        type: 'invalid_request_error'
      }
    });
  }

  const upstreamUrl = buildUpstreamUrl(upstreamPath);
  let upstreamResponse;

  try {
    upstreamResponse = await fetch(upstreamUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody)
    });
  } catch (fetchError) {
    return res.status(502).json({
      error: {
        message: `Upstream fetch failed: ${fetchError.message}`,
        type: 'upstream_connection_error',
        upstream_url: upstreamUrl
      }
    });
  }

  return sendRawUpstreamResponse(req, res, upstreamResponse, {
    upstreamUrl,
    upstreamRequestBody: upstreamBody
  });
}

function extractBearerToken(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    return '';
  }

  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function maskSensitiveHeaders(headers) {
  const clonedHeaders = { ...(headers || {}) };

  if (typeof clonedHeaders.authorization === 'string' && clonedHeaders.authorization.trim()) {
    clonedHeaders.authorization = 'Bearer ***masked***';
  }

  return clonedHeaders;
}

function formatLocalTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} 北京时间`;
}

function appendLogSection(title, payload) {
  if (!runtimeConfig.debugEnabled) {
    return;
  }

  const logEntry = [
    `===== ${title} START =====`,
    `time: ${formatLocalTime()}`,
    JSON.stringify(payload, null, 2),
    `===== ${title} END =====`,
    ''
  ].join('\n');

  fs.appendFileSync(requestLogPath, `${logEntry}\n`, 'utf8');
}

function appendRequestLog(req, body) {
  appendLogSection('REQUEST', {
    method: req.method,
    url: req.originalUrl || req.url,
    headers: maskSensitiveHeaders(req.headers),
    body: body || {}
  });
}

function appendResponseLog(payload) {
  appendLogSection('RESPONSE', payload);
}

function buildResponsesUsage(usage) {
  return {
    input_tokens: usage?.prompt_tokens || 0,
    output_tokens: usage?.completion_tokens || 0,
    total_tokens: usage?.total_tokens || 0,
    input_tokens_details: usage?.prompt_tokens_details || {},
    output_tokens_details: usage?.completion_tokens_details || {}
  };
}

function buildResponsesOutput(content, raw) {
  return {
    id: raw.id || `resp_${Date.now()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: raw.model,
    output: [
      {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: content,
            annotations: []
          }
        ]
      }
    ],
    output_text: content,
    usage: buildResponsesUsage(raw.usage)
  };
}

function writeSseEvent(res, eventName, data) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function setResponsesStreamHeaders(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
}

function extractAnthropicText(raw) {
  if (typeof raw?.content?.[0]?.text === 'string') {
    return raw.content.map((item) => (typeof item.text === 'string' ? item.text : '')).join('');
  }

  return '';
}

function extractGeminiText(raw) {
  const parts = raw?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return '';
  }

  return parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
}

function buildChatCompletionsOutputFromProtocol(apiType, raw, fallbackModel) {
  const content = apiType === 'anthropic'
    ? extractAnthropicText(raw)
    : apiType === 'gemini'
      ? extractGeminiText(raw)
      : raw?.choices?.[0]?.message?.content || '';

  return {
    id: raw?.id || `chatcmpl_${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: raw?.model || fallbackModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content
        },
        finish_reason: 'stop'
      }
    ],
    usage: raw?.usage || {
      prompt_tokens: raw?.usageMetadata?.promptTokenCount || 0,
      completion_tokens: raw?.usageMetadata?.candidatesTokenCount || 0,
      total_tokens: raw?.usageMetadata?.totalTokenCount || 0
    }
  };
}

function buildAnthropicOutputFromProtocol(apiType, raw, fallbackModel) {
  const content = apiType === 'chat'
    ? raw?.choices?.[0]?.message?.content || ''
    : apiType === 'gemini'
      ? extractGeminiText(raw)
      : extractAnthropicText(raw);

  return {
    id: raw?.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: raw?.model || fallbackModel,
    content: [
      {
        type: 'text',
        text: content
      }
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: raw?.usage?.input_tokens || raw?.usage?.output_tokens
      ? raw.usage
      : {
        input_tokens: raw?.usage?.prompt_tokens || raw?.usageMetadata?.promptTokenCount || 0,
        output_tokens: raw?.usage?.completion_tokens || raw?.usageMetadata?.candidatesTokenCount || 0
      }
  };
}

function buildGeminiOutputFromProtocol(apiType, raw) {
  const content = apiType === 'chat'
    ? raw?.choices?.[0]?.message?.content || ''
    : apiType === 'anthropic'
      ? extractAnthropicText(raw)
      : extractGeminiText(raw);

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: content }]
        },
        finishReason: 'STOP',
        index: 0
      }
    ],
    usageMetadata: raw?.usageMetadata || {
      promptTokenCount: raw?.usage?.prompt_tokens || raw?.usage?.input_tokens || 0,
      candidatesTokenCount: raw?.usage?.completion_tokens || raw?.usage?.output_tokens || 0,
      totalTokenCount: raw?.usage?.total_tokens || ((raw?.usage?.input_tokens || 0) + (raw?.usage?.output_tokens || 0))
    }
  };
}

function buildResponsesOutputFromProtocol(apiType, raw, fallbackModel) {
  if (apiType === 'anthropic') {
    return buildResponsesOutput(extractAnthropicText(raw), {
      id: raw?.id,
      model: raw?.model || fallbackModel,
      usage: {
        prompt_tokens: raw?.usage?.input_tokens || 0,
        completion_tokens: raw?.usage?.output_tokens || 0,
        total_tokens: (raw?.usage?.input_tokens || 0) + (raw?.usage?.output_tokens || 0)
      }
    });
  }

  if (apiType === 'gemini') {
    return buildResponsesOutput(extractGeminiText(raw), {
      id: null,
      model: fallbackModel,
      usage: {
        prompt_tokens: raw?.usageMetadata?.promptTokenCount || 0,
        completion_tokens: raw?.usageMetadata?.candidatesTokenCount || 0,
        total_tokens: raw?.usageMetadata?.totalTokenCount || 0
      }
    });
  }

  return buildResponsesOutput(raw?.choices?.[0]?.message?.content || '', raw || { model: fallbackModel, usage: null, id: null });
}

function extractInputMessagesFromAnthropicBody(body) {
  const messages = Array.isArray(body.messages)
    ? body.messages.map((message) => ({
        role: normalizeMessageRole(message.role),
        content: normalizeTextContent(message.content)
      }))
    : [];

  const system = stringifyAnthropicSystem(body.system);
  return system ? [{ role: 'system', content: system }, ...messages] : messages;
}

function extractInputMessagesFromGeminiBody(body) {
  const messages = [];
  const system = stringifyGeminiSystemInstruction(body.systemInstruction);

  if (system) {
    messages.push({ role: 'system', content: system });
  }

  for (const content of Array.isArray(body.contents) ? body.contents : []) {
    messages.push({
      role: content.role === 'model' ? 'assistant' : normalizeMessageRole(content.role || 'user'),
      content: normalizeTextContent(content.parts)
    });
  }

  return messages.filter((message) => message.role && message.content);
}

function extractStreamDeltaByProtocol(apiType, eventJson) {
  if (apiType === 'anthropic') {
    return eventJson?.delta?.text || eventJson?.content_block?.text || '';
  }

  if (apiType === 'gemini') {
    const parts = eventJson?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) {
      return '';
    }

    return parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }

  return eventJson?.choices?.[0]?.delta?.content || '';
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function* iterateUpstreamSseJson(readableStream) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  for await (const chunk of readableStream) {
    buffer += decoder.decode(chunk, { stream: true });

    while (true) {
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) {
        break;
      }

      const line = buffer.slice(0, newlineIndex).trimEnd();
      buffer = buffer.slice(newlineIndex + 1);

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      if (!trimmed.startsWith('data:')) {
        continue;
      }

      const data = trimmed.slice('data:'.length).trim();
      if (data === '[DONE]') {
        return;
      }

      const json = safeJsonParse(data);
      if (json) {
        yield json;
      }
    }
  }
}

function buildBaseResponsesEnvelope({ model }) {
  return {
    id: `resp_${Date.now()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'in_progress',
    model,
    output: [
      {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: '',
            annotations: []
          }
        ]
      }
    ],
    output_text: '',
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0
    }
  };
}

// This is legacy "fake streaming": take a full responsePayload and emit SSE events once.
function sendResponsesStream(res, responsePayload) {
  const outputItem = responsePayload.output?.[0];
  const contentItem = outputItem?.content?.[0];
  const itemId = outputItem?.id || `msg_${Date.now()}`;
  const text = contentItem?.text || '';

  setResponsesStreamHeaders(res);

  writeSseEvent(res, 'response.created', {
    type: 'response.created',
    response: {
      id: responsePayload.id,
      object: 'response',
      created_at: responsePayload.created_at,
      status: 'in_progress',
      model: responsePayload.model,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0
      }
    }
  });

  writeSseEvent(res, 'response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: []
    }
  });

  writeSseEvent(res, 'response.content_part.added', {
    type: 'response.content_part.added',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text: ''
    }
  });

  writeSseEvent(res, 'response.output_text.delta', {
    type: 'response.output_text.delta',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    delta: text
  });

  writeSseEvent(res, 'response.output_text.done', {
    type: 'response.output_text.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    text
  });

  writeSseEvent(res, 'response.content_part.done', {
    type: 'response.content_part.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text
    }
  });

  writeSseEvent(res, 'response.output_item.done', {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text,
          annotations: []
        }
      ]
    }
  });

  writeSseEvent(res, 'response.completed', {
    type: 'response.completed',
    response: responsePayload
  });

  res.end();
}

async function sendResponsesStreamFromProtocol(res, upstreamResponse, { model, apiType }) {
  setResponsesStreamHeaders(res);

  const responsePayload = buildBaseResponsesEnvelope({ model });
  const itemId = responsePayload.output[0].id;

  writeSseEvent(res, 'response.created', {
    type: 'response.created',
    response: {
      id: responsePayload.id,
      object: 'response',
      created_at: responsePayload.created_at,
      status: 'in_progress',
      model: responsePayload.model,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0
      }
    }
  });

  writeSseEvent(res, 'response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: []
    }
  });

  writeSseEvent(res, 'response.content_part.added', {
    type: 'response.content_part.added',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text: ''
    }
  });

  let accumulatedText = '';
  let finalUsage = null;
  let finalUpstreamModel = model;

  for await (const eventJson of iterateUpstreamSseJson(upstreamResponse.body)) {
    const delta = extractStreamDeltaByProtocol(apiType, eventJson);
    if (typeof delta === 'string' && delta.length > 0) {
      accumulatedText += delta;

      writeSseEvent(res, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta
      });
    }

    if (eventJson?.usage) {
      finalUsage = eventJson.usage;
    }
    if (eventJson?.usageMetadata) {
      finalUsage = {
        prompt_tokens: eventJson.usageMetadata.promptTokenCount || 0,
        completion_tokens: eventJson.usageMetadata.candidatesTokenCount || 0,
        total_tokens: eventJson.usageMetadata.totalTokenCount || 0
      };
    }
    if (eventJson?.model) {
      finalUpstreamModel = eventJson.model;
    }
  }

  responsePayload.status = 'completed';
  responsePayload.model = finalUpstreamModel || responsePayload.model;
  responsePayload.output[0].content[0].text = accumulatedText;
  responsePayload.output_text = accumulatedText;

  if (finalUsage) {
    responsePayload.usage = buildResponsesUsage(finalUsage);
  }

  writeSseEvent(res, 'response.output_text.done', {
    type: 'response.output_text.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    text: accumulatedText
  });

  writeSseEvent(res, 'response.content_part.done', {
    type: 'response.content_part.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text: accumulatedText
    }
  });

  writeSseEvent(res, 'response.output_item.done', {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: accumulatedText,
          annotations: []
        }
      ]
    }
  });

  writeSseEvent(res, 'response.completed', {
    type: 'response.completed',
    response: responsePayload
  });

  res.end();
}

function writeChatSse(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function sendChatStreamFromProtocol(res, upstreamResponse, { model, apiType }) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  const id = `chatcmpl_${Date.now()}`;
  for await (const eventJson of iterateUpstreamSseJson(upstreamResponse.body)) {
    const delta = extractStreamDeltaByProtocol(apiType, eventJson);
    if (delta) {
      writeChatSse(res, {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: { content: delta }, finish_reason: null }]
      });
    }
  }

  writeChatSse(res, {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

async function sendAnthropicStreamFromProtocol(res, upstreamResponse, { apiType }) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  const messageId = `msg_${Date.now()}`;
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', content: [], model: runtimeConfig.fallbackModel, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
  res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);

  for await (const eventJson of iterateUpstreamSseJson(upstreamResponse.body)) {
    const delta = extractStreamDeltaByProtocol(apiType, eventJson);
    if (delta) {
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } })}\n\n`);
    }
  }

  res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
  res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n`);
  res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  res.end();
}

async function sendGeminiStreamFromProtocol(res, upstreamResponse, { apiType }) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  for await (const eventJson of iterateUpstreamSseJson(upstreamResponse.body)) {
    const delta = extractStreamDeltaByProtocol(apiType, eventJson);
    if (delta) {
      res.write(`data: ${JSON.stringify(buildGeminiOutputFromProtocol('chat', { choices: [{ message: { content: delta } }] }))}\n\n`);
    }
  }

  res.end();
}

async function sendResponsesStreamFromUpstream(res, upstreamResponse, { model }) {
  setResponsesStreamHeaders(res);

  const responsePayload = buildBaseResponsesEnvelope({ model });
  const itemId = responsePayload.output[0].id;

  writeSseEvent(res, 'response.created', {
    type: 'response.created',
    response: {
      id: responsePayload.id,
      object: 'response',
      created_at: responsePayload.created_at,
      status: 'in_progress',
      model: responsePayload.model,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0
      }
    }
  });

  writeSseEvent(res, 'response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: []
    }
  });

  writeSseEvent(res, 'response.content_part.added', {
    type: 'response.content_part.added',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text: ''
    }
  });

  let accumulatedText = '';
  let finalUsage = null;
  let finalUpstreamModel = model;

  for await (const eventJson of iterateUpstreamSseJson(upstreamResponse.body)) {
    const delta = eventJson?.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
      accumulatedText += delta;

      writeSseEvent(res, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta
      });
    }

    if (eventJson?.usage) {
      finalUsage = eventJson.usage;
    }
    if (eventJson?.model) {
      finalUpstreamModel = eventJson.model;
    }
  }

  responsePayload.status = 'completed';
  responsePayload.model = finalUpstreamModel || responsePayload.model;
  responsePayload.output[0].content[0].text = accumulatedText;
  responsePayload.output_text = accumulatedText;

  if (finalUsage) {
    responsePayload.usage = buildResponsesUsage(finalUsage);
  }

  writeSseEvent(res, 'response.output_text.done', {
    type: 'response.output_text.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    text: accumulatedText
  });

  writeSseEvent(res, 'response.content_part.done', {
    type: 'response.content_part.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      text: accumulatedText
    }
  });

  writeSseEvent(res, 'response.output_item.done', {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: accumulatedText,
          annotations: []
        }
      ]
    }
  });

  writeSseEvent(res, 'response.completed', {
    type: 'response.completed',
    response: responsePayload
  });

  res.end();
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    upstream_base_url: runtimeConfig.upstreamBaseUrl,
    upstream_configured_url: runtimeConfig.upstreamConfiguredUrl,
    upstream_api_type: runtimeConfig.upstreamApiType,
    upstream_explicit_route: runtimeConfig.upstreamExplicitRoute,
    upstream_explicit_path: runtimeConfig.upstreamExplicitPath,
    has_fallback_api_key: Boolean(runtimeConfig.fallbackApiKey),
    has_proxy_system_prompt: Boolean(getCurrentProxySystemPrompt()),
    proxy_system_prompt_source: runtimeConfig.proxySystemPromptSource,
    complete_system_prompt_hijack: runtimeConfig.completeSystemPromptHijack,
    debug_enabled: runtimeConfig.debugEnabled,
    model_map: runtimeConfig.modelMap
  });
});

async function proxyMatrixRequest(req, res, downstreamType, { model, messages, temperature, topP, maxTokens, stream }) {
  appendRequestLog(req, req.body || {});

  const { endpoint, upstreamBody, extraHeaders } = buildGenericUpstreamRequest({
    model,
    messages,
    temperature,
    topP,
    maxTokens,
    stream
  });
  const { headers, upstreamApiKey } = buildUpstreamHeaders(req, extraHeaders);

  if (!upstreamApiKey && !headers['x-api-key'] && !headers['x-goog-api-key']) {
    return res.status(400).json({
      error: {
        message: 'Missing upstream API key. Provide Authorization Bearer token from downstream request or configure UPSTREAM_API_KEY.',
        type: 'invalid_request_error'
      }
    });
  }

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(endpoint.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody)
    });
  } catch (fetchError) {
    return res.status(502).json({
      error: {
        message: `Upstream fetch failed: ${fetchError.message}`,
        type: 'upstream_connection_error',
        upstream_url: endpoint.url
      }
    });
  }

  if (!upstreamResponse.ok) {
    const rawText = await upstreamResponse.text();
    const rawJson = safeJsonParse(rawText);
    const errorPayload = rawJson || {
      error: {
        message: rawText || 'Upstream request failed.',
        type: 'upstream_error'
      }
    };

    appendResponseLog({
      stage: 'upstream_error',
      status: upstreamResponse.status,
      downstream_url: req.originalUrl || req.url,
      upstream_url: endpoint.url,
      upstream_request: upstreamBody,
      upstream_response: errorPayload
    });

    return res.status(upstreamResponse.status).type('application/json').send(errorPayload);
  }

  if (stream) {
    if (downstreamType === 'chat') {
      return sendChatStreamFromProtocol(res, upstreamResponse, { model: resolveUpstreamModel(model), apiType: endpoint.apiType });
    }

    if (downstreamType === 'anthropic') {
      return sendAnthropicStreamFromProtocol(res, upstreamResponse, { apiType: endpoint.apiType });
    }

    if (downstreamType === 'gemini') {
      return sendGeminiStreamFromProtocol(res, upstreamResponse, { apiType: endpoint.apiType });
    }
  }

  const rawText = await upstreamResponse.text();
  const rawJson = safeJsonParse(rawText) || {};

  const downstreamResponse = downstreamType === 'chat'
    ? buildChatCompletionsOutputFromProtocol(endpoint.apiType, rawJson, resolveUpstreamModel(model))
    : downstreamType === 'anthropic'
      ? buildAnthropicOutputFromProtocol(endpoint.apiType, rawJson, resolveUpstreamModel(model))
      : buildGeminiOutputFromProtocol(endpoint.apiType, rawJson);

  appendResponseLog({
    stage: 'success',
    status: upstreamResponse.status,
    downstream_url: req.originalUrl || req.url,
    upstream_url: endpoint.url,
    upstream_request: upstreamBody,
    upstream_response: rawJson || rawText,
    downstream_response: downstreamResponse
  });

  return res.json(downstreamResponse);
}

app.post('/v1/chat/completions', async (req, res) => {
  const body = req.body || {};
  const messages = Array.isArray(body.messages) ? body.messages : [];

  return proxyMatrixRequest(req, res, 'chat', {
    model: body.model,
    messages,
    temperature: body.temperature,
    topP: body.top_p,
    maxTokens: body.max_tokens,
    stream: body.stream === true
  });
});

app.post('/v1/messages', async (req, res) => {
  const body = req.body || {};
  const messages = extractInputMessagesFromAnthropicBody(body);

  return proxyMatrixRequest(req, res, 'anthropic', {
    model: body.model,
    messages,
    temperature: body.temperature,
    topP: body.top_p,
    maxTokens: body.max_tokens,
    stream: body.stream === true
  });
});

app.post(/^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/, async (req, res) => {
  const body = req.body || {};
  const messages = extractInputMessagesFromGeminiBody(body);
  const isStreamRoute = /:streamGenerateContent$/i.test(req.originalUrl || req.url);

  return proxyMatrixRequest(req, res, 'gemini', {
    model: req.params?.[0] || runtimeConfig.fallbackModel,
    messages,
    temperature: body.generationConfig?.temperature,
    topP: body.generationConfig?.topP,
    maxTokens: body.generationConfig?.maxOutputTokens,
    stream: isStreamRoute
  });
});

app.post('/v1/responses', async (req, res) => {
  try {
    const body = req.body || {};
    const wantsStream = body.stream === true || String(req.headers.accept || '').includes('text/event-stream');
    appendRequestLog(req, body);

    const { endpoint, upstreamBody, extraHeaders } = buildResponsesUpstreamRequest(body, { stream: wantsStream });
    const { headers, upstreamApiKey } = buildUpstreamHeaders(req, extraHeaders);

    if (!upstreamApiKey && !headers['x-api-key'] && !headers['x-goog-api-key']) {
      return res.status(400).json({
        error: {
          message: 'Missing upstream API key. Provide Authorization Bearer token from downstream request or configure UPSTREAM_API_KEY.',
          type: 'invalid_request_error'
        }
      });
    }

    let upstreamResponse;

    try {
      upstreamResponse = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody)
      });
    } catch (fetchError) {
      return res.status(502).json({
        error: {
          message: `Upstream fetch failed: ${fetchError.message}`,
          type: 'upstream_connection_error',
          upstream_url: endpoint.url
        }
      });
    }

    if (wantsStream) {
      if (!upstreamResponse.ok) {
        const rawText = await upstreamResponse.text();
        const rawJson = safeJsonParse(rawText);
        const errorPayload = rawJson || {
          error: {
            message: rawText || 'Upstream request failed.',
            type: 'upstream_error'
          }
        };

        appendResponseLog({
          stage: 'upstream_error',
          status: upstreamResponse.status,
          upstream_url: endpoint.url,
          upstream_request: upstreamBody,
          upstream_response: errorPayload
        });

        return res.status(upstreamResponse.status).type('application/json').send(errorPayload);
      }

      return await sendResponsesStreamFromProtocol(res, upstreamResponse, {
        model: resolveUpstreamModel(body.model),
        apiType: endpoint.apiType
      });
    }

    const rawText = await upstreamResponse.text();
    const rawJson = safeJsonParse(rawText);

    if (!upstreamResponse.ok) {
      const errorPayload = rawJson || {
        error: {
          message: rawText || 'Upstream request failed.',
          type: 'upstream_error'
        }
      };

      appendResponseLog({
        stage: 'upstream_error',
        status: upstreamResponse.status,
        upstream_url: endpoint.url,
        upstream_request: upstreamBody,
        upstream_response: errorPayload
      });

      return res.status(upstreamResponse.status).type('application/json').send(errorPayload);
    }

    const downstreamResponse = buildResponsesOutputFromProtocol(
      endpoint.apiType,
      rawJson || {},
      resolveUpstreamModel(body.model)
    );

    appendResponseLog({
      stage: 'success',
      status: upstreamResponse.status,
      upstream_url: endpoint.url,
      upstream_request: upstreamBody,
      upstream_response: rawJson || rawText,
      downstream_response: downstreamResponse
    });

    return res.json(downstreamResponse);
  } catch (error) {
    const errorPayload = {
      error: {
        message: error.message || 'Internal proxy error.',
        type: 'proxy_error',
        stack: error.stack || null
      }
    };

    appendResponseLog({
      stage: 'proxy_error',
      status: 500,
      downstream_response: errorPayload
    });

    return res.status(500).json(errorPayload);
  }
});

if (require.main === module) {
  if (fs.existsSync(envFilePath)) {
    fs.watchFile(envFilePath, { interval: 1000 }, (curr, prev) => {
      if (curr.mtimeMs !== prev.mtimeMs) {
        reloadRuntimeConfig();
      }
    });
  }

  app.listen(runtimeConfig.port, () => {
    console.log(`Responses proxy listening on http://127.0.0.1:${runtimeConfig.port}`);
  });
}

function __setRuntimeConfigForTest(partialConfig = {}) {
  runtimeConfig = {
    ...runtimeConfig,
    ...partialConfig
  };
}

module.exports = {
  app,
  parseConfiguredUpstream,
  normalizeUpstreamApiType,
  buildOpenAiChatMessages,
  toOpenAiChatBody,
  toAnthropicMessagesBody,
  toGeminiGenerateContentBody,
  toChatCompletionsBody,
  toAnthropicBodyFromResponses,
  toGeminiBodyFromResponses,
  buildResponsesUpstreamRequest,
  buildGenericUpstreamRequest,
  buildProtocolBodyFromMessages,
  buildChatCompletionsOutputFromProtocol,
  buildAnthropicOutputFromProtocol,
  buildGeminiOutputFromProtocol,
  buildResponsesOutputFromProtocol,
  extractStreamDeltaByProtocol,
  getCurrentProxySystemPrompt,
  loadRuntimeConfig,
  __setRuntimeConfigForTest
};