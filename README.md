# MemoChat — Persistent Per-User Memory AI Engine

A production-grade **Node.js + TypeScript** persistent per-user memory architecture for consumer mobile AI chatbots (designed for **60,000–70,000+ iOS & Android users**).

## Key Capabilities
1. **Persistent, Per-User Memory (Hybrid Retrieval):**
   - **Short-term memory:** Rolling conversation window + session summary.
   - **Long-term memory:** Atomic `fact`, `preference`, `goal`, `constraint`, and `episodic` memories stored per `user_id`.
   - **Hybrid Ranking Formula:** `0.70 * Vector Similarity + 0.20 * Exponential Recency Decay + 0.10 * Importance`.
2. **Non-Blocking Async Memory Extraction & Conflict Resolution:**
   - Chat responses stream immediately over SSE without waiting for memory writes.
   - Background worker extracts structured memories, skips duplicates, and marks contradicting older facts as `SUPERSEDED` (e.g., moving from Sydney → Melbourne).
3. **Pluggable LLM Router (Gemini Cloud + Self-Hosted Open-Source LLMs):**
   - Primary cloud provider: **Google Gemini** (`@google/genai`, `gemini-2.5-flash` + `gemini-embedding-001`).
   - Self-hosted open-source provider: Any OpenAI-compatible **vLLM / Ollama** endpoint (`Qwen2.5-7B-Instruct`, `Llama-3.1-8B-Instruct`).
4. **PostgreSQL + `pgvector` Production Storage (with Zero-Config Local Fallback):**
   - Full `sql/schema.sql` with `HNSW` cosine index and strict `user_id` isolation.
   - Runs immediately locally via `LocalJsonVectorStore` when `DATABASE_URL` is omitted.
5. **QLoRA Fine-Tuning & 60k–70k User Scale Blueprint (`/ml-finetune`):**
   - Includes a real QLoRA fine-tuning script (`ml-finetune/train_lora.py`) and JSONL dataset for offloading background memory extraction to a low-cost self-hosted 7B/8B model.

## Architecture Flow

```mermaid
flowchart LR
    Mobile["iOS / Android App (or Demo UI)"] -->|POST /api/chat SSE| API["Node.js / TypeScript API"]
    API -->|1. Embed + Hybrid Search| Store[("PostgreSQL + pgvector")]
    Store -->|Top-K Active Memories| Prompt["Prompt Builder"]
    Prompt -->|2. Stream Reply| Router{"LLM Router"}
    Router -->|Cloud| Gemini["Google Gemini 2.5 Flash"]
    Router -->|Self-Hosted| VLLM["vLLM / Ollama (Qwen/Llama)"]
    API -.->|3. Async Enqueue| Worker["Background Memory Worker"]
    Worker -->|Extract + Dedupe + Supersede| Store
```

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Add your GEMINI_API_KEY in .env

# 3. Start server (runs on http://localhost:3000)
npm run dev

# 4. Run automated test suite (isolation, conflict resolution, decay, privacy)
npm test
```

## Production Deployment (Online Demo)
1. **Database:** Create a free PostgreSQL database on [Neon](https://neon.tech) or [Supabase](https://supabase.com), run `sql/schema.sql`, and copy `DATABASE_URL`.
2. **App (Backend + UI):** Deploy this repository to **Render**, **Railway**, or **Fly.io** (`npm run build` → `npm start`) with `GEMINI_API_KEY` and `DATABASE_URL`.
3. **Mobile OpenAPI Contract:** Available live at `/api/openapi.json`.
