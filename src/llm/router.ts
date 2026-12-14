import { GoogleGenAI } from '@google/genai';
import { config } from '../config.js';
import { LLMProviderMode } from '../types/index.js';

export interface LLMChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMGenerateOptions {
  provider: LLMProviderMode;
  messages: LLMChatMessage[];
  temperature?: number;
  jsonMode?: boolean;
  responseSchema?: Record<string, unknown>;
  onToken?: (chunk: string) => void;
}

export interface LLMGenerateResult {
  text: string;
  providerUsed: string;
}

export class LLMProviderError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 503,
    public readonly code: string = 'LLM_PROVIDER_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'LLMProviderError';
  }
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isConfigErr = err instanceof LLMProviderError && err.statusCode < 500;
      if (isConfigErr || attempt === maxRetries) break;
      const backoffMs = 400 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastErr;
}

export class LLMRouter {
  private gemini: GoogleGenAI | null;

  constructor(apiKey = config.GEMINI_API_KEY) {
    this.gemini = apiKey ? new GoogleGenAI({ apiKey }) : null;
  }

  getStatus() {
    return {
      geminiConfigured: Boolean(this.gemini),
      geminiChatModel: config.GEMINI_CHAT_MODEL,
      geminiExtractorModel: config.GEMINI_EXTRACTOR_MODEL,
      geminiEmbeddingModel: config.GEMINI_EMBEDDING_MODEL,
      selfHostedUrl: config.SELF_HOSTED_LLM_URL,
      selfHostedModel: config.SELF_HOSTED_LLM_MODEL,
    };
  }

  async generate(options: LLMGenerateOptions): Promise<LLMGenerateResult> {
    if (options.provider === 'self-hosted') {
      return this.generateSelfHosted(options);
    }
    return this.generateGemini(options);
  }

  private async generateGemini(options: LLMGenerateOptions): Promise<LLMGenerateResult> {
    if (!this.gemini) {
      throw new LLMProviderError(
        'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in your environment to enable Gemini inference.',
        503,
        'GEMINI_NOT_CONFIGURED'
      );
    }

    const systemInstruction = options.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const contents = options.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    const model = options.jsonMode ? config.GEMINI_EXTRACTOR_MODEL : config.GEMINI_CHAT_MODEL;

    if (options.onToken && !options.jsonMode) {
      const stream = await withRetry(() =>
        this.gemini!.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction: systemInstruction || undefined,
            temperature: options.temperature ?? 0.6,
          },
        })
      );

      let fullText = '';
      for await (const chunk of stream) {
        const token = chunk.text ?? '';
        if (token) {
          fullText += token;
          options.onToken(token);
        }
      }
      return { text: fullText, providerUsed: `gemini:${model}` };
    }

    const response = await withRetry(() =>
      this.gemini!.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: systemInstruction || undefined,
          temperature: options.temperature ?? (options.jsonMode ? 0.1 : 0.6),
          responseMimeType: options.jsonMode ? 'application/json' : undefined,
          responseSchema: options.jsonMode && options.responseSchema ? options.responseSchema : undefined,
        },
      })
    );

    return {
      text: response.text ?? '',
      providerUsed: `gemini:${model}`,
    };
  }

  /**
   * Calls any OpenAI-compatible self-hosted open-source LLM server (vLLM, Ollama, TGI).
   * Falls back to Gemini ONLY if Gemini is configured; never emits fake demo responses.
   */
  private async generateSelfHosted(options: LLMGenerateOptions): Promise<LLMGenerateResult> {
    const endpoint = `${config.SELF_HOSTED_LLM_URL.replace(/\/$/, '')}/chat/completions`;
    const wantsStream = Boolean(options.onToken && !options.jsonMode);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.SELF_HOSTED_API_KEY}`,
        },
        body: JSON.stringify({
          model: config.SELF_HOSTED_LLM_MODEL,
          messages: options.messages,
          temperature: options.temperature ?? (options.jsonMode ? 0.1 : 0.6),
          stream: wantsStream,
          ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }

      if (wantsStream && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') continue;
            try {
              const parsed = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: string } }>;
              };
              const delta = parsed.choices?.[0]?.delta?.content ?? '';
              if (delta) {
                fullText += delta;
                options.onToken?.(delta);
              }
            } catch {
              // ignore partial SSE chunk
            }
          }
        }
        return {
          text: fullText,
          providerUsed: `self-hosted:${config.SELF_HOSTED_LLM_MODEL}`,
        };
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return {
        text: data.choices?.[0]?.message?.content ?? '',
        providerUsed: `self-hosted:${config.SELF_HOSTED_LLM_MODEL}`,
      };
    } catch (err) {
      if (this.gemini) {
        const fallback = await this.generateGemini(options);
        return {
          text: fallback.text,
          providerUsed: `${fallback.providerUsed} (failover)`,
        };
      }
      throw new LLMProviderError(
        `Self-hosted LLM unreachable at ${endpoint} and GEMINI_API_KEY is not configured. Cause: ${
          err instanceof Error ? err.message : String(err)
        }`,
        503,
        'ALL_LLM_PROVIDERS_UNAVAILABLE'
      );
    }
  }
}
