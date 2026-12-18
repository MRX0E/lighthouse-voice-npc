import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response, Router } from 'express';
import express from 'express';
import type { RawData, WebSocket } from 'ws';
import type { CallbackStore } from '../engine/callbackStore.js';
import type { ConversationEngine } from '../engine/conversationEngine.js';
import {
  MOSS_STT_HINTS,
  extractParticipantPhone,
  getOpeningGreeting,
} from '../engine/persona.js';
import {
  assertValidTwilioOutboundFrame,
  type OutEvent,
  type SessionSnapshot,
  type TwilioOutboundFrame,
} from '../types/events.js';

export interface TwilioRelayConfig {
  publicBaseUrl: string;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioPhoneNumber?: string;
  validateSignature: boolean;
  ttsProvider: string;
  voice?: string;
  transcriptionProvider: string;
  enableOutboundTrigger: boolean;
  judgeTriggerPin?: string;
  outboundRateLimitPerHour: number;
  maxCallDurationSeconds: number;
  hangupDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Checks whether TWILIO_VOICE contains an actual usable voice identifier
 * (rejecting empty strings or unconfigured placeholders like "<unselected>" / "<voice>").
 */
export function isConfiguredVoice(voice?: string): voice is string {
  if (!voice) return false;
  const trimmed = voice.trim();
  if (!trimmed) return false;
  if (trimmed.includes('<') || trimmed.includes('>')) return false;
  if (/^(todo|tbd|placeholder|changeme|none|null)$/i.test(trimmed)) return false;
  return true;
}

export interface TwimlBuilderParams {
  relayWsUrl: string;
  afterActionUrl: string;
  welcomeGreeting: string;
  ttsProvider?: string;
  voice?: string;
  transcriptionProvider?: string;
  hints?: string;
}

/**
 * Generates Twilio `<ConversationRelay>` TwiML.
 * CRITICAL PROTOCOL RULES:
 * - OMITS `voice` attribute completely when TWILIO_VOICE is empty/placeholder (prevents Error 64106).
 * - Always enables `applicationReconnect="true"` for buffered seamless WS reconnect.
 * - TwiML uses string enum `interruptible="any"` / `welcomeGreetingInterruptible="any"`,
 *   whereas WebSocket JSON frames strictly use boolean `interruptible`.
 */
export function buildConversationRelayTwiml(params: TwimlBuilderParams): string {
  const attrs: string[] = [
    `url="${escapeXml(params.relayWsUrl)}"`,
    `welcomeGreeting="${escapeXml(params.welcomeGreeting)}"`,
    `welcomeGreetingInterruptible="any"`,
    `interruptible="any"`,
    `dtmfDetection="true"`,
    `applicationReconnect="true"`,
  ];

  if (params.ttsProvider && params.ttsProvider.trim()) {
    attrs.push(`ttsProvider="${escapeXml(params.ttsProvider.trim())}"`);
  }

  // Strictly omit voice attribute when not configured to avoid Twilio Error 64106
  if (isConfiguredVoice(params.voice)) {
    attrs.push(`voice="${escapeXml(params.voice.trim())}"`);
  }

  if (params.transcriptionProvider && params.transcriptionProvider.trim()) {
    attrs.push(
      `transcriptionProvider="${escapeXml(params.transcriptionProvider.trim())}"`,
    );
  }

  const hints = params.hints || MOSS_STT_HINTS;
  attrs.push(`hints="${escapeXml(hints)}"`);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    `  <Connect action="${escapeXml(params.afterActionUrl)}">`,
    `    <ConversationRelay ${attrs.join(' ')}>`,
    '      <Parameter name="greetingDeliveredByTwiml" value="true" />',
    '    </ConversationRelay>',
    '  </Connect>',
    '</Response>',
  ].join('\n');
}

/**
 * Computes Twilio's official HMAC-SHA1 request signature for HTTP webhooks
 * and WebSocket upgrade handshakes.
 */
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params?: Record<string, unknown>,
): string {
  let payload = url;
  if (params && typeof params === 'object') {
    const sortedKeys = Object.keys(params).sort();
    for (const key of sortedKeys) {
      const value = params[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          payload += key + String(item ?? '');
        }
      } else if (value !== undefined && value !== null) {
        payload += key + String(value);
      }
    }
  }
  return crypto
    .createHmac('sha1', authToken)
    .update(payload, 'utf-8')
    .digest('base64');
}

export function validateTwilioSignature(
  authToken: string | undefined,
  signatureHeader: string | string[] | undefined,
  url: string,
  params?: Record<string, unknown>,
): boolean {
  if (!authToken || !authToken.trim()) return false;
  const signature = Array.isArray(signatureHeader)
    ? signatureHeader[0]
    : signatureHeader;
  if (!signature || !signature.trim()) return false;

  const expected = computeTwilioSignature(authToken.trim(), url, params);
  const expectedBuf = Buffer.from(expected, 'utf-8');
  const receivedBuf = Buffer.from(signature.trim(), 'utf-8');
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

export function resolvePublicHttpBase(
  req: Pick<IncomingMessage, 'headers'>,
  configuredBaseUrl?: string,
): string {
  if (configuredBaseUrl && configuredBaseUrl.trim()) {
    return configuredBaseUrl.trim().replace(/\/+$/, '');
  }
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']);
  const forwardedHost = firstHeader(req.headers['x-forwarded-host']);
  const host = forwardedHost || firstHeader(req.headers.host) || 'localhost:3000';
  const proto = forwardedProto || 'http';
  return `${proto}://${host}`;
}

export function httpBaseToWsBase(httpBase: string): string {
  if (httpBase.startsWith('https://')) {
    return `wss://${httpBase.slice('https://'.length)}`;
  }
  if (httpBase.startsWith('http://')) {
    return `ws://${httpBase.slice('http://'.length)}`;
  }
  return httpBase;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (!value) return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  return raw.split(',')[0]?.trim();
}

export function validateTwilioHttpRequest(
  req: Request,
  config: Pick<TwilioRelayConfig, 'validateSignature' | 'twilioAuthToken' | 'publicBaseUrl'>,
): boolean {
  if (!config.validateSignature) return true;
  const base = resolvePublicHttpBase(req, config.publicBaseUrl);
  const fullUrl = `${base}${req.originalUrl}`;
  const sig = req.header('X-Twilio-Signature');
  const bodyParams =
    req.body && typeof req.body === 'object'
      ? (req.body as Record<string, unknown>)
      : undefined;
  return validateTwilioSignature(config.twilioAuthToken, sig, fullUrl, bodyParams);
}

export function validateTwilioWsUpgradeRequest(
  req: IncomingMessage,
  config: Pick<TwilioRelayConfig, 'validateSignature' | 'twilioAuthToken' | 'publicBaseUrl'>,
): boolean {
  if (!config.validateSignature) return true;
  const httpBase = resolvePublicHttpBase(req, config.publicBaseUrl);
  const wsBase = httpBaseToWsBase(httpBase);
  const reqPath = req.url || '/relay';
  const wsUrl = `${wsBase}${reqPath}`;
  const sig = req.headers['x-twilio-signature'];

  if (validateTwilioSignature(config.twilioAuthToken, sig, wsUrl)) {
    return true;
  }
  // Also accept https:// signing if a proxy rewrote scheme before signing
  const httpUrl = `${httpBase}${reqPath}`;
  return validateTwilioSignature(config.twilioAuthToken, sig, httpUrl);
}

/**
 * Simple sliding-window per-IP rate limiter for POST /api/call-me.
 */
export class HourlyRateLimiter {
  private readonly hitsByIp = new Map<string, number[]>();
  private readonly maxPerHour: number;
  private readonly windowMs = 60 * 60 * 1000;
  private readonly now: () => number;

  constructor(maxPerHour = 3, now: () => number = () => Date.now()) {
    this.maxPerHour = Math.max(1, maxPerHour);
    this.now = now;
  }

  public checkAndConsume(ip: string): { allowed: boolean; retryAfterSec: number; remaining: number } {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const history = (this.hitsByIp.get(ip) ?? []).filter((ts) => ts > cutoff);

    if (history.length >= this.maxPerHour) {
      const oldest = history[0] ?? current;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1000));
      this.hitsByIp.set(ip, history);
      return { allowed: false, retryAfterSec, remaining: 0 };
    }

    history.push(current);
    this.hitsByIp.set(ip, history);
    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, this.maxPerHour - history.length),
    };
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf-8');
  const bBuf = Buffer.from(b, 'utf-8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

const E164_REGEX = /^\+[1-9]\d{7,14}$/;

export function createTwilioHttpRouter(deps: {
  config: TwilioRelayConfig;
  callbackStore: CallbackStore;
  rateLimiter?: HourlyRateLimiter;
}): Router {
  const router = express.Router();
  const { config, callbackStore } = deps;
  const rateLimiter =
    deps.rateLimiter ?? new HourlyRateLimiter(config.outboundRateLimitPerHour);
  const fetchImpl = config.fetchImpl ?? fetch;

  // POST /voice — Twilio inbound & outbound voice webhook returning ConversationRelay TwiML
  router.post('/voice', (req: Request, res: Response) => {
    if (!validateTwilioHttpRequest(req, config)) {
      res.status(403).type('text/plain').send('Forbidden: invalid X-Twilio-Signature');
      return;
    }

    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const participantPhone = extractParticipantPhone({
      direction: body.Direction,
      from: body.From,
      to: body.To,
    });
    const returningRecord = callbackStore.lookup(participantPhone);
    const welcomeGreeting = getOpeningGreeting(returningRecord);

    const httpBase = resolvePublicHttpBase(req, config.publicBaseUrl);
    const wsBase = httpBaseToWsBase(httpBase);

    const twiml = buildConversationRelayTwiml({
      relayWsUrl: `${wsBase}/relay`,
      afterActionUrl: `${httpBase}/voice/after`,
      welcomeGreeting,
      ttsProvider: config.ttsProvider,
      voice: config.voice,
      transcriptionProvider: config.transcriptionProvider,
      hints: MOSS_STT_HINTS,
    });

    res.status(200).type('text/xml; charset=utf-8').send(twiml);
  });

  // POST /voice/after — Twilio Connect action webhook invoked after ConversationRelay ends
  router.post('/voice/after', (req: Request, res: Response) => {
    if (!validateTwilioHttpRequest(req, config)) {
      res.status(403).type('text/plain').send('Forbidden: invalid X-Twilio-Signature');
      return;
    }
    res
      .status(200)
      .type('text/xml; charset=utf-8')
      .send('<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup/>\n</Response>');
  });

  // POST /api/call-me — Judge web-triggered outbound call with PIN + hourly rate limit + max duration
  router.post('/api/call-me', async (req: Request, res: Response) => {
    if (!config.enableOutboundTrigger) {
      res.status(503).json({
        ok: false,
        error:
          'Outbound trigger is disabled on this instance. Use the Browser Mock Phone below or dial the live Twilio number directly.',
      });
      return;
    }

    const body = (req.body ?? {}) as { phoneNumber?: string; pin?: string };

    // Optional judge access PIN protection
    if (config.judgeTriggerPin && config.judgeTriggerPin.trim().length > 0) {
      const providedPin = typeof body.pin === 'string' ? body.pin.trim() : '';
      if (!timingSafeStringEqual(providedPin, config.judgeTriggerPin.trim())) {
        res.status(401).json({
          ok: false,
          error: 'Invalid access PIN.',
        });
        return;
      }
    }

    const toNumber =
      typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : '';
    if (!E164_REGEX.test(toNumber)) {
      res.status(400).json({
        ok: false,
        error: 'Phone number must be valid E.164 format (e.g. +14155550199).',
      });
      return;
    }

    const clientIp =
      firstHeader(req.headers['x-forwarded-for']) ||
      req.ip ||
      req.socket.remoteAddress ||
      'unknown';
    const limit = rateLimiter.checkAndConsume(clientIp);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({
        ok: false,
        error: `Rate limit exceeded (max ${config.outboundRateLimitPerHour} outbound calls per hour per IP).`,
        retryAfterSeconds: limit.retryAfterSec,
      });
      return;
    }

    if (
      !config.twilioAccountSid ||
      !config.twilioAuthToken ||
      !config.twilioPhoneNumber
    ) {
      res.status(503).json({
        ok: false,
        error:
          'Twilio credentials are not configured yet. Use the Browser Mock Phone to test Moss locally.',
      });
      return;
    }

    const httpBase = resolvePublicHttpBase(req, config.publicBaseUrl);
    const voiceUrl = `${httpBase}/voice`;

    const form = new URLSearchParams({
      To: toNumber,
      From: config.twilioPhoneNumber,
      Url: voiceUrl,
      Method: 'POST',
      TimeLimit: String(config.maxCallDurationSeconds),
    });

    const authHeader = Buffer.from(
      `${config.twilioAccountSid}:${config.twilioAuthToken}`,
      'utf-8',
    ).toString('base64');

    try {
      const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
        config.twilioAccountSid,
      )}/Calls.json`;
      const response = await fetchImpl(twilioUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        sid?: string;
        message?: string;
      };
      if (!response.ok) {
        res.status(502).json({
          ok: false,
          error: payload.message || `Twilio outbound call failed (${response.status}).`,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        callSid: payload.sid ?? 'queued',
        maxDurationSeconds: config.maxCallDurationSeconds,
        remainingCallsThisHour: limit.remaining,
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to initiate outbound call.',
      });
    }
  });

  return router;
}

export interface AttachRelayOptions {
  hangupDelayMs?: number;
  onOutboundFrame?: (frame: TwilioOutboundFrame) => void;
  onStateSnapshot?: (snapshot: SessionSnapshot) => void;
}

/**
 * Translates between a live Twilio ConversationRelay WebSocket and the
 * transport-agnostic ConversationEngine.
 * Strictly validates every outbound frame with `assertValidTwilioOutboundFrame`
 * and drops malformed/unknown inbound frames silently (zero output).
 */
export function attachTwilioRelaySocket(
  ws: WebSocket,
  engine: ConversationEngine,
  options: AttachRelayOptions = {},
): void {
  let boundSessionId: string | undefined;
  let pendingHangupTimer: ReturnType<typeof setTimeout> | undefined;

  const safeSendFrame = (frame: TwilioOutboundFrame): void => {
    assertValidTwilioOutboundFrame(frame);
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify(frame));
    options.onOutboundFrame?.(frame);
  };

  const emitOutEvent = (event: OutEvent): void => {
    switch (event.type) {
      case 'relay.hints':
        safeSendFrame({
          type: 'hints',
          hints: event.hints,
        });
        return;

      case 'npc.token':
        safeSendFrame({
          type: 'text',
          token: event.token,
          last: Boolean(event.last),
          interruptible: Boolean(event.interruptible),
        });
        return;

      case 'npc.play':
        safeSendFrame({
          type: 'play',
          source: event.source,
          ...(event.loop !== undefined ? { loop: event.loop } : {}),
          interruptible: Boolean(event.interruptible),
        });
        return;

      case 'call.hangup': {
        const delay = options.hangupDelayMs ?? event.delayMs ?? 300;
        const sendEnd = () => {
          safeSendFrame({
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
        // NEVER emit internal telemetry over Twilio's WebSocket wire!
        options.onStateSnapshot?.(event.snapshot);
        return;
    }
  };

  // Serialize async event handling per socket to preserve strict turn ordering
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
      // Malformed JSON -> emit ZERO outbound frames
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const type = msg.type;
    if (typeof type !== 'string') {
      return;
    }

    switch (type) {
      case 'setup': {
        const sessionId =
          typeof msg.sessionId === 'string' && msg.sessionId.trim()
            ? msg.sessionId.trim()
            : undefined;
        const callSid =
          typeof msg.callSid === 'string' && msg.callSid.trim()
            ? msg.callSid.trim()
            : undefined;
        if (!sessionId || !callSid) {
          // Incomplete setup frame -> zero output
          return;
        }
        boundSessionId = sessionId;
        const customParameters =
          msg.customParameters && typeof msg.customParameters === 'object'
            ? (msg.customParameters as Record<string, string>)
            : undefined;
        const callerPhone = extractParticipantPhone({
          direction: typeof msg.direction === 'string' ? msg.direction : undefined,
          from: typeof msg.from === 'string' ? msg.from : undefined,
          to: typeof msg.to === 'string' ? msg.to : undefined,
        });

        enqueue(() =>
          engine.handleEvent(
            sessionId,
            {
              type: 'call.start',
              sessionId,
              callSid,
              callerPhone,
              direction: typeof msg.direction === 'string' ? msg.direction : undefined,
              isReconnect: msg.connectionType === 'reconnect',
              greetingDeliveredByTwiml:
                customParameters?.greetingDeliveredByTwiml === 'true',
            },
            emitOutEvent,
          ),
        );
        return;
      }

      case 'prompt': {
        if (!boundSessionId || typeof msg.voicePrompt !== 'string') return;
        // Wait for final utterance when Twilio explicitly marks interim frames last: false
        if (msg.last === false) return;
        const voicePrompt = msg.voicePrompt;
        const lang = typeof msg.lang === 'string' ? msg.lang : undefined;
        const sessionId = boundSessionId;
        enqueue(() =>
          engine.handleEvent(
            sessionId,
            { type: 'caller.speech', text: voicePrompt, isFinal: true, lang },
            emitOutEvent,
          ),
        );
        return;
      }

      case 'dtmf': {
        if (!boundSessionId || typeof msg.digit !== 'string' || !msg.digit.trim()) {
          return;
        }
        const digit = msg.digit.trim();
        const sessionId = boundSessionId;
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
        // Interrupts bypass queue delay so AbortController fires immediately!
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

      case 'error': {
        if (!boundSessionId) return;
        const description =
          typeof msg.description === 'string' ? msg.description : 'Unknown relay error';
        const sessionId = boundSessionId;
        enqueue(() =>
          engine.handleEvent(
            sessionId,
            { type: 'call.error', description },
            emitOutEvent,
          ),
        );
        return;
      }

      default:
        // Unknown frame type -> strictly ignore with ZERO outbound frames
        return;
    }
  });

  ws.on('close', () => {
    if (pendingHangupTimer) {
      clearTimeout(pendingHangupTimer);
      pendingHangupTimer = undefined;
    }
    // Keep session in memory briefly on close so applicationReconnect="true" can restore it.
    // Only silence timers are paused if disconnected? Actually engine handles reconnect cleanly!
  });
}
