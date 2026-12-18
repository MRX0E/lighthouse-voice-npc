import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoBrain } from '../src/brain/autoBrain.js';
import { GeminiStreamBrain } from '../src/brain/geminiStreamBrain.js';
import { ScriptedBrain } from '../src/brain/scriptedBrain.js';
import { CallbackStore } from '../src/engine/callbackStore.js';
import { ConversationEngine } from '../src/engine/conversationEngine.js';
import type { BrainRequest, BrainResult, OutEvent, VoiceBrain } from '../src/types/events.js';

function makeRequest(overrides: Partial<BrainRequest> = {}): BrainRequest {
  return {
    beat: 'INTAKE',
    callerInput: "Hi, I'm Maya and I lost my sleep.",
    inputKind: 'speech',
    wasInterrupted: false,
    isReturningCaller: false,
    ledgerEntry: {
      callerAlias: 'Maya',
      hasExplicitName: true,
      lostSummary: 'sleep',
      rawLostUtterance: "Hi, I'm Maya and I lost my sleep.",
      createdAt: new Date().toISOString(),
    },
    history: [],
    variantIndex: 1,
    ...overrides,
  };
}

describe('Dual-brain streaming & 3.5s seamless fallback (BRAIN=auto)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts hanging LLM at exactly 3500ms default TTFT budget and falls back cleanly to scriptedBrain', async () => {
    vi.useFakeTimers();

    let llmAborted = false;
    const hangingLlm: VoiceBrain = {
      name: 'hanging-gemini',
      generate(_req, _onToken, signal): Promise<BrainResult> {
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              llmAborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
    };

    const autoBrain = new AutoBrain({
      mode: 'auto',
      llmBrain: hangingLlm,
      scriptedBrain: new ScriptedBrain(),
      // Uses exact default 3500ms timeout
    });

    const chunks: string[] = [];
    const controller = new AbortController();
    const pending = autoBrain.generate(
      makeRequest(),
      (c) => chunks.push(c),
      controller.signal,
    );

    // At 3499ms, fallback must NOT have triggered yet
    await vi.advanceTimersByTimeAsync(3499);
    expect(llmAborted).toBe(false);
    expect(chunks.length).toBe(0);

    // At 3500ms, LLM is aborted and scriptedBrain completes the turn seamlessly
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(llmAborted).toBe(true);
    expect(result.fellBack).toBe(true);
    expect(result.fallbackReason).toBe('first_token_timeout');
    expect(result.brainUsed).toBe('scripted');
    expect(result.fullText.length).toBeGreaterThan(10);
    expect(chunks.join('').trim()).toBe(result.fullText);
  });

  it('falls back seamlessly within real clock deadline and emits valid last:true frame via ConversationEngine', async () => {
    const slowLlm: VoiceBrain = {
      name: 'slow-real-clock',
      async generate(_req, onToken, signal): Promise<BrainResult> {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
          });
        });
        if (!signal.aborted) {
          onToken('Too late');
        }
        return {
          fullText: 'Too late',
          brainUsed: 'llm',
          firstTokenMs: 1500,
          totalMs: 1500,
          fellBack: false,
        };
      },
    };

    const autoBrain = new AutoBrain({
      mode: 'auto',
      llmBrain: slowLlm,
      scriptedBrain: new ScriptedBrain(),
      firstTokenTimeoutMs: 120,
    });

    const engine = new ConversationEngine({
      brain: autoBrain,
      callbackStore: new CallbackStore({ hmacSecret: 'fallback-engine-secret' }),
      enableSilenceTimers: false,
    });

    const events: OutEvent[] = [];
    const emit = (e: OutEvent) => events.push(e);

    await engine.handleEvent(
      'sess-fb',
      { type: 'call.start', sessionId: 'sess-fb', callSid: 'CA_FB_1' },
      emit,
    );

    events.length = 0;
    const t0 = Date.now();
    await engine.handleEvent(
      'sess-fb',
      { type: 'caller.speech', text: 'I lost my umbrella on the train.' },
      emit,
    );
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(600);
    const tokenEvents = events.filter(
      (e): e is Extract<OutEvent, { type: 'npc.token' }> => e.type === 'npc.token',
    );
    expect(tokenEvents.length).toBeGreaterThanOrEqual(2);
    expect(tokenEvents.at(-1)?.last).toBe(true);
    expect(tokenEvents.map((e) => e.token).join('')).not.toContain('Too late');
  });

  it('falls back seamlessly when LLM throws an HTTP 500 or network error', async () => {
    const failingLlm: VoiceBrain = {
      name: 'failing-gemini',
      async generate(): Promise<BrainResult> {
        throw new Error('503 Service Unavailable');
      },
    };

    const autoBrain = new AutoBrain({
      mode: 'auto',
      llmBrain: failingLlm,
      scriptedBrain: new ScriptedBrain(),
      firstTokenTimeoutMs: 3500,
    });

    const tokens: string[] = [];
    const result = await autoBrain.generate(
      makeRequest({ beat: 'CLAIM_CODE', claimCode: 'DRIFT-HARBOR-42' }),
      (c) => tokens.push(c),
      new AbortController().signal,
    );

    expect(result.fellBack).toBe(true);
    expect(result.fallbackReason).toContain('503');
    expect(result.brainUsed).toBe('scripted');
    expect(result.fullText).toContain('DRIFT-HARBOR-42');
    expect(tokens.join('')).toContain('DRIFT-HARBOR-42');
  });

  it('streams Gemini SSE chunks directly in auto mode, strips stage directions, and preserves claimCode', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"candidates":[{"content":{"parts":[{"text":"*chuckles* Pocket watch, good choice. "}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"I stamped your ledger entry tonight."}]}}]}\n\n',
    ];

    const mockFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const gemini = new GeminiStreamBrain({
      geminiApiKey: 'test-key-only',
      geminiModel: 'gemini-2.5-flash',
      fetchImpl: mockFetch,
    });

    const autoBrain = new AutoBrain({
      mode: 'auto',
      llmBrain: gemini,
      scriptedBrain: new ScriptedBrain(),
      firstTokenTimeoutMs: 3500,
    });

    const tokens: string[] = [];
    const result = await autoBrain.generate(
      makeRequest({ beat: 'CLAIM_CODE', claimCode: 'EMBER-HARBOR-42' }),
      (c) => tokens.push(c),
      new AbortController().signal,
    );

    expect(result.brainUsed).toBe('llm');
    expect(result.fellBack).toBe(false);
    expect(result.fullText).not.toContain('*');
    expect(result.fullText).not.toContain('chuckles');
    // Even if Gemini omitted the exact code, GeminiStreamBrain appends it safely
    expect(result.fullText).toContain('EMBER-HARBOR-42');
    expect(tokens.join('')).toContain('EMBER-HARBOR-42');
  });

  it('does NOT trigger scripted fallback when caller interrupts via AbortController', async () => {
    const hangingLlm: VoiceBrain = {
      name: 'interrupt-target',
      generate(_req, _onToken, signal): Promise<BrainResult> {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('caller_interrupt')), {
            once: true,
          });
        });
      },
    };

    const autoBrain = new AutoBrain({
      mode: 'auto',
      llmBrain: hangingLlm,
      scriptedBrain: new ScriptedBrain(),
      firstTokenTimeoutMs: 3500,
    });

    const controller = new AbortController();
    const chunks: string[] = [];
    const promise = autoBrain.generate(
      makeRequest(),
      (c) => chunks.push(c),
      controller.signal,
    );
    controller.abort('caller_interrupt');
    const result = await promise;

    expect(result.fellBack).toBe(false);
    expect(chunks.length).toBe(0);
  });
});
