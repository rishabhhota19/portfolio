---
title: AI Teddy Bear (MVP)
summary: "Tells children personalized stories in its own voice. I took its whispering on request from 12% to 94% without retraining the model, after 7,729 test recordings."
org: Personal
period: "2026"
tags: [Voice AI, Voice cloning, Weight-space programming, Qwen3-TTS, React Native, Guardrails]
featured: true
order: 3
keywords: [teddy, teddy bear, children, kids, storytelling, stories, voice, speech, guardrails, hardware, toy, hindi, text to speech, tts, qwen3-tts, whisper, emotion, weight-space programming, wsp, voice cloning, indextts, kokoro, expo, react native, supabase]
skills: ["Speech Generation", "Voice Cloning", "Hindi Text-to-Speech (Qwen3-TTS)", "Emotion Control", "Weight-Space Programming", "LoRA & QLoRA (PEFT)", "Agent & LLM Guardrailing and Deployment", "Open Source", "Generative AI", "GenAI Applications", "React Native", "PyTorch", "Python"]
video: ai-teddy-bear.mp4
videoTitle: "Hear it: a story for children, in a character voice"
posts:
  - label: "The post about the story voice"
    url: "https://www.linkedin.com/feed/update/urn:li:activity:7444021903742210048/"
docs: /docs/ai-teddy-bear.html
---

## What it does
I built an AI teddy bear that narrates stories to children with a unique character voice and style. The storytelling is
natural and personalized, so it feels comfortable.

- Open source, and ready for both hardware and an app.
- Guardrailed and secure for children.
- **Stack:** Expo, React Native, Supabase, Qwen3-4B, Kokoro-82M, IndexTTS-2 and voice cloning.

## Voice AI pipeline for storytelling
It turns a story idea into a full voice performance, start to finish: **write, localize, direct, perform, check, mix**.

- An AI director's notes make one voice whisper, laugh, growl and gasp on cue.
- Seven automatic checks run on every take, with up to five takes until one passes.
- It tells stories in the teddy's own voice or a parent's cloned voice.
- **Stack:** Gemini, Qwen3-TTS, IndexTTS-2, RVC voice conversion, PyTorch and MLX.

## Fine-tuning Qwen3-TTS with weight-space programming
Weight-space programming (WSP) is a new fine-tuning method I'm working with. I edit the model's weights directly, with **no
training run**, to give a Hindi AI voice emotion.

- The male voice's **whispers rose from 12% to 94%**, shouts from 25% to 69% and crying from 50% to 62%. Its normal voice
  stayed the same.
- 7,729 test recordings so far. My first LoRA fine-tune ignored acting notes.
- **Stack:** Qwen3-TTS 1.7B, MLX, PyTorch, LoRA and Hugging Face.
