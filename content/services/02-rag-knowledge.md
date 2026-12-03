---
title: "Retrieval systems that are measured, not assumed"
kicker: build · rag and knowledge
summary: "Production RAG and Graph RAG over your documents: hybrid search, re-ranking, and an eval suite that runs in CI so quality is a number."
tags: [RAG, Graph RAG, Embeddings, BM25, RAGAS, FastAPI]
order: 2
---
Retrieval decided by measurement, not habit: embedding search, keyword search, re-ranking and a grounding check each earn their place with a number at the depth the writer actually reads, with a free-model fallback chain and a security gateway around them. At Simplilearn he built a high-throughput sales-training chatbot on a FAISS-indexed knowledge base, with Gemini orchestrated through Google ADK. The agent on his own site runs this way at zero hosting cost: 49 retrieval, fact and guardrail cases in CI, and eight rerankers measured before one was kept.
