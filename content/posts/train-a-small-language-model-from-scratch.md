---
title: "Training a 3.1M-parameter language model from scratch"
date: 2026-12-10
description: "A small causal Transformer trained on TinyStories, from vocabulary design and architecture to training curves and generated stories."
image: /static/img/story-model-training.svg
demo: story-playground
tags: [machine-learning, language-models, pytorch]
---

I trained a 3.1-million-parameter language model from randomly initialized weights to continue short stories. It took about 12 hours on one RTX A5000. The exported model is 6.7 MB and runs in a browser.

## The vocabulary sets the size of the model

I used the GPT-4-only files from TinyStories V2. The dataset’s short stories and recurring vocabulary made it a good fit for a small model. I kept 27,630 stories for validation and trained both the tokenizer and model on the separate split of 2,717,495 stories. [TinyStories paper](https://arxiv.org/abs/2305.07759) · [Dataset revision](https://huggingface.co/datasets/roneneldan/TinyStories/tree/f54c09fd23315a6f9c86f9dc80f725de7d8f9c64)

The byte-level BPE tokenizer starts from 256 byte values and learns merges for common sequences. I capped the vocabulary at 4,096 entries. At width 128, the larger GPT-2 vocabulary would have almost tripled the parameter count while saving an average of four tokens per validation story.

![An embedding table for 50,257 tokens brings the model to 9.0 million parameters. With 4,096 tokens, the model has 3.1 million. The rest of the model is the same size in both cases.](/static/img/story-model-vocabulary.svg)

## Inside the decoder

The model embeds each token, passes it through 12 Transformer blocks, and scores the vocabulary at each position. Causal attention uses only the current and earlier tokens. RoPE encodes positions, per-head RMSNorm normalizes queries, keys, and values, and SwiGLU transforms each position after attention.

![Token embeddings of width 128 feed 12 decoder blocks. Each block uses causal attention with four heads of width 32, followed by a SwiGLU feed-forward layer of width 384. A tied readout produces 4,096 next-token scores.](/static/img/story-model-decoder.svg)

| Model configuration | Value |
| --- | --- |
| Decoder | 12 layers, model width 128 |
| Attention | 4 heads × 32 channels, per-head RMSNorm on queries, keys, and values |
| Position encoding | RoPE, base 100,000 |
| Feed-forward layer | SwiGLU, hidden width 384 |
| Vocabulary and context | 4,096 byte-level BPE tokens, 1,024 positions |
| Residual branches | Learned scales initialized to zero |
| Shared input and output weights | 524,288 parameters |
| Remaining weights | 2,578,176 parameters |
| **Total trainable parameters** | **3,102,464** |

## How the loss changed over training

Training uses the story itself as supervision. Given the start marker followed by “Once upon”, the model should put probability on the actual next token, “a”. Cross-entropy measures how much probability it assigned to that token. Shifting each row by one position gives a target at every step.

| Run setting | Value |
| --- | --- |
| Context and batch | 1,024 positions, one padded story per row, 128 rows per update |
| Optimizer | AdamW, constant learning rate of 0.0006 |
| Training | 11 epochs, 233,530 updates, 6.08B story tokens across repeated passes |
| Compute | One RTX A5000, about 12 hours of training, $3.42 billed for the instance |

![Two training curves. Smoothed batch loss drops rapidly at first and ends near 1.3. Held-out loss decreases from 1.507 nats at epoch 1 to 1.324 at epoch 11.](/static/img/story-model-training.svg)

*The dashed line marks an adjustment to the training objective and long-story handling after epoch 5. The held-out metric scores all non-padding targets throughout.*

Final validation loss was **1.324 nats per token**, or **3.76 perplexity**. The observed next token ranked first **64.9%** of the time and in the top five **89.2%** of the time. Padding was a clear cost. Only about one fifth of a typical batch held story tokens, so batching by story length is the first change I would make in another run.

## What comes out of the model

I supplied an opening about a dragon named Spark who wanted to fly. The model introduced a bird who offered to help and carried Spark’s goal through to the end of the story.

> At the top of the tree, Spark saw a big bird. The bird said, “I can help you fly, Spark. Just hold on tight and keep trying.” Spark was scared, but he wanted to try.

Other continuations lose track of the scene. In one story, “Tom was very tall, but he was too short.” In another, a key under a bed leads to a wallet, then a box of toys, with the model losing track of what the key opens.

Both examples use temperature 0.7, top-k 50, and top-p 0.9. In the [playground](/demos/story-playground), you can change those settings, inspect the next-token probabilities, and choose which token to append.
