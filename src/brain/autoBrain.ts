import type {
  BrainMode,
  BrainRequest,
  BrainResult,
  VoiceBrain,
} from '../types/events.js';

export interface AutoBrainOptions {
  mode: BrainMode;
  llmBrain?: VoiceBrain;
  scriptedBrain: VoiceBrain;
  firstTokenTimeoutMs?: number;
}

/**
 * Dual-brain orchestrator (`BRAIN=auto | llm | scripted`).
 * In `auto` mode, streams from the LLM primary brain while guarding against
 * dead air: if no first token arrives within `firstTokenTimeoutMs` (default 3500ms)
 * or the LLM fails before streaming, aborts the LLM call and seamlessly falls
 * back to `scriptedBrain` within the exact same conversational turn.
 */
export class AutoBrain implements VoiceBrain {
  public readonly name: string;
  private readonly mode: BrainMode;
  private readonly llmBrain?: VoiceBrain;
  private readonly scriptedBrain: VoiceBrain;
  private readonly firstTokenTimeoutMs: number;

  constructor(options: AutoBrainOptions) {
    this.mode = options.mode;
    this.llmBrain = options.llmBrain;
    this.scriptedBrain = options.scriptedBrain;
    this.firstTokenTimeoutMs = options.firstTokenTimeoutMs ?? 3500;
    this.name =
      this.mode === 'scripted' || !this.llmBrain
        ? `auto->scripted`
        : `auto(${this.llmBrain.name}|${this.firstTokenTimeoutMs}ms->scripted)`;
  }

  public isLlmEnabled(): boolean {
    return this.mode !== 'scripted' && Boolean(this.llmBrain);
  }

  public async generate(
    request: BrainRequest,
    onToken: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<BrainResult> {
    if (!this.isLlmEnabled() || !this.llmBrain) {
      return this.scriptedBrain.generate(request, onToken, signal);
    }

    const startMs = Date.now();
    const llmAbort = new AbortController();

    const onParentAbort = () => {
      llmAbort.abort(signal.reason ?? 'parent_abort');
    };
    if (signal.aborted) {
      llmAbort.abort(signal.reason ?? 'parent_abort');
      return {
        fullText: '',
        brainUsed: 'scripted',
        firstTokenMs: 0,
        totalMs: 0,
        fellBack: false,
      };
    }
    signal.addEventListener('abort', onParentAbort, { once: true });

    let receivedFirstToken = false;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        if (!receivedFirstToken) {
          timedOut = true;
          llmAbort.abort('first_token_timeout');
          reject(new Error(`LLM first-token timeout (${this.firstTokenTimeoutMs}ms)`));
        }
      }, this.firstTokenTimeoutMs);
      if (typeof timeoutHandle.unref === 'function') {
        timeoutHandle.unref();
      }
    });

    const clearWatchdog = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };

    try {
      const llmPromise = this.llmBrain.generate(
        request,
        (chunk) => {
          if (llmAbort.signal.aborted || signal.aborted) return;
          if (!receivedFirstToken && chunk.trim().length > 0) {
            receivedFirstToken = true;
            clearWatchdog();
          }
          onToken(chunk);
        },
        llmAbort.signal,
      );

      // Attach a noop catch so an aborted llmPromise after timeout never triggers unhandledRejection
      llmPromise.catch(() => {});

      const result = await Promise.race([llmPromise, timeoutPromise]);
      clearWatchdog();
      return result;
    } catch (err) {
      clearWatchdog();

      // If caller interrupted or hung up, abort cleanly without speaking fallback
      if (signal.aborted) {
        return {
          fullText: '',
          brainUsed: 'llm',
          firstTokenMs: Date.now() - startMs,
          totalMs: Date.now() - startMs,
          fellBack: false,
        };
      }

      const fallbackReason = timedOut
        ? 'first_token_timeout'
        : err instanceof Error
          ? err.message
          : String(err);

      // Only invoke scriptedBrain if no tokens were streamed yet so we never double-speak
      if (!receivedFirstToken) {
        const scripted = await this.scriptedBrain.generate(request, onToken, signal);
        return {
          ...scripted,
          firstTokenMs: Date.now() - startMs,
          totalMs: Date.now() - startMs,
          fellBack: true,
          fallbackReason,
        };
      }

      // Partial tokens were already delivered; let engine close cleanly with last:true
      return {
        fullText: '',
        brainUsed: 'llm',
        firstTokenMs: Date.now() - startMs,
        totalMs: Date.now() - startMs,
        fellBack: true,
        fallbackReason,
      };
    } finally {
      clearWatchdog();
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}
