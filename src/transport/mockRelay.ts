import type { RawData, WebSocket } from 'ws';
import type { ConversationEngine } from '../engine/conversationEngine.js';
import {
  assertValidTwilioOutboundFrame,
  type OutEvent,
  type SessionSnapshot,
  type TwilioOutboundFrame,
} from '../types/events.js';

export interface MockRelayOptions {
  hangupDelayMs?: number;
}

/**
 * Browser Mock Phone WebSocket adapter (`wss://.../mock-relay`).
 * Strictly isomorphic to `twilioRelay.ts`: accepts and emits the EXACT same
 * Twilio ConversationRelay JSON wire frames (`setup`, `prompt`, `dtmf`,
 * `interrupt` -> `hints`, `text`, `play`, `end`), plus an isolated
 * `mock_telemetry` envelope strictly for the Browser Mock Phone's HUD inspector.
 */
export function attachMockRelaySocket(
  ws: WebSocket,
  engine: ConversationEngine,
  options: MockRelayOptions = {},
): void {
  let boundSessionId: string | undefined;
  let pendingHangupTimer: ReturnType<typeof setTimeout> | undefined;

  const sendWireFrame = (frame: TwilioOutboundFrame): void => {
    assertValidTwilioOutboundFrame(frame);
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify(frame));
  };

  const sendHudSnapshot = (snapshot: SessionSnapshot): void => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'mock_telemetry',
        snapshot,
      }),
    );
  };

  const emitOutEvent = (event: OutEvent): void => {
    switch (event.type) {
      case 'relay.hints':
        sendWireFrame({
          type: 'hints',
          hints: event.hints,
        });
        return;

      case 'npc.token':
        sendWireFrame({
          type: 'text',
          token: event.token,
          last: Boolean(event.last),
          interruptible: Boolean(event.interruptible),
        });
        return;

      case 'npc.play':
        sendWireFrame({
          type: 'play',
          source: event.source,
          ...(event.loop !== undefined ? { loop: event.loop } : {}),
          interruptible: Boolean(event.interruptible),
        });
        return;

      case 'call.hangup': {
        const delay = options.hangupDelayMs ?? event.delayMs ?? 300;
        const sendEnd = () => {
          sendWireFrame({
            type: 'end',
            ...(event.handoffData
              ? { handoffData: JSON.stringify(event.handoffData) }
              : {}),
          });
        };
        if (delay <= 0) {
          sendEnd();
        } else {
          pendingHangupTimer = setTimeout(sendEnd, delay);
          if (typeof pendingHangupTimer.unref === 'function') {
            pendingHangupTimer.unref();
          }
        }
        return;
      }

      case 'session.state':
        sendHudSnapshot(event.snapshot);
        return;
    }
  };

  let eventQueue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>) => {
    eventQueue = eventQueue.then(fn).catch(() => {});
  };

  ws.on('message', (raw: RawData) => {
    let parsed: unknown;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const type = msg.type;
    if (typeof type !== 'string') return;

    switch (type) {
      case 'setup': {
        const sessionId =
          typeof msg.sessionId === 'string' && msg.sessionId.trim()
            ? msg.sessionId.trim()
            : `mock-sess-${Date.now()}`;
        const callSid =
          typeof msg.callSid === 'string' && msg.callSid.trim()
            ? msg.callSid.trim()
            : `CA_MOCK_${Date.now()}`;
        boundSessionId = sessionId;
        const callerPhone =
          typeof msg.from === 'string' && msg.from.trim()
            ? msg.from.trim()
            : '+15550001984';

        enqueue(() =>
          engine.handleEvent(
            sessionId,
            {
              type: 'call.start',
              sessionId,
              callSid,
              callerPhone,
              direction:
                typeof msg.direction === 'string' ? msg.direction : 'inbound',
              isReconnect: msg.connectionType === 'reconnect',
              greetingDeliveredByTwiml: false,
            },
            emitOutEvent,
          ),
        );
        return;
      }

      case 'prompt': {
        if (!boundSessionId || typeof msg.voicePrompt !== 'string') return;
        if (msg.last === false) return;
        const sessionId = boundSessionId;
        const voicePrompt = msg.voicePrompt;
        enqueue(() =>
          engine.handleEvent(
            sessionId,
            { type: 'caller.speech', text: voicePrompt, isFinal: true },
            emitOutEvent,
          ),
        );
        return;
      }

      case 'dtmf': {
        if (!boundSessionId || typeof msg.digit !== 'string' || !msg.digit.trim()) {
          return;
        }
        const sessionId = boundSessionId;
        const digit = msg.digit.trim();
        enqueue(() =>
          engine.handleEvent(
            sessionId,
            { type: 'caller.dtmf', digit },
            emitOutEvent,
          ),
        );
        return;
      }

      case 'interrupt': {
        if (!boundSessionId) return;
        void engine.handleEvent(
          boundSessionId,
          {
            type: 'caller.interrupt',
            utteranceUntilInterrupt:
              typeof msg.utteranceUntilInterrupt === 'string'
                ? msg.utteranceUntilInterrupt
                : undefined,
            durationUntilInterruptMs:
              typeof msg.durationUntilInterruptMs === 'number'
                ? msg.durationUntilInterruptMs
                : undefined,
          },
          emitOutEvent,
        );
        return;
      }

      case 'mock_silence': {
        if (!boundSessionId) return;
        const sessionId = boundSessionId;
        enqueue(() =>
          engine.handleEvent(sessionId, { type: 'caller.silence' }, emitOutEvent),
        );
        return;
      }

      case 'mock_hangup': {
        if (!boundSessionId) return;
        const sessionId = boundSessionId;
        enqueue(() =>
          engine.handleEvent(
            sessionId,
            { type: 'call.end', reason: 'caller_hangup' },
            emitOutEvent,
          ),
        );
        return;
      }

      default:
        return;
    }
  });

  ws.on('close', () => {
    if (pendingHangupTimer) {
      clearTimeout(pendingHangupTimer);
      pendingHangupTimer = undefined;
    }
    if (boundSessionId) {
      void engine.handleEvent(
        boundSessionId,
        { type: 'call.end', reason: 'socket_closed' },
        () => {},
      );
    }
  });
}
