import { GoogleGenAI } from '@google/genai';
import { config } from '../config.js';

export const EMBEDDING_DIM = 768;

export interface IEmbeddingProvider {
  readonly name: string;
  embed(text: string): Promise<number[]>;
}

/**
 * Deterministic local 768-d hashed token/bigram embedding.
 * Used in unit tests or when GEMINI_API_KEY is not configured.
 */
export function localDeterministicEmbedding(text: string, dim = EMBEDDING_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1);

  const features: string[] = [...tokens];
  for (let i = 0; i < tokens.length - 1; i++) {
    features.push(`${tokens[i]}_${tokens[i + 1]}`);
  }

  for (const feat of features) {
    let h1 = 2166136261;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < feat.length; i++) {
      h1 ^= feat.charCodeAt(i);
      h1 = Math.imul(h1, 16777619);
      h2 ^= feat.charCodeAt(i) + i;
      h2 = Math.imul(h2, 16777619);
    }
    const idx = Math.abs(h1) % dim;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }

  // L2 normalize
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dim; i++) vec[i] /= norm;
  }
  return vec;
}

export class GeminiEmbeddingProvider implements IEmbeddingProvider {
  readonly name: string;
  private ai: GoogleGenAI | null;

  constructor(apiKey = config.GEMINI_API_KEY, model = config.GEMINI_EMBEDDING_MODEL) {
    this.name = apiKey ? `gemini:${model}` : 'local-deterministic-fallback';
    this.ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
  }

  async embed(text: string): Promise<number[]> {
    const clean = text.trim();
    if (!clean) return new Array<number>(EMBEDDING_DIM).fill(0);

    if (!this.ai) {
      return localDeterministicEmbedding(clean, EMBEDDING_DIM);
    }

    try {
      const response = await this.ai.models.embedContent({
        model: config.GEMINI_EMBEDDING_MODEL,
        contents: clean,
        config: {
          outputDimensionality: EMBEDDING_DIM,
        },
      });
      const values = response.embeddings?.[0]?.values;
      if (values && values.length === EMBEDDING_DIM) {
        return values;
      }
      return localDeterministicEmbedding(clean, EMBEDDING_DIM);
    } catch (err) {
      console.warn('[EmbeddingProvider] Gemini embedding failed, falling back to local vector:', err);
      return localDeterministicEmbedding(clean, EMBEDDING_DIM);
    }
  }
}
