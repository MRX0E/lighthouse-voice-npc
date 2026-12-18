import {
  SHELF_ITEMS,
  buildMossSystemPrompt,
  sanitizeForSpeech,
  sanitizeStreamChunk,
} from '../engine/persona.js';
import type { BrainRequest, BrainResult, VoiceBrain } from '../types/events.js';

export type FetchLike = typeof fetch;

export interface GeminiStreamBrainOptions {
  geminiApiKey?: string;
  geminiModel?: string;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  maxWords?: number;
  fetchImpl?: FetchLike;
}

/**
 * Streaming AI voice brain supporting Google Gemini SSE (`streamGenerateContent?alt=sse`)
 * and OpenAI-compatible SSE (`/chat/completions` with `stream: true`).
 * Supports immediate AbortController cancellation for caller barge-in and strict
 * spoken-text sanitization.
 */
export class GeminiStreamBrain implements VoiceBrain {
  public readonly name: string;
  private readonly provider: 'gemini' | 'openai';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly maxWords: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: GeminiStreamBrainOptions) {
    if (options.geminiApiKey && options.geminiApiKey.trim()) {
      this.provider = 'gemini';
      this.apiKey = options.geminiApiKey.trim();
      this.model = (options.geminiModel || 'gemini-2.5-flash').trim();
      this.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
      this.name = `gemini:${this.model}`;
    } else if (options.llmApiKey && options.llmApiKey.trim()) {
      this.provider = 'openai';
      this.apiKey = options.llmApiKey.trim();
      this.model = (options.llmModel || 'gpt-4o-mini').trim();
      this.baseUrl = (options.llmBaseUrl || 'https://api.openai.com/v1')
        .trim()
        .replace(/\/+$/, '');
      this.name = `openai:${this.model}`;
    } else {
      throw new Error(
        'GeminiStreamBrain requires either geminiApiKey or llmApiKey',
      );
    }

    this.maxWords = options.maxWords ?? 45;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async generate(
    request: BrainRequest,
    onToken: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<BrainResult> {
    const startMs = Date.now();
    const systemPrompt = buildMossSystemPrompt(request.beat);
    const userPrompt = this.buildUserPrompt(request);

    const response =
      this.provider === 'gemini'
        ? await this.openGeminiStream(systemPrompt, userPrompt, signal)
        : await this.openOpenAIStream(systemPrompt, userPrompt, signal);

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(
        `${this.provider} stream failed (${response.status}): ${errBody.slice(0, 200)}`,
      );
    }
    if (!response.body) {
      throw new Error(`${this.provider} stream returned empty body`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let lineBuffer = '';
    let accumulated = '';
    let firstTokenMs = -1;
    let emittedPrefix = false;
    let wordCount = 0;

    const emitCleanChunk = (rawChunk: string): boolean => {
      if (signal.aborted) return false;
      const cleaned = sanitizeStreamChunk(rawChunk);
      if (!cleaned) return true;

      // Ensure interrupt reaction prefix is spoken cleanly if caller barged in
      let chunkToEmit = cleaned;
      if (!emittedPrefix && request.wasInterrupted && request.interruptPrefix) {
        emittedPrefix = true;
        const lowerClean = cleaned.toLowerCase();
        const lowerPrefix = request.interruptPrefix
          .replace(/^—/, '')
          .slice(0, 8)
          .toLowerCase();
        if (!lowerClean.includes(lowerPrefix)) {
          chunkToEmit = `${request.interruptPrefix} ${cleaned.trimStart()}`;
        }
      }

      const incomingWords = chunkToEmit.trim().split(/\s+/).filter(Boolean).length;
      if (wordCount + incomingWords > this.maxWords) {
        const remaining = Math.max(0, this.maxWords - wordCount);
        if (remaining === 0) return false;
        const clipped =
          chunkToEmit.trim().split(/\s+/).slice(0, remaining).join(' ') + '.';
        if (firstTokenMs < 0) firstTokenMs = Date.now() - startMs;
        accumulated += (accumulated && !accumulated.endsWith(' ') ? ' ' : '') + clipped;
        wordCount += remaining;
        onToken(clipped);
        return false;
      }

      if (firstTokenMs < 0 && chunkToEmit.trim().length > 0) {
        firstTokenMs = Date.now() - startMs;
      }
      accumulated += chunkToEmit;
      wordCount += incomingWords;
      onToken(chunkToEmit);
      return true;
    };

    try {
      let keepStreaming = true;
      while (keepStreaming) {
        if (signal.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;

        lineBuffer += decoder.decode(value, { stream: true });
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;

          const delta = this.extractDeltaText(dataStr);
          if (delta) {
            keepStreaming = emitCleanChunk(delta);
            if (!keepStreaming) break;
          }
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancellation cleanup errors
      }
    }

    if (signal.aborted) {
      return {
        fullText: sanitizeForSpeech(accumulated, this.maxWords),
        brainUsed: 'llm',
        firstTokenMs: firstTokenMs < 0 ? Date.now() - startMs : firstTokenMs,
        totalMs: Date.now() - startMs,
        fellBack: false,
      };
    }

    // Guarantee exact claim code delivery during CLAIM_CODE beat even if LLM paraphrased
    if (
      request.beat === 'CLAIM_CODE' &&
      request.claimCode &&
      !accumulated.toUpperCase().includes(request.claimCode.toUpperCase())
    ) {
      const appendix = ` Your claim code is ${request.claimCode}.`;
      if (firstTokenMs < 0) firstTokenMs = Date.now() - startMs;
      accumulated += appendix;
      onToken(appendix);
    }

    const finalText = sanitizeForSpeech(accumulated, this.maxWords);
    if (!finalText) {
      throw new Error(`${this.provider} stream finished with empty spoken output`);
    }

    return {
      fullText: finalText,
      brainUsed: 'llm',
      firstTokenMs: firstTokenMs < 0 ? Date.now() - startMs : firstTokenMs,
      totalMs: Date.now() - startMs,
      fellBack: false,
    };
  }

  private async openGeminiStream(
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    return this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0.75,
          maxOutputTokens: 110,
        },
      }),
    });
  }

  private async openOpenAIStream(
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const url = `${this.baseUrl}/chat/completions`;
    return this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal,
      body: JSON.stringify({
        model: this.model,
        stream: true,
        temperature: 0.75,
        max_tokens: 110,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
  }

  private extractDeltaText(jsonPayload: string): string {
    try {
      const parsed = JSON.parse(jsonPayload) as Record<string, unknown>;
      if (this.provider === 'gemini') {
        const candidates = parsed.candidates as
          | Array<{ content?: { parts?: Array<{ text?: string }> } }>
          | undefined;
        const parts = candidates?.[0]?.content?.parts;
        if (!Array.isArray(parts)) return '';
        return parts.map((p) => p.text ?? '').join('');
      }
      const choices = parsed.choices as
        | Array<{ delta?: { content?: string } }>
        | undefined;
      return choices?.[0]?.delta?.content ?? '';
    } catch {
      return '';
    }
  }

  private buildUserPrompt(req: BrainRequest): string {
    const recentHistory = req.history
      .filter((h) => h.role !== 'system')
      .slice(-6)
      .map((h) => `${h.role === 'caller' ? 'Caller' : 'Moss'}: ${h.text}`)
      .join('\n');

    const facts: string[] = [
      `Beat: ${req.beat}`,
      `Caller alias: ${req.ledgerEntry.callerAlias}${req.ledgerEntry.hasExplicitName ? ' (caller gave this name)' : ' (generic placeholder, do not overuse)'}`,
      `Lost item logged: ${req.ledgerEntry.lostSummary || 'unspecified yet'}`,
      `Returning caller: ${req.isReturningCaller ? `yes (previous code ${req.returningRecord?.claimCode})` : 'no'}`,
    ];

    if (req.wasInterrupted && req.interruptPrefix) {
      facts.push(
        `Caller JUST interrupted Moss mid-sentence. Start smoothly with a brief barge-in acknowledgement like "${req.interruptPrefix}".`,
      );
    }
    if (req.guardrail === 'ai_meta') {
      facts.push(
        'Caller asked whether Moss is an AI. Answer wryly and honestly in character (voice in the lighthouse copper switchboard / AI night keeper) then steer back to the current beat.',
      );
    }
    if (req.beat === 'SHELF_RITUAL') {
      facts.push(
        `Must offer these exact 3 shelf choices: 1=${SHELF_ITEMS[0].name}, 2=${SHELF_ITEMS[1].name}, 3=${SHELF_ITEMS[2].name}, and invite keypad 1/2/3 or voice.`,
      );
    }
    if (req.selectedShelfItem) {
      facts.push(
        `Caller selected shelf item #${req.selectedShelfItem.digit}: ${req.selectedShelfItem.detail}.`,
      );
    }
    if (req.claimCode) {
      facts.push(
        `Assigned claimCode (MUST speak this exact code clearly if in CLAIM_CODE beat): ${req.claimCode}`,
      );
    }
    if (req.keypadRecovery) {
      facts.push('Caller tapped keypad 1 after silence because their mic had trouble.');
    }

    return [
      'Session state:',
      ...facts.map((f) => `- ${f}`),
      '',
      'Recent transcript:',
      recentHistory || '(start of call)',
      '',
      `Latest caller input (${req.inputKind}): ${req.callerInput}`,
      'Respond now as Moss in 1-3 short spoken sentences (<= 42 words, plain speech only).',
    ].join('\n');
  }
}
