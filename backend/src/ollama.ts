import { performHttpRequest } from './httpClient';

export interface LLMToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface LLMResponse {
  type: 'tool' | 'conversational';
  tool_calls?: LLMToolCall[];
  content?: string;
  latency_ms: number;
}

/**
 * Client for Ollama's /api/chat endpoint with structured tool-calling fallback.
 */
export class OllamaAgent {
  private baseUrl: string;
  private model: string;
  private temperature: number;
  private contextWindow: number;
  private timeoutMs: number;
  private numThreads: number;
  private history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  private lastTurnMs = 0;

  constructor(baseUrl: string, model: string = 'qwen2.5:1.5b') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    const envTemp = parseFloat(process.env.LLM_TEMPERATURE || '0.3');
    this.temperature = Number.isFinite(envTemp) ? envTemp : 0.3;
    const envCtx = parseInt(process.env.LLM_CONTEXT_WINDOW || '2048', 10);
    this.contextWindow = Number.isFinite(envCtx) && envCtx > 0 ? envCtx : 2048;
    const envTimeout = parseInt(process.env.LLM_TIMEOUT_MS || '45000', 10);
    this.timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 45000;
    const envThreads = parseInt(process.env.LLM_NUM_THREADS || '6', 10);
    this.numThreads = Number.isFinite(envThreads) && envThreads > 0 ? envThreads : 6;
  }

  public recordTurn(userText: string, assistantText: string): void {
    const now = Date.now();
    if (now - this.lastTurnMs > 180_000) {
      this.history = [];
    }
    this.lastTurnMs = now;
    if (userText.trim()) this.history.push({ role: 'user', content: userText.trim().slice(0, 300) });
    if (assistantText.trim()) this.history.push({ role: 'assistant', content: assistantText.trim().slice(0, 400) });
    if (this.history.length > 6) {
      this.history = this.history.slice(-6);
    }
  }

  public async evaluate(prompt: string, toolSchemas: unknown[] = []): Promise<LLMResponse> {
    const startTime = Date.now();
    if (startTime - this.lastTurnMs > 180_000) {
      this.history = [];
    }
    const messages = [
      {
        role: 'system',
        content:
          'You are Neptune, a fast, natural, intelligent local home assistant in Dubai. Answer directly in 1 to 3 clear spoken sentences with no markdown, bullet points, or asterisks.',
      },
      ...this.history,
      { role: 'user', content: prompt },
    ];
    const payload = JSON.stringify({
      model: this.model,
      messages,
      tools: toolSchemas && toolSchemas.length > 0 ? toolSchemas : undefined,
      stream: false,
      keep_alive: '24h',
      options: {
        num_predict: 110,
        num_ctx: this.contextWindow,
        num_thread: this.numThreads,
        temperature: this.temperature,
      },
    });

    const res = await performHttpRequest(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      timeoutMs: this.timeoutMs,
    });

    const latency = Date.now() - startTime;

    if (res.error) {
      return {
        type: 'conversational',
        content: res.timedOut ? 'AI Engine response timed out.' : `AI Engine connection error: ${res.error}`,
        latency_ms: latency,
      };
    }

    if (!res.ok) {
      return {
        type: 'conversational',
        content: `AI Engine returned status code ${res.statusCode}: ${res.body}`,
        latency_ms: latency,
      };
    }

    try {
      const parsed = JSON.parse(res.body);
      const toolCalls = parsed?.message?.tool_calls;
      if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
        return {
          type: 'tool',
          tool_calls: toolCalls,
          latency_ms: latency,
        };
      }
      const rawContent = String(parsed?.message?.content || 'I processed your request.')
        .replace(/[*_`#]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      this.recordTurn(prompt, rawContent);
      return {
        type: 'conversational',
        content: rawContent,
        latency_ms: latency,
      };
    } catch {
      return {
        type: 'conversational',
        content: 'Error parsing model response.',
        latency_ms: latency,
      };
    }
  }
}
