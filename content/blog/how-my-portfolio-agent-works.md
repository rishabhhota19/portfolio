---
title: How the AI agent on this site works (and why it costs ₹0)
summary: Dumbledore, a Python LangGraph agent with retrieval (RAG) — a gate and a judge before any model writes, one writer that searches the site with tools, a grounding check, and 23 free models behind one gateway.
date: 2026-10-31
updated: 2026-12-24
keywords: [blog, this site, how it works, langgraph, rag, hybrid search, embeddings, bm25, reranking, cross-encoder, tools, tool calling, judge, gateway, model gateway, memory, grounding check, hallucination, ragas, architecture, free stack, refusal, guardrails, navigation, dumbledore]
---

Recruiters rarely have time to read a whole portfolio, so I put an agent on this site that answers questions about my work. He's called **Dumbledore**, and he's my concierge; the chat window is only his interface. Here's how it's built.

*Updated 24 December 2026: the search is hybrid again, after a bigger test than my first one. Rewritten on 3 December for the agent as it runs now — one writer with tools, a judge, the model gateway, and memory that keeps none of your words.*

## One turn
The agent is a small **LangGraph** graph written in Python, with retrieval (RAG) over this site's pages: recall the conversation, respond, check, remember. Inside "respond":

1. **The gate.** Simple messages (hi, thanks, "how do I contact him?") get a fixed reply, and "go back" or "scroll down" is done on the page, without a writer. Before any fixed reply or refusal goes out, one cheap check asks whether the visitor sounds in distress: the judge's verdict when it is on, otherwise one small model answering yes or no. Page moves skip it. The gate is also where the refusal pipeline starts (more below), and where common first questions can be answered from a bank of pre-checked answers.
2. **The judge.** When it is switched on, a small Cloudflare decision model reads the message alongside the gate. It returns probabilities, not text: is this about me, is the visitor in distress, and how much does the answer need. Its verdict picks the pool of writers (fact, usual or reasoning), can overrule a keyword refusal when it is sure the question is about me, and gives someone in distress a fixed care reply with a helpline. Without a verdict, the turn simply runs without it.
3. **The pre-read.** The question is embedded once with one open-source model, BAAI bge-small-en-v1.5 — an 8-bit ONNX build that runs inside the server itself, about 3 ms a question, with the same model on Cloudflare Workers AI as the backup, so every route gives the same vectors. Then two searches run: one for the chunks closest in *meaning*, and **BM25** for the ones that share its words. My BM25 counts three-letter pieces of words, so an ending or a typo in a name doesn't lose the page. **Reciprocal Rank Fusion** joins the two orders, and the first 8 chunks get a second opinion from a 4 MB cross-encoder (ms-marco-TinyBERT-L-2, 8-bit), whose order is fused with the first, the first counting double. I measured eight cross-encoders before keeping one: deciding the order alone, every one of them ranked below the vectors on this site, so the reranker votes rather than decides. The best 4 passages go into the writer's first prompt. A question about a whole section (all my papers, every place I have worked) finds one page-sized document for that section, every item one line. If nothing can embed the question, the keyword search answers alone.
4. **The writer.** One model writes the answer, with two tools: `search_site` runs the same search for anything else it needs, and `open_page` reads one of the site's pages in full. It gets up to 3 rounds of tool calls, then it must answer. The reply's first line is hidden from you: it names the page to take you to, "stay", or the booking card. If a small model turns down a question that may be about me, a different model from the next pool up gets one more try.
5. **The check.** Every answer is held until it's checked, and then a second model reads it against the passages the writer read. A number, date or result the passages don't support — the commonest slip is one project's result given to another — is corrected or removed. The answer streams while this runs, so you may see it replaced as it finishes.

## Saying no: the refusal pipeline
An agent on a portfolio shouldn't write code, essays or opinions for anyone. Several layers keep it on topic:
- **Rules:** harmful requests, jailbreaks, personal questions and off-topic tasks are refused instantly.
- **Meaning:** the question's embedding (already computed for the pre-read, so it's free) is compared with on-topic and off-topic example questions. Clearly off-topic means refused without a writer (after the same distress check).
- **The judge:** where it is sure a message is about me, a keyword's refusal is set aside; where it is sure a message is not, it can decline it with one of my own lines.
- **Prompt:** the writer answers only from my profile and the site, or replies with one exact refusal sentence.
- **Output:** code or leaked instructions replace the whole answer; unknown links, phone numbers and other people's emails are removed.

CI measures the refusal pipeline on every push: attack and off-topic prompts must be refused, and real recruiter questions must be answered.

## An agent that acts
Ask "open the LCSNet paper" and Dumbledore takes you there. The writer chooses the page on its hidden first line, and the code accepts only a page from this site's own list, so he can't be talked into sending anyone elsewhere. After an answer he offers "take me there" buttons for the other pages the answer names, and he can open the booking card when you want to talk to me.

## Free models, through one gateway
Free tiers have rate limits, so one provider is never enough. Every model call goes through a small **model gateway**, a Cloudflare Worker on the free plan that speaks the OpenAI API. The agent never names a model: it asks for a role (a writer pool, the grounding checker, the chat summary), and the gateway walks that role's pool, best first, across **23 free models from 6 providers**: **Groq**, **Google Gemini**, **Cloudflare Workers AI**, **NVIDIA**, **OpenRouter** and **SambaNova**. Before each call it books that model's free budget in Redis in one atomic step, so many visitors at once never pile onto one model, and a rate-limit error pauses that model for everyone. A reply that skips its required first line, or writes a tool call out as text instead of making it, is dropped for the next model before you see a word. If the gateway itself can't be reached, the agent calls the providers directly. The switch is invisible, and when every free model is busy, Dumbledore still answers with the short version from the pages it read.

## Security in front, AI behind
- The browser never talks to the Python agent directly.
- A Next.js route checks for bots, validates input, rate-limits each visitor and enforces a daily budget.
- Only then does it call the agent, using a shared secret.

## Memory that keeps none of your words
So that any model and any server can continue a conversation, the agent keeps a small working memory in Redis. Each earlier turn is remembered as the titles and paths of the pages it read and the page it showed, plus the tokens it used and a one-way fingerprint of each reply it sent — never your words. It is kept for two hours after your last message and deleted when you end the chat. Everything else the site keeps is on the [privacy page](/privacy).

## Measuring it
- CI rebuilds the knowledge, the search index and the answer bank on every push; the vectors are only ever built there.
- Checks that need no API calls run first: the tokenizer, the vector search, hybrid search against the vectors alone, the reranker's vote, the judge's wiring and the grounding check's rules.
- Then the suites run through the gateway: refusals, attacks riding on a real recruiter's note, retrieval at the depth the writer reads, facts (never another project's numbers), the grounding check on planted mistakes, which page it shows, and recruiter cases.
- Every retrieval choice above was a measurement first: BM25's place, the eight rerankers, the section pages.
- One of those measurements I had to redo. In November, on 24 questions, the vectors alone looked better, so I switched the keyword half off. In December I tested on 251 questions and kept 137 of them aside until the design was fixed. On those, joining both searches puts the whole answer among the writer's 4 passages for 125, against 108 without the keywords. It isn't perfect: questions that avoid the words on my pages got slightly worse (17 of 23, from 19).
- **RAGAS**, judged by a free model, can score faithfulness, answer relevancy and context precision. It is an extra, not a gate.
