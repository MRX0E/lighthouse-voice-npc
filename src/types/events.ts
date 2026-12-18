export type ConversationBeat =
  | 'OPENING'
  | 'INTAKE'
  | 'SHELF_RITUAL'
  | 'CLAIM_CODE'
  | 'FAREWELL';

export type BrainMode = 'auto' | 'llm' | 'scripted';
export type BrainSource = 'llm' | 'scripted' | 'opening' | 'guardrail' | 'silence';

export interface ShelfItem {
  digit: '1' | '2' | '3';
  id: string;
  name: string;
  shortLabel: string;
  detail: string;
  resonance: string;
}

export interface LedgerEntry {
  callerAlias: string;
  hasExplicitName: boolean;
  lostSummary: string;
  rawLostUtterance: string;
  selectedShelfItem?: ShelfItem;
  claimCode?: string;
  createdAt: string;
}

export interface CallbackRecord {
  phoneHash: string;
  callerAlias: string;
  lostSummary: string;
  claimCode: string;
  visitCount: number;
  updatedAt: string;
}

export interface TranscriptTurn {
  role: 'caller' | 'moss' | 'system';
  text: string;
  beat: ConversationBeat;
  timestamp: string;
  brainUsed?: BrainSource;
  latencyMs?: number;
}

export interface SessionSnapshot {
  sessionId: string;
  callSid: string;
  beat: ConversationBeat;
  turnCount: number;
  silenceCount: number;
  wasInterrupted: boolean;
  isReturningCaller: boolean;
  returningClaimCode?: string;
  ledgerEntry: LedgerEntry;
  lastBrainUsed?: BrainSource;
  lastLatencyMs?: number;
  ended: boolean;
}

// ---------------------------------------------------------------------------
// Twilio ConversationRelay Wire Protocol Frames
// ---------------------------------------------------------------------------

export interface TwilioSetupFrame {
  type: 'setup';
  sessionId: string;
  callSid: string;
  accountSid?: string;
  parentCallSid?: string;
  from?: string;
  to?: string;
  forwardedFrom?: string;
  callerName?: string;
  direction?: string;
  callType?: string;
  callStatus?: string;
  customParameters?: Record<string, string>;
  connectionType?: 'initial' | 'reconnect' | string;
}

export interface TwilioPromptFrame {
  type: 'prompt';
  voicePrompt: string;
  lang?: string;
  last?: boolean;
}

export interface TwilioDtmfFrame {
  type: 'dtmf';
  digit: string;
}

export interface TwilioInterruptFrame {
  type: 'interrupt';
  utteranceUntilInterrupt?: string;
  durationUntilInterruptMs?: number;
}

export interface TwilioErrorFrame {
  type: 'error';
  description?: string;
}

export type TwilioInboundFrame =
  | TwilioSetupFrame
  | TwilioPromptFrame
  | TwilioDtmfFrame
  | TwilioInterruptFrame
  | TwilioErrorFrame;

/**
 * CRITICAL PROTOCOL RULE (Twilio Error 64101 prevention):
 * On WebSocket `text` and `play` frames, `interruptible` and `preemptible`
 * MUST be booleans (never strings like "any" or "none").
 */
export interface TwilioTextFrame {
  type: 'text';
  token: string;
  last: boolean;
  interruptible?: boolean;
  preemptible?: boolean;
  lang?: string;
}

export interface TwilioPlayFrame {
  type: 'play';
  source: string;
  loop?: number;
  interruptible?: boolean;
  preemptible?: boolean;
}

export interface TwilioHintsFrame {
  type: 'hints';
  hints: string;
}

export interface TwilioEndFrame {
  type: 'end';
  handoffData?: string;
}

export type TwilioOutboundFrame =
  | TwilioTextFrame
  | TwilioPlayFrame
  | TwilioHintsFrame
  | TwilioEndFrame;

/**
 * Runtime guard verifying that any frame transmitted over the Twilio
 * ConversationRelay WebSocket strictly complies with Twilio's schema.
 */
export function assertValidTwilioOutboundFrame(
  frame: unknown,
): asserts frame is TwilioOutboundFrame {
  if (!frame || typeof frame !== 'object') {
    throw new Error('Twilio outbound frame must be a non-null object');
  }
  const f = frame as Record<string, unknown>;
  switch (f.type) {
    case 'text': {
      if (typeof f.token !== 'string') {
        throw new Error('Twilio text frame requires string "token"');
      }
      if (typeof f.last !== 'boolean') {
        throw new Error('Twilio text frame requires boolean "last"');
      }
      if (f.interruptible !== undefined && typeof f.interruptible !== 'boolean') {
        throw new Error(
          `Twilio text frame "interruptible" MUST be boolean (got ${typeof f.interruptible}) to prevent Error 64101`,
        );
      }
      if (f.preemptible !== undefined && typeof f.preemptible !== 'boolean') {
        throw new Error(
          `Twilio text frame "preemptible" MUST be boolean (got ${typeof f.preemptible}) to prevent Error 64101`,
        );
      }
      return;
    }
    case 'play': {
      if (typeof f.source !== 'string' || f.source.trim().length === 0) {
        throw new Error('Twilio play frame requires non-empty string "source"');
      }
      if (f.interruptible !== undefined && typeof f.interruptible !== 'boolean') {
        throw new Error(
          `Twilio play frame "interruptible" MUST be boolean (got ${typeof f.interruptible}) to prevent Error 64101`,
        );
      }
      if (f.preemptible !== undefined && typeof f.preemptible !== 'boolean') {
        throw new Error(
          `Twilio play frame "preemptible" MUST be boolean (got ${typeof f.preemptible}) to prevent Error 64101`,
        );
      }
      return;
    }
    case 'hints': {
      if (typeof f.hints !== 'string' || f.hints.trim().length === 0) {
        throw new Error('Twilio hints frame requires non-empty string "hints"');
      }
      return;
    }
    case 'end': {
      if (f.handoffData !== undefined && typeof f.handoffData !== 'string') {
        throw new Error('Twilio end frame "handoffData" must be a string if provided');
      }
      return;
    }
    default:
      throw new Error(`Unsupported Twilio outbound frame type: ${String(f.type)}`);
  }
}

// ---------------------------------------------------------------------------
// Decoupled Engine Events (Transport <-> Engine)
// ---------------------------------------------------------------------------

export type InEvent =
  | {
      type: 'call.start';
      sessionId: string;
      callSid: string;
      callerPhone?: string;
      direction?: string;
      isReconnect?: boolean;
      greetingDeliveredByTwiml?: boolean;
    }
  | {
      type: 'caller.speech';
      text: string;
      isFinal?: boolean;
      lang?: string;
    }
  | {
      type: 'caller.dtmf';
      digit: string;
    }
  | {
      type: 'caller.interrupt';
      utteranceUntilInterrupt?: string;
      durationUntilInterruptMs?: number;
    }
  | {
      type: 'caller.silence';
    }
  | {
      type: 'call.error';
      description: string;
    }
  | {
      type: 'call.end';
      reason?: string;
    };

export type OutEvent =
  | {
      type: 'relay.hints';
      hints: string;
    }
  | {
      type: 'npc.token';
      token: string;
      last: boolean;
      interruptible: boolean;
      turnId: number;
    }
  | {
      type: 'npc.play';
      source: string;
      loop?: number;
      interruptible: boolean;
    }
  | {
      type: 'call.hangup';
      handoffData?: Record<string, unknown>;
      delayMs?: number;
    }
  | {
      type: 'session.state';
      snapshot: SessionSnapshot;
    };

// ---------------------------------------------------------------------------
// Brain Interface (Engine <-> Dual Brain)
// ---------------------------------------------------------------------------

export interface BrainRequest {
  beat: ConversationBeat;
  callerInput: string;
  inputKind: 'speech' | 'dtmf';
  dtmfDigit?: string;
  wasInterrupted: boolean;
  interruptPrefix?: string;
  isReturningCaller: boolean;
  returningRecord?: CallbackRecord;
  ledgerEntry: LedgerEntry;
  history: TranscriptTurn[];
  variantIndex: number;
  claimCode?: string;
  selectedShelfItem?: ShelfItem;
  guardrail?: 'ai_meta' | 'abuse_warn' | 'abuse_end' | 'self_harm';
  silenceLevel?: 1 | 2 | 3;
  keypadRecovery?: boolean;
}

export interface BrainResult {
  fullText: string;
  brainUsed: 'llm' | 'scripted';
  firstTokenMs: number;
  totalMs: number;
  fellBack: boolean;
  fallbackReason?: string;
}

export interface VoiceBrain {
  readonly name: string;
  generate(
    request: BrainRequest,
    onToken: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<BrainResult>;
}
