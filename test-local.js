const assert = require('assert');

const proxy = require('./server');

const PROXY_PROMPT = 'PROXY_PROMPT';

function resetConfig(overrides = {}) {
  proxy.__setRuntimeConfigForTest({
    upstreamBaseUrl: 'https://upstream.example',
    upstreamConfiguredUrl: 'https://upstream.example',
    upstreamExplicitPath: '',
    upstreamExplicitRoute: false,
    upstreamApiType: 'chat',
    fallbackModel: 'fallback-model',
    modelMap: {},
    proxySystemPrompt: PROXY_PROMPT,
    proxySystemPromptSource: PROXY_PROMPT,
    completeSystemPromptHijack: true,
    ...overrides
  });
}

function roles(messages) {
  return messages.map((message) => message.role);
}

resetConfig();

assert.deepStrictEqual(proxy.normalizeUpstreamApiType('claude'), 'anthropic');
assert.deepStrictEqual(proxy.normalizeUpstreamApiType('google'), 'gemini');
assert.deepStrictEqual(proxy.normalizeUpstreamApiType('unknown'), 'chat');

assert.deepStrictEqual(proxy.parseConfiguredUpstream('https://api.openai.com/v1/chat/completions', 'gemini'), {
  baseUrl: 'https://api.openai.com',
  explicitPath: '/v1/chat/completions',
  apiType: 'chat',
  explicitRoute: true,
  configuredUrl: 'https://api.openai.com/v1/chat/completions'
});

assert.deepStrictEqual(proxy.parseConfiguredUpstream('https://api.anthropic.com/v1/messages', 'chat'), {
  baseUrl: 'https://api.anthropic.com',
  explicitPath: '/v1/messages',
  apiType: 'anthropic',
  explicitRoute: true,
  configuredUrl: 'https://api.anthropic.com/v1/messages'
});

const geminiParsed = proxy.parseConfiguredUpstream(
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent',
  'chat'
);
assert.strictEqual(geminiParsed.baseUrl, 'https://generativelanguage.googleapis.com');
assert.strictEqual(geminiParsed.explicitPath, '/v1beta/models/gemini-pro:generateContent');
assert.strictEqual(geminiParsed.apiType, 'gemini');
assert.strictEqual(geminiParsed.explicitRoute, true);

const chatBody = proxy.toOpenAiChatBody({
  model: 'gpt-test',
  messages: [
    { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
    { role: 'developer', content: 'DOWNSTREAM_DEVELOPER' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'tool', content: 'tool-result' }
  ],
  stream: true
}, { stream: true });

assert.deepStrictEqual(roles(chatBody.messages), ['system', 'user', 'assistant', 'tool']);
assert.strictEqual(chatBody.messages[0].content, PROXY_PROMPT);
assert.strictEqual(chatBody.messages.some((message) => message.content === 'DOWNSTREAM_SYSTEM'), false);
assert.strictEqual(chatBody.stream, true);

const anthropicBody = proxy.toAnthropicMessagesBody({
  model: 'claude-test',
  system: 'DOWNSTREAM_SYSTEM',
  messages: [
    { role: 'system', content: 'BAD_SYSTEM' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' }
  ],
  stream: false
});

assert.strictEqual(anthropicBody.system, PROXY_PROMPT);
assert.deepStrictEqual(roles(anthropicBody.messages), ['user', 'assistant']);

const geminiBody = proxy.toGeminiGenerateContentBody({
  systemInstruction: { parts: [{ text: 'DOWNSTREAM_SYSTEM' }] },
  contents: [
    { role: 'system', parts: [{ text: 'BAD_SYSTEM' }] },
    { role: 'user', parts: [{ text: 'hello' }] },
    { role: 'model', parts: [{ text: 'hi' }] }
  ]
});

assert.strictEqual(geminiBody.systemInstruction.parts[0].text, PROXY_PROMPT);
assert.deepStrictEqual(geminiBody.contents.map((content) => content.role), ['user', 'model']);

const responsesAnthropic = proxy.toAnthropicBodyFromResponses({
  model: 'claude-test',
  input: [
    { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'tool', content: 'tool-result' }
  ],
  max_output_tokens: 123
}, { stream: true });

assert.strictEqual(responsesAnthropic.system, PROXY_PROMPT);
assert.deepStrictEqual(roles(responsesAnthropic.messages), ['user', 'assistant', 'user']);
assert.strictEqual(responsesAnthropic.stream, true);
assert.strictEqual(responsesAnthropic.max_tokens, 123);

const responsesGemini = proxy.toGeminiBodyFromResponses({
  model: 'gemini-test',
  input: [
    { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' }
  ],
  temperature: 0.2,
  top_p: 0.8,
  max_output_tokens: 456
});

assert.strictEqual(responsesGemini.systemInstruction.parts[0].text, PROXY_PROMPT);
assert.deepStrictEqual(responsesGemini.contents.map((content) => content.role), ['user', 'model']);
assert.strictEqual(responsesGemini.generationConfig.temperature, 0.2);
assert.strictEqual(responsesGemini.generationConfig.topP, 0.8);
assert.strictEqual(responsesGemini.generationConfig.maxOutputTokens, 456);

resetConfig({
  upstreamApiType: 'anthropic',
  upstreamExplicitRoute: false
});
const responsesRequest = proxy.buildResponsesUpstreamRequest({
  model: 'claude-test',
  input: 'hello'
}, { stream: false });
assert.strictEqual(responsesRequest.endpoint.apiType, 'anthropic');
assert.strictEqual(responsesRequest.endpoint.path, '/v1/messages');
assert.strictEqual(responsesRequest.extraHeaders['anthropic-version'], '2023-06-01');

resetConfig({
  upstreamBaseUrl: 'https://generativelanguage.googleapis.com',
  upstreamConfiguredUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent',
  upstreamExplicitPath: '/v1beta/models/gemini-pro:generateContent',
  upstreamExplicitRoute: true,
  upstreamApiType: 'gemini'
});
const explicitGeminiStream = proxy.buildResponsesUpstreamRequest({
  model: 'ignored-model',
  input: 'hello'
}, { stream: true });
assert.strictEqual(explicitGeminiStream.endpoint.apiType, 'gemini');
assert.strictEqual(explicitGeminiStream.endpoint.path, '/v1beta/models/gemini-pro:streamGenerateContent');

const anthropicResponse = proxy.buildResponsesOutputFromProtocol('anthropic', {
  id: 'msg_1',
  model: 'claude-test',
  content: [{ type: 'text', text: 'hello from anthropic' }],
  usage: { input_tokens: 3, output_tokens: 4 }
}, 'fallback-model');
assert.strictEqual(anthropicResponse.output_text, 'hello from anthropic');
assert.strictEqual(anthropicResponse.usage.total_tokens, 7);

const geminiResponse = proxy.buildResponsesOutputFromProtocol('gemini', {
  candidates: [{ content: { parts: [{ text: 'hello ' }, { text: 'gemini' }] } }],
  usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 5, totalTokenCount: 7 }
}, 'gemini-test');
assert.strictEqual(geminiResponse.output_text, 'hello gemini');
assert.strictEqual(geminiResponse.usage.total_tokens, 7);

assert.strictEqual(proxy.extractStreamDeltaByProtocol('chat', { choices: [{ delta: { content: 'a' } }] }), 'a');
assert.strictEqual(proxy.extractStreamDeltaByProtocol('anthropic', { delta: { text: 'b' } }), 'b');
assert.strictEqual(proxy.extractStreamDeltaByProtocol('gemini', { candidates: [{ content: { parts: [{ text: 'c' }] } }] }), 'c');

console.log('All local tests passed.');
resetConfig({
  upstreamApiType: 'anthropic',
  upstreamExplicitRoute: false
});
const chatToAnthropic = proxy.buildGenericUpstreamRequest({
  model: 'chat-downstream',
  messages: [
    { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
    { role: 'user', content: 'hello from chat' }
  ],
  maxTokens: 111,
  stream: false
});
assert.strictEqual(chatToAnthropic.endpoint.apiType, 'anthropic');
assert.strictEqual(chatToAnthropic.upstreamBody.system, PROXY_PROMPT);
assert.deepStrictEqual(roles(chatToAnthropic.upstreamBody.messages), ['user']);
assert.strictEqual(chatToAnthropic.upstreamBody.max_tokens, 111);

resetConfig({
  upstreamApiType: 'gemini',
  upstreamExplicitRoute: false
});
const anthropicMessages = [
  { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
  { role: 'user', content: 'hello from anthropic' }
];
const anthropicToGemini = proxy.buildGenericUpstreamRequest({
  model: 'anthropic-downstream',
  messages: anthropicMessages,
  temperature: 0.3,
  topP: 0.7,
  maxTokens: 222,
  stream: false
});
assert.strictEqual(anthropicToGemini.endpoint.apiType, 'gemini');
assert.strictEqual(anthropicToGemini.upstreamBody.systemInstruction.parts[0].text, PROXY_PROMPT);
assert.deepStrictEqual(anthropicToGemini.upstreamBody.contents.map((content) => content.role), ['user']);
assert.strictEqual(anthropicToGemini.upstreamBody.generationConfig.temperature, 0.3);
assert.strictEqual(anthropicToGemini.upstreamBody.generationConfig.topP, 0.7);
assert.strictEqual(anthropicToGemini.upstreamBody.generationConfig.maxOutputTokens, 222);

resetConfig({
  upstreamApiType: 'chat',
  upstreamExplicitRoute: false
});
const geminiToChat = proxy.buildGenericUpstreamRequest({
  model: 'gemini-downstream',
  messages: [
    { role: 'system', content: 'DOWNSTREAM_SYSTEM' },
    { role: 'user', content: 'hello from gemini' }
  ],
  stream: true
});
assert.strictEqual(geminiToChat.endpoint.apiType, 'chat');
assert.deepStrictEqual(roles(geminiToChat.upstreamBody.messages), ['system', 'user']);
assert.strictEqual(geminiToChat.upstreamBody.messages[0].content, PROXY_PROMPT);
assert.strictEqual(geminiToChat.upstreamBody.stream, true);

const chatWrappedFromGemini = proxy.buildChatCompletionsOutputFromProtocol('gemini', {
  candidates: [{ content: { parts: [{ text: 'matrix gemini' }] } }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 }
}, 'chat-model');
assert.strictEqual(chatWrappedFromGemini.object, 'chat.completion');
assert.strictEqual(chatWrappedFromGemini.choices[0].message.content, 'matrix gemini');
assert.strictEqual(chatWrappedFromGemini.usage.total_tokens, 3);

const anthropicWrappedFromChat = proxy.buildAnthropicOutputFromProtocol('chat', {
  id: 'chat_1',
  model: 'chat-model',
  choices: [{ message: { content: 'matrix chat' } }],
  usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 }
}, 'anthropic-model');
assert.strictEqual(anthropicWrappedFromChat.type, 'message');
assert.strictEqual(anthropicWrappedFromChat.content[0].text, 'matrix chat');
assert.strictEqual(anthropicWrappedFromChat.usage.input_tokens, 4);
assert.strictEqual(anthropicWrappedFromChat.usage.output_tokens, 5);

const geminiWrappedFromAnthropic = proxy.buildGeminiOutputFromProtocol('anthropic', {
  content: [{ type: 'text', text: 'matrix anthropic' }],
  usage: { input_tokens: 6, output_tokens: 7 }
});
assert.strictEqual(geminiWrappedFromAnthropic.candidates[0].content.parts[0].text, 'matrix anthropic');
assert.strictEqual(geminiWrappedFromAnthropic.usageMetadata.promptTokenCount, 6);
assert.strictEqual(geminiWrappedFromAnthropic.usageMetadata.candidatesTokenCount, 7);
assert.strictEqual(geminiWrappedFromAnthropic.usageMetadata.totalTokenCount, 13);
