import type {
  BrainRequest,
  BrainSource,
  CallbackRecord,
  ConversationBeat,
  InEvent,
  LedgerEntry,
  OutEvent,
  SessionSnapshot,
  TranscriptTurn,
  VoiceBrain,
} from '../types/events.js';
import type { CallbackStore } from './callbackStore.js';
import {
  INTERRUPT_REACTIONS,
  MOSS_STT_HINTS,
  detectGuardrail,
  extractCallerAndLostItem,
  generateClaimCode,
  getOpeningGreeting,
  isFarewellIntent,
  matchShelfSelection,
  sanitizeForSpeech,
} from './persona.js';

export interface EngineOptions {
  brain: VoiceBrain;
  callbackStore: CallbackStore;
  silenceTimeoutMs?: number;
  maxCallDurationSeconds?: number;
  enableSilenceTimers?: boolean;
  now?: () => number;
}

interface InternalSession {
  sessionId: string;
  callSid: string;
  callerPhone?: string;
  beat: ConversationBeat;
  turnCount: number;
  silenceCount: number;
  abuseStrikes: number;
  metaDetours: number;
  wasInterrupted: boolean;
  interruptVariantCursor: number;
  lastInterruptedUtterance?: string;
  isReturningCaller: boolean;
  returningRecord?: CallbackRecord;
  ledgerEntry: LedgerEntry;
  history: TranscriptTurn[];
  activeTurnId: number;
  activeAbort?: AbortController;
  silenceTimer?: ReturnType<typeof setTimeout>;
  startedAtMs: number;
  lastBrainUsed?: BrainSource;
  lastLatencyMs?: number;
  ended: boolean;
  emit: (event: OutEvent) => void;
}

export class ConversationEngine {
  private readonly brain: VoiceBrain;
  private readonly callbackStore: CallbackStore;
  private readonly silenceTimeoutMs: number;
  private readonly maxCallDurationSeconds: number;
  private readonly enableSilenceTimers: boolean;
  private readonly now: () => number;

  private readonly sessionsById = new Map<string, InternalSession>();
  private readonly sessionIdByCallSid = new Map<string, string>();

  constructor(options: EngineOptions) {
    this.brain = options.brain;
    this.callbackStore = options.callbackStore;
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? 7000;
    this.maxCallDurationSeconds = options.maxCallDurationSeconds ?? 210;
    this.enableSilenceTimers = options.enableSilenceTimers ?? true;
    this.now = options.now ?? (() => Date.now());
  }

  public getSnapshot(sessionId: string): SessionSnapshot | undefined {
    const session = this.sessionsById.get(sessionId);
    return session ? this.buildSnapshot(session) : undefined;
  }

  public hasSession(sessionIdOrCallSid: string): boolean {
    return (
      this.sessionsById.has(sessionIdOrCallSid) ||
      this.sessionIdByCallSid.has(sessionIdOrCallSid)
    );
  }

  /**
   * Dispatches an incoming transport-agnostic event into the session state machine.
   */
  public async handleEvent(
    sessionKey: string,
    event: InEvent,
    emit: (out: OutEvent) => void,
  ): Promise<void> {
    if (event.type === 'call.start') {
      await this.handleCallStart(event, emit);
      return;
    }

    const session = this.resolveSession(sessionKey);
    if (!session) {
      return;
    }
    // Always refresh emitter in case WebSocket reconnected
    session.emit = emit;

    if (event.type === 'call.end') {
      this.cleanupSessionTimers(session);
      session.activeAbort?.abort('call_end');
      session.ended = true;
      session.emit({ type: 'session.state', snapshot: this.buildSnapshot(session) });
      return;
    }

    if (session.ended) {
      return;
    }

    switch (event.type) {
      case 'caller.interrupt':
        this.handleInterrupt(session, event.utteranceUntilInterrupt);
        return;

      case 'caller.silence':
        await this.handleSilence(session);
        return;

      case 'caller.dtmf':
        await this.handleCallerTurn(session, {
          kind: 'dtmf',
          text: event.digit,
          digit: event.digit,
        });
        return;

      case 'caller.speech': {
        const trimmed = (event.text || '').trim();
        if (!trimmed) return;
        await this.handleCallerTurn(session, {
          kind: 'speech',
          text: trimmed,
        });
        return;
      }

      case 'call.error':
        session.history.push({
          role: 'system',
          text: `Relay error: ${event.description}`,
          beat: session.beat,
          timestamp: new Date(this.now()).toISOString(),
        });
        return;
    }
  }

  public shutdown(): void {
    for (const session of this.sessionsById.values()) {
      this.cleanupSessionTimers(session);
      session.activeAbort?.abort('engine_shutdown');
    }
    this.sessionsById.clear();
    this.sessionIdByCallSid.clear();
  }

  private resolveSession(key: string): InternalSession | undefined {
    const direct = this.sessionsById.get(key);
    if (direct) return direct;
    const mapped = this.sessionIdByCallSid.get(key);
    return mapped ? this.sessionsById.get(mapped) : undefined;
  }

  private async handleCallStart(
    event: Extract<InEvent, { type: 'call.start' }>,
    emit: (out: OutEvent) => void,
  ): Promise<void> {
    // Always transmit STT domain hints immediately upon setup / reconnect
    emit({ type: 'relay.hints', hints: MOSS_STT_HINTS });

    // Support Twilio applicationReconnect="true" seamless session restoration
    const mappedSessionId = this.sessionIdByCallSid.get(event.callSid);
    const existing =
      this.sessionsById.get(event.sessionId) ??
      (mappedSessionId ? this.sessionsById.get(mappedSessionId) : undefined);

    if (event.isReconnect && existing && !existing.ended) {
      existing.emit = emit;
      if (event.sessionId !== existing.sessionId) {
        this.sessionsById.set(event.sessionId, existing);
      }
      this.sessionIdByCallSid.set(event.callSid, existing.sessionId);
      existing.history.push({
        role: 'system',
        text: 'ConversationRelay reconnected; restored active lighthouse session.',
        beat: existing.beat,
        timestamp: new Date(this.now()).toISOString(),
      });
      this.armSilenceWatchdog(existing);
      emit({ type: 'session.state', snapshot: this.buildSnapshot(existing) });
      return;
    }

    const returningRecord = this.callbackStore.lookup(event.callerPhone);
    const createdAt = new Date(this.now()).toISOString();

    const session: InternalSession = {
      sessionId: event.sessionId,
      callSid: event.callSid,
      callerPhone: event.callerPhone,
      beat: 'OPENING',
      turnCount: 0,
      silenceCount: 0,
      abuseStrikes: 0,
      metaDetours: 0,
      wasInterrupted: false,
      interruptVariantCursor: 0,
      isReturningCaller: Boolean(returningRecord),
      returningRecord,
      ledgerEntry: {
        callerAlias: returningRecord?.callerAlias ?? 'Night Caller',
        hasExplicitName: Boolean(
          returningRecord?.callerAlias &&
            returningRecord.callerAlias !== 'Night Caller',
        ),
        lostSummary: returningRecord?.lostSummary ?? '',
        rawLostUtterance: '',
        createdAt,
      },
      history: [],
      activeTurnId: 0,
      startedAtMs: this.now(),
      lastBrainUsed: 'opening',
      lastLatencyMs: 0,
      ended: false,
      emit,
    };

    this.sessionsById.set(event.sessionId, session);
    this.sessionIdByCallSid.set(event.callSid, event.sessionId);

    const openingText = getOpeningGreeting(returningRecord);
    session.history.push({
      role: 'moss',
      text: openingText,
      beat: 'OPENING',
      timestamp: createdAt,
      brainUsed: 'opening',
      latencyMs: 0,
    });

    if (!event.greetingDeliveredByTwiml) {
      session.activeTurnId += 1;
      emit({
        type: 'npc.token',
        token: openingText,
        last: true,
        interruptible: true,
        turnId: session.activeTurnId,
      });
    }

    this.armSilenceWatchdog(session);
    emit({ type: 'session.state', snapshot: this.buildSnapshot(session) });
  }

  private handleInterrupt(
    session: InternalSession,
    utteranceUntilInterrupt?: string,
  ): void {
    this.cleanupSessionTimers(session);
    if (session.activeAbort) {
      session.activeAbort.abort('caller_interrupt');
      session.activeAbort = undefined;
    }
    session.wasInterrupted = true;
    session.lastInterruptedUtterance = utteranceUntilInterrupt;
    session.silenceCount = 0;
    session.history.push({
      role: 'system',
      text: `Caller interrupted${utteranceUntilInterrupt ? ` after: "${utteranceUntilInterrupt}"` : ''}`,
      beat: session.beat,
      timestamp: new Date(this.now()).toISOString(),
    });
    session.emit({ type: 'session.state', snapshot: this.buildSnapshot(session) });
  }

  private async handleSilence(session: InternalSession): Promise<void> {
    if (session.ended) return;
    this.cleanupSessionTimers(session);
    session.silenceCount += 1;
    const level = Math.min(session.silenceCount, 3) as 1 | 2 | 3;

    const silenceLines: Record<1 | 2 | 3, string> = {
      1: 'Still on the line? Sea fog messes with the copper wires sometimes.',
      2: "Press 1 on your keypad if your mic's acting up. I can run the ledger by tones.",
      3: "Looks like the tide took the signal. I'll leave the lantern lit if you call back. Goodnight.",
    };

    const reply = sanitizeForSpeech(silenceLines[level]);
    session.activeTurnId += 1;
    const turnId = session.activeTurnId;
    session.lastBrainUsed = 'silence';
    session.lastLatencyMs = 0;

    session.history.push({
      role: 'moss',
      text: reply,
      beat: level === 3 ? 'FAREWELL' : session.beat,
      timestamp: new Date(this.now()).toISOString(),
      brainUsed: 'silence',
      latencyMs: 0,
    });

    session.emit({
      type: 'npc.token',
      token: reply,
      last: true,
      interruptible: level < 3,
      turnId,
    });

    if (level === 3) {
      session.beat = 'FAREWELL';
      session.ended = true;
      session.emit({ type: 'session.state', snapshot: this.buildSnapshot(session) });
      session.emit({
        type: 'call.hangup',
        handoffData: {
          reason: 'silence_timeout',
          claimCode: session.ledgerEntry.claimCode ?? null,
        },
        delayMs: 350,
      });
      return;
    }

    this.armSilenceWatchdog(session);
    session.emit({ type: 'session.state', snapshot: this.buildSnapshot(session) });
  }

  private async handleCallerTurn(
    session: InternalSession,
    input: { kind: 'speech' | 'dtmf'; text: string; digit?: string },
  ): Promise<void> {
    this.cleanupSessionTimers(session);

    // Abort any still-running generation before starting the new turn
    if (session.activeAbort) {
      session.activeAbort.abort('superseded_by_new_turn');
      session.activeAbort = undefined;
    }

    const hadSilenceBefore = session.silenceCount > 0;
    session.silenceCount = 0;
    session.turnCount += 1;

    session.history.push({
      role: 'caller',
      text: input.kind === 'dtmf' ? `[DTMF ${input.digit}]` : input.text,
      beat: session.beat,
      timestamp: new Date(this.now()).toISOString(),
    });

    // Check safety guardrails on spoken text
    const guardrail = input.kind === 'speech' ? detectGuardrail(input.text) : 'none';
    if (guardrail === 'self_harm') {
      await this.emitGuardrailAndMaybeEnd(session, 'self_harm', true);
      return;
    }
    if (guardrail === 'abuse') {
      session.abuseStrikes += 1;
      const shouldEnd = session.abuseStrikes >= 2;
      await this.emitGuardrailAndMaybeEnd(
        session,
        shouldEnd ? 'abuse_end' : 'abuse_warn',
        shouldEnd,
      );
      return;
    }

    // Check max duration guard (wrap smoothly before hard 210s Twilio limit)
    const elapsedSec = (this.now() - session.startedAtMs) / 1000;
    const nearDurationLimit = elapsedSec >= this.maxCallDurationSeconds - 20;

    let nextBeat: ConversationBeat = session.beat;
    let shouldHangup = false;
    let guardrailFlag: BrainRequest['guardrail'];
    let keypadRecovery = false;

    if (guardrail === 'ai_meta' && session.metaDetours < 2 && !nearDurationLimit) {
      // Answer in-character without skipping the active story beat
      session.metaDetours += 1;
      guardrailFlag = 'ai_meta';
      nextBeat = session.beat;
    } else if (nearDurationLimit) {
      if (!session.ledgerEntry.claimCode) {
        this.ensureClaimCodePersisted(session);
        nextBeat = 'CLAIM_CODE';
      } else {
        nextBeat = 'FAREWELL';
        shouldHangup = true;
      }
    } else if (
      input.kind === 'speech' &&
      isFarewellIntent(input.text) &&
      session.beat !== 'OPENING'
    ) {
      if (!session.ledgerEntry.claimCode) {
        this.ensureClaimCodePersisted(session);
      }
      nextBeat = 'FAREWELL';
      shouldHangup = true;
    } else {
      // Standard Five-Act progression
      switch (session.beat) {
        case 'OPENING': {
          if (input.kind === 'dtmf') {
            keypadRecovery = hadSilenceBefore && input.digit === '1';
            if (!session.ledgerEntry.lostSummary) {
              session.ledgerEntry.lostSummary = 'a quiet signal on the wire';
            }
            nextBeat = 'SHELF_RITUAL';
          } else {
            const extracted = extractCallerAndLostItem(
              input.text,
              session.ledgerEntry.callerAlias,
              session.ledgerEntry.hasExplicitName,
            );
            session.ledgerEntry.callerAlias = extracted.callerAlias;
            session.ledgerEntry.hasExplicitName = extracted.hasExplicitName;
            session.ledgerEntry.lostSummary = extracted.lostSummary;
            session.ledgerEntry.rawLostUtterance = input.text;
            nextBeat = 'INTAKE';
          }
          break;
        }

        case 'INTAKE': {
          if (input.kind === 'dtmf') {
            const item = matchShelfSelection(input.digit ?? '');
            if (item && hadSilenceBefore) {
              keypadRecovery = true;
              nextBeat = 'SHELF_RITUAL';
            } else {
              nextBeat = 'SHELF_RITUAL';
            }
          } else {
            // Capture any additional name or lost-item nuance before moving to shelf
            if (!session.ledgerEntry.hasExplicitName) {
              const maybeName = extractCallerAndLostItem(
                input.text,
                session.ledgerEntry.callerAlias,
                false,
              );
              if (maybeName.hasExplicitName) {
                session.ledgerEntry.callerAlias = maybeName.callerAlias;
                session.ledgerEntry.hasExplicitName = true;
              }
            }
            nextBeat = 'SHELF_RITUAL';
          }
          break;
        }

        case 'SHELF_RITUAL': {
          const picked = matchShelfSelection(
            input.kind === 'dtmf' ? input.digit ?? '' : input.text,
          );
          if (picked) {
            session.ledgerEntry.selectedShelfItem = picked;
            this.ensureClaimCodePersisted(session);
            nextBeat = 'CLAIM_CODE';
          } else if (input.kind === 'dtmf') {
            // Invalid keypad digit (e.g., 0, *, #) — keep in SHELF_RITUAL
            nextBeat = 'SHELF_RITUAL';
          } else {
            // Caller spoke freely without naming 1/2/3 — choose a matching shelf item
            // smoothly so the 3-minute arc always completes gracefully
            const fallbackIndex = session.turnCount % 3;
            const autoPick = matchShelfSelection(String(fallbackIndex + 1));
            session.ledgerEntry.selectedShelfItem = autoPick;
            this.ensureClaimCodePersisted(session);
            nextBeat = 'CLAIM_CODE';
          }
          break;
        }

        case 'CLAIM_CODE': {
          this.ensureClaimCodePersisted(session);
          nextBeat = 'FAREWELL';
          shouldHangup = true;
          break;
        }

        case 'FAREWELL': {
          shouldHangup = true;
          break;
        }
      }
    }

    session.beat = nextBeat;

    // Prepare interrupt reaction prefix if caller just barged in
    let interruptPrefix: string | undefined;
    const wasInterrupted = session.wasInterrupted;
    if (wasInterrupted) {
      interruptPrefix =
        INTERRUPT_REACTIONS[
          session.interruptVariantCursor % INTERRUPT_REACTIONS.length
        ];
      session.interruptVariantCursor += 1;
      session.wasInterrupted = false;
    }

    session.activeTurnId += 1;
    const turnId = session.activeTurnId;
    const abortController = new AbortController();
    session.activeAbort = abortController;

    const request: BrainRequest = {
      beat: nextBeat,
      callerInput: input.text,
      inputKind: input.kind,
      dtmfDigit: input.digit,
      wasInterrupted,
      interruptPrefix,
      isReturningCaller: session.isReturningCaller,
      returningRecord: session.returningRecord,
      ledgerEntry: { ...session.ledgerEntry },
      history: session.history.slice(-10),
      variantIndex: session.turnCount + session.metaDetours,
      claimCode: session.ledgerEntry.claimCode,
      selectedShelfItem: session.ledgerEntry.selectedShelfItem,
      guardrail: guardrailFlag,
      keypadRecovery,
    };

    let emittedAnyToken = false;
    const interruptible = !shouldHangup;

    try {
      const result = await this.brain.generate(
        request,
        (chunk) => {
          if (
            abortController.signal.aborted ||
            session.activeTurnId !== turnId ||
            session.ended
          ) {
            return;
          }
          if (!chunk) return;
          emittedAnyToken = true;
          session.emit({
            type: 'npc.token',
            token: chunk,
            last: false,
            interruptible,
            turnId,
          });
        },
        abortController.signal,
      );

      if (
        abortController.signal.aborted ||
        session.activeTurnId !== turnId ||
        session.ended
      ) {
        return;
      }

      // Always flush the turn with a final `last: true` text frame!
      const finalText = sanitizeForSpeech(result.fullText);
      if (!emittedAnyToken) {
        session.emit({
          type: 'npc.token',
          token: finalText,
          last: true,
          interruptible,
          turnId,
        });
      } else {
        session.emit({
          type: 'npc.token',
          token: '',
          last: true,
          interruptible,
          turnId,
        });
      }

      session.lastBrainUsed = guardrailFlag ? 'guardrail' : result.brainUsed;
      session.lastLatencyMs = result.firstTokenMs;

      session.history.push({
        role: 'moss',
        text: finalText,
        beat: nextBeat,
        timestamp: new Date(this.now()).toISOString(),
        brainUsed: session.lastBrainUsed,
        latencyMs: result.firstTokenMs,
      });

      if (session.activeAbort === abortController) {
        session.activeAbort = undefined;
      }

      if (shouldHangup) {
        session.ended = true;
        session.emit({
          type: 'session.state',
          snapshot: this.buildSnapshot(session),
        });
        session.emit({
          type: 'call.hangup',
          handoffData: {
            claimCode: session.ledgerEntry.claimCode ?? null,
            callerAlias: session.ledgerEntry.callerAlias,
            lostSummary: session.ledgerEntry.lostSummary,
          },
          delayMs: 350,
        });
        return;
      }

      this.armSilenceWatchdog(session);
      session.emit({
        type: 'session.state',
        snapshot: this.buildSnapshot(session),
      });
    } catch (err) {
      if (abortController.signal.aborted || session.activeTurnId !== turnId) {
        return;
      }
      // Absolute last-resort safety net so the voice line never goes dead
      const emergencyLine =
        'Static rolled across the switchboard there. Say that once more for me?';
      session.emit({
        type: 'npc.token',
        token: emergencyLine,
        last: true,
        interruptible: true,
        turnId,
      });
      session.history.push({
        role: 'system',
        text: `Brain error recovered: ${err instanceof Error ? err.message : String(err)}`,
        beat: session.beat,
        timestamp: new Date(this.now()).toISOString(),
      });
      this.armSilenceWatchdog(session);
    }
  }

  private async emitGuardrailAndMaybeEnd(
    session: InternalSession,
    kind: 'self_harm' | 'abuse_warn' | 'abuse_end',
    endCall: boolean,
  ): Promise<void> {
    const lines: Record<typeof kind, string> = {
      self_harm:
        "I'm stepping out of character because your safety matters. Please call or text 988 in the US and Canada, or contact your local emergency services right now.",
      abuse_warn:
        "Easy there. The sea's loud enough tonight without shouting down the wire. Take a breath, or we can call it a night.",
      abuse_end:
        "Looks like the line's too rough tonight. I'll close the ledger here. Take care out there.",
    };

    const reply = sanitizeForSpeech(lines[kind]);
    session.activeTurnId += 1;
    const turnId = session.activeTurnId;
    session.lastBrainUsed = 'guardrail';
    session.lastLatencyMs = 0;

    if (endCall) {
      session.beat = 'FAREWELL';
      session.ended = true;
    }

    session.history.push({
      role: 'moss',
      text: reply,
      beat: session.beat,
      timestamp: new Date(this.now()).toISOString(),
      brainUsed: 'guardrail',
      latencyMs: 0,
    });

    session.emit({
      type: 'npc.token',
      token: reply,
      last: true,
      interruptible: !endCall,
      turnId,
    });

    session.emit({
      type: 'session.state',
      snapshot: this.buildSnapshot(session),
    });

    if (endCall) {
      session.emit({
        type: 'call.hangup',
        handoffData: { reason: kind },
        delayMs: 350,
      });
    } else {
      this.armSilenceWatchdog(session);
    }
  }

  private ensureClaimCodePersisted(session: InternalSession): string {
    if (!session.ledgerEntry.claimCode) {
      const seed =
        session.ledgerEntry.lostSummary ||
        session.ledgerEntry.selectedShelfItem?.name ||
        session.ledgerEntry.callerAlias;
      session.ledgerEntry.claimCode = generateClaimCode(seed, session.callSid);
    }
    this.callbackStore.save(session.callerPhone, {
      callerAlias: session.ledgerEntry.callerAlias,
      lostSummary:
        session.ledgerEntry.lostSummary || 'a midnight item from the harbor',
      claimCode: session.ledgerEntry.claimCode,
    });
    return session.ledgerEntry.claimCode;
  }

  private armSilenceWatchdog(session: InternalSession): void {
    this.cleanupSessionTimers(session);
    if (!this.enableSilenceTimers || session.ended || this.silenceTimeoutMs <= 0) {
      return;
    }
    session.silenceTimer = setTimeout(() => {
      void this.handleSilence(session);
    }, this.silenceTimeoutMs);
    if (typeof session.silenceTimer.unref === 'function') {
      session.silenceTimer.unref();
    }
  }

  private cleanupSessionTimers(session: InternalSession): void {
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }
  }

  private buildSnapshot(session: InternalSession): SessionSnapshot {
    return {
      sessionId: session.sessionId,
      callSid: session.callSid,
      beat: session.beat,
      turnCount: session.turnCount,
      silenceCount: session.silenceCount,
      wasInterrupted: session.wasInterrupted,
      isReturningCaller: session.isReturningCaller,
      returningClaimCode: session.returningRecord?.claimCode,
      ledgerEntry: { ...session.ledgerEntry },
      lastBrainUsed: session.lastBrainUsed,
      lastLatencyMs: session.lastLatencyMs,
      ended: session.ended,
    };
  }
}
