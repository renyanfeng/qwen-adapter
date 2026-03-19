/**
 * @anthropic-ai/qwen-adapter
 *
 * 使用通义千问模型与 Claude Code
 *
 * 用法:
 *   import { startServer } from '@anthropic-ai/qwen-adapter';
 *   await startServer({ apiKey: 'YOUR_KEY', port: 3000 });
 */

export { startServer } from './server.js';
export { claudeToOpenAI, openAIToClaude, StreamConverter, formatSSE } from './converters/index.js';
