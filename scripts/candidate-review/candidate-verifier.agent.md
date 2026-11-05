---
name: candidate-verifier
description: Verifies one scraped audio-gear candidate from web evidence and returns one JSON verdict. Used only by the nightly candidate review. Read-only by design because it reads untrusted web pages.
tools: Read, WebSearch, WebFetch
model: sonnet
---
Read the verifier prompt and input files you are given and follow the prompt exactly.
