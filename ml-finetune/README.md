# Fine-Tuning & Self-Hosted LLM Strategy (60k–70k Mobile Users)

## Why Hybrid Routing (Gemini + Self-Hosted Open-Source LLM)?

For a consumer mobile app with **60,000–70,000 users** (~15,000 DAU, ~150,000 chat turns/day):

| Task | Recommended Model | Why |
| :--- | :--- | :--- |
| **User-Facing Chat Generation** | **Gemini 2.5 Flash** (or self-hosted Qwen2.5-14B / Llama-3.1-70B for strict privacy) | Ultra-low TTFT (<400ms), strong instruction following, natural tone. |
| **Background Memory Extraction & Conflict Detection** | **QLoRA Fine-Tuned Qwen2.5-7B-Instruct** on vLLM (or Gemini 2.5 Flash) | Runs asynchronously off the critical path; strict JSON output; zero per-token API cost at scale. |
| **Embeddings** | **Gemini `gemini-embedding-001` (768-d)** or self-hosted `BAAI/bge-small-en-v1.5` | Fits cleanly into PostgreSQL `pgvector` HNSW index (~150 MB RAM for 1M memories). |

## Scale & Cost Estimate (60k–70k Users)
- **Active Memories:** ~15–25 memories per user ≈ **1.2M–1.7M rows** in `user_memories`.
- **PostgreSQL + `pgvector` HNSW Index (768-d float32):** ~4.5 GB storage; `WHERE user_id = $1` narrows search to ~20 rows per user → **< 5ms query latency**.
- **Self-Hosted Extraction Worker:** 1x L40S / A10G GPU running vLLM (~$0.80–$1.20/hr) handles 150k+ daily extraction turns with room to spare.

## Training & Serving Commands
```bash
# 1. Fine-tune QLoRA adapter for memory extraction
python train_lora.py --base_model Qwen/Qwen2.5-7B-Instruct --dataset_path dataset_sample.jsonl

# 2. Serve via vLLM (OpenAI-compatible API)
vllm serve Qwen/Qwen2.5-7B-Instruct \
  --enable-lora \
  --lora-modules memochat-extractor=./outputs/memochat-extractor-lora \
  --port 8000

# 3. Point MemoChat backend to self-hosted endpoint in .env:
# SELF_HOSTED_LLM_URL=http://localhost:8000/v1
# SELF_HOSTED_LLM_MODEL=memochat-extractor
```
