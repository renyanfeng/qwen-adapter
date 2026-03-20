/**
 * Claude API 格式 → OpenAI 格式 转换器
 */

/**
 * Claude 模型名称 → 通义千问模型名称 映射
 * 统一映射到最新模型
 */
export const MODEL_MAPPING = {
  'default': 'qwen3-max'
};

/**
 * Claude 模型名称 → 通义千问视觉模型名称 映射（用于图片/视频输入）
 * 统一映射到最新视觉模型
 */
export const VL_MODEL_MAPPING = {
  'default': 'qwen3.5-plus'
};

/**
 * 获取映射后的模型名称
 *
 * @param {string} claudeModel - Claude 模型名称
 * @returns {string} 通义千问模型名称
 */
export function mapModelName(claudeModel) {
  // 环境变量优先
  if (process.env.MODEL) {
    return process.env.MODEL;
  }
  return MODEL_MAPPING['default'];
}

/**
 * 获取视觉模型名称（用于图片/视频输入）
 *
 * @param {string} claudeModel - Claude 模型名称
 * @returns {string} 通义千问视觉模型名称
 */
export function mapVLModelName(claudeModel) {
  // 环境变量优先
  if (process.env.VL_MODEL) {
    return process.env.VL_MODEL;
  }
  return VL_MODEL_MAPPING['default'];
}

/**
 * 转换 Claude API 请求格式到 OpenAI 格式
 *
 * 将 Anthropic Claude API 的请求格式转换为兼容通义千问 (OpenAI) 的格式。
 * 处理消息格式、工具调用、模型参数等的转换。
 *
 * @param {Object} claudeReq - Claude API 请求体
 * @param {string} claudeReq.model - Claude 模型名称
 * @param {number} [claudeReq.max_tokens] - 最大生成 token 数
 * @param {Array} [claudeReq.messages] - 消息数组
 * @param {string|Array} [claudeReq.system] - 系统提示词
 * @param {number} [claudeReq.temperature] - 温度参数
 * @param {boolean} [claudeReq.stream] - 是否流式响应
 * @param {Array} [claudeReq.tools] - 工具定义数组
 * @param {Object} [claudeReq.tool_choice] - 工具选择策略
 * @returns {Object} OpenAI 格式请求体
 * @throws {TypeError} 如果 claudeReq 不是有效对象
 *
 * @example
 * claudeToOpenAI({
 *   model: 'claude-opus-4-6',
 *   max_tokens: 4096,
 *   messages: [{ role: 'user', content: 'Hello' }]
 * });
 * // => { model: 'qwen-max', messages: [...], max_tokens: 4096, stream: false }
 */
export function claudeToOpenAI(claudeReq) {
  if (!claudeReq || typeof claudeReq !== 'object') {
    throw new TypeError('claudeReq must be an object');
  }

  const messages = [];
  let hasImages = false;

  // 处理 system 消息
  if (claudeReq.system) {
    messages.push({
      role: 'system',
      content: typeof claudeReq.system === 'string'
        ? claudeReq.system
        : claudeReq.system.map(s => s.text).join('\n')
    });
  }

  // 处理 messages
  for (const msg of claudeReq.messages || []) {
    const converted = convertMessage(msg);
    // 检测是否包含图片
    if (hasImageInMessage(msg)) {
      hasImages = true;
    }
    messages.push(converted);
  }

  // 根据是否有图片选择模型
  const qwenModel = hasImages ? mapVLModelName(claudeReq.model) : mapModelName(claudeReq.model);

  // 构建 OpenAI 请求
  // Qwen API max_tokens 上限
  const QWEN_MAX_TOKENS_LIMIT = 8192;
  const maxTokens = Math.min(claudeReq.max_tokens || 4096, QWEN_MAX_TOKENS_LIMIT);

  const openaiReq = {
    model: qwenModel,
    messages,
    max_tokens: maxTokens,
    temperature: claudeReq.temperature || 0.7,
    stream: claudeReq.stream || false,
  };

  // 处理 tools
  if (claudeReq.tools && claudeReq.tools.length > 0) {
    openaiReq.tools = convertTools(claudeReq.tools);
    openaiReq.tool_choice = claudeReq.tool_choice ? convertToolChoice(claudeReq.tool_choice) : 'auto';
  }

  return openaiReq;
}

/**
 * 检测消息中是否包含图片
 */
function hasImageInMessage(msg) {
  if (Array.isArray(msg.content)) {
    return msg.content.some(block => block.type === 'image');
  }
  return false;
}

/**
 * 转换单条消息
 */
function convertMessage(msg) {
  const role = msg.role;

  // 简单字符串内容
  if (typeof msg.content === 'string') {
    return { role, content: msg.content };
  }

  // 数组格式内容
  if (Array.isArray(msg.content)) {
    const textParts = [];
    const images = [];
    const toolUses = [];
    const toolResults = [];

    for (const block of msg.content) {
      if (block.type === 'text') {
        textParts.push(block.text);
      } else if (block.type === 'image') {
        // Claude: { type: 'image', source: { data, media_type } }
        // OpenAI: { type: 'image_url', image_url: { url: 'data:...' } }
        const imageUrl = block.source?.data
          ? `data:${block.source.media_type || 'image/png'};base64,${block.source.data}`
          : block.source?.url || '';
        images.push({
          type: 'image_url',
          image_url: { url: imageUrl }
        });
      } else if (block.type === 'tool_use') {
        toolUses.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input)
          }
        });
      } else if (block.type === 'tool_result') {
        toolResults.push({
          tool_call_id: block.tool_use_id,
          content: block.content
        });
      }
    }

    // 构建内容
    if (toolUses.length > 0) {
      // Tool 调用消息
      return {
        role,
        content: textParts.join('\n') || null,
        tool_calls: toolUses
      };
    } else if (toolResults.length > 0) {
      // Tool 结果消息
      return {
        role: 'tool',
        content: typeof toolResults[0].content === 'string'
          ? toolResults[0].content
          : JSON.stringify(toolResults[0].content),
        tool_call_id: toolResults[0].tool_call_id
      };
    } else if (images.length > 0 && textParts.length > 0) {
      // 多模态消息
      return {
        role,
        content: [
          { type: 'text', text: textParts.join('\n') },
          ...images
        ]
      };
    } else if (images.length > 0) {
      return { role, content: images };
    } else {
      return { role, content: textParts.join('\n') };
    }
  }

  return { role, content: '' };
}

/**
 * 转换 Tools 格式
 */
function convertTools(claudeTools) {
  return claudeTools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema || {}
    }
  }));
}

/**
 * 转换 tool_choice
 */
function convertToolChoice(choice) {
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'tool') {
    return {
      type: 'function',
      function: { name: choice.name }
    };
  }
  return 'auto';
}
