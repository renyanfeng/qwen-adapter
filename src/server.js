/**
 * Qwen Adapter Server
 * 提供 Anthropic 兼容 API
 */

import express from 'express';
import { claudeToOpenAI, mapModelName, MODEL_MAPPING } from './converters/request.js';
import { openAIToClaude } from './converters/response.js';
import { StreamConverter, formatSSE } from './converters/stream.js';

const QWEN_API = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';

/**
 * 启动代理服务器
 *
 * 创建一个 Express 服务器，提供 Anthropic Claude API 兼容的接口，
 * 自动将请求转发到通义千问 API 并转换响应格式。
 *
 * @param {Object} config - 服务器配置
 * @param {number} [config.port=3000] - 服务器端口
 * @param {string} [config.host='localhost'] - 服务器主机地址
 * @param {string} config.apiKey - 通义千问 API Key (必需)
 * @param {string} [config.model='qwen-turbo'] - 默认模型名称
 * @param {boolean} [config.verbose=false] - 是否输出详细日志
 * @param {Function} [config.onRequest] - 请求回调函数 (method, path) => void
 * @param {Function} [config.onError] - 错误回调函数 (error) => void
 * @param {Function} [config.onStart] - 服务器启动回调 (address) => void
 * @returns {Promise<import('express').Application>} Express 应用实例
 * @throws {TypeError} 如果 config 不是有效对象或缺少 apiKey
 *
 * @example
 * import { startServer } from 'qwen-adapter/server';
 *
 * const app = await startServer({
 *   apiKey: 'sk-xxx',
 *   port: 3000,
 *   host: 'localhost',
 *   model: 'qwen-turbo',
 *   verbose: true
 * });
 */
export async function startServer(config) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('config must be an object');
  }
  if (!config.apiKey) {
    throw new TypeError('config.apiKey is required');
  }

  const {
    port = 3000,
    host = 'localhost',
    apiKey,
    model = 'qwen-turbo',
    verbose = false,
    onRequest,
    onError,
    onStart
  } = config;

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // 请求日志中间件（仅在 verbose 模式或提供了回调时启用）
  app.use((req, res, next) => {
    if (verbose || onRequest) {
      if (onRequest) onRequest(req.method, req.path);
    }
    next();
  });

  // CORS
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, anthropic-version, x-api-key');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok', model, provider: 'qwen' });
  });

  // 模型列表
  app.get('/v1/models', (req, res) => {
    const claudeModels = Object.keys(MODEL_MAPPING);
    const qwenModels = [
      model,
      'qwen-2.5-max', 'qwen-2.5-plus', 'qwen-2.5-turbo',
      'qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen-coder-plus',
    ];

    res.json({
      data: [
        ...claudeModels.map(id => ({
          id,
          object: 'model',
          owned_by: 'anthropic',
          description: `Mapped to: ${MODEL_MAPPING[id]}`
        })),
        ...qwenModels.map(id => ({ id, object: 'model', owned_by: 'qwen' })),
      ]
    });
  });

  // 主 API 端点
  app.post('/v1/messages', async (req, res) => {
    try {
      const claudeReq = req.body;
      const requestedModel = claudeReq.model || 'claude-opus-4-6';
      const actualModel = mapModelName(requestedModel);

      const openaiReq = claudeToOpenAI({
        ...claudeReq,
        model: actualModel
      });

      const response = await fetch(QWEN_API, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(openaiReq),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const error = new Error(`Qwen API error: ${response.status} - ${errorText}`);
        if (onError) onError(error);
        return res.status(response.status).json({
          type: 'error',
          error: {
            type: 'api_error',
            message: `Qwen API error: ${response.status} - ${errorText}`
          }
        });
      }

      if (claudeReq.stream) {
        await handleStreamResponse(req, response, res, actualModel, requestedModel, onError);
      } else {
        const data = await response.json();
        const claudeRes = openAIToClaude(data, actualModel);
        claudeRes.model = requestedModel;
        res.json(claudeRes);
      }

    } catch (error) {
      if (onError) onError(error);
      res.status(500).json({
        type: 'error',
        error: {
          type: 'internal_error',
          message: error.message
        }
      });
    }
  });

  // 启动服务器
  return new Promise((resolve) => {
    app.listen(port, host, () => {
      const address = `http://${host}:${port}`;
      if (onStart) {
        onStart({ address, port, host, model });
      }
      resolve(app);
    });
  });
}

/**
 * 处理流式响应
 */
async function handleStreamResponse(req, qwenResponse, res, actualModel, requestedModel, onError) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const converter = new StreamConverter(actualModel);
  const reader = qwenResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let clientDisconnected = false;

  // 检测客户端断开连接
  req.on('close', () => {
    clientDisconnected = true;
    reader.cancel();
  });

  try {
    while (!clientDisconnected) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim();
          if (data === '[DONE]') continue;

          try {
            const chunk = JSON.parse(data);
            const events = converter.convertChunk(chunk);

            for (const event of events) {
              if (event.type === 'message_start' && event.message) {
                event.message.model = requestedModel;
              }
              res.write(formatSSE(event));
            }
          } catch {
            // 忽略解析错误
          }
        }
      }
    }
  } catch (error) {
    // 客户端断开导致的错误不需要上报
    if (!clientDisconnected && onError) {
      onError(error);
    }
  } finally {
    reader.cancel().catch(() => {});
    res.end();
  }
}
