import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CallbackStore } from '../src/engine/callbackStore.js';
import { createLighthouseServer, type LighthouseAppInstance } from '../src/server.js';
import {
  HourlyRateLimiter,
  buildConversationRelayTwiml,
  computeTwilioSignature,
} from '../src/transport/twilioRelay.js';
import {
  assertValidTwilioOutboundFrame,
  type TwilioOutboundFrame,
} from '../src/types/events.js';

function waitForFrames(
  ws: WebSocket,
  predicate: (frames: Record<string, unknown>[]) => boolean,
  timeoutMs = 3000,
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const collected: Record<string, unknown>[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for WS frames. Received (${collected.length}): ${JSON.stringify(collected)}`,
        ),
      );
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
      collected.push(parsed);
      if (predicate(collected)) {
        cleanup();
        resolve(collected);
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

describe('Twilio ConversationRelay strict protocol compliance (Lifeline Assertions)', () => {
  const instances: LighthouseAppInstance[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      const inst = instances.pop();
      if (inst) await inst.close();
    }
  });

  // WHATWG Fetch standard forbidden ports that Node's undici fetch() rejects with "bad port"
  const FETCH_BAD_PORTS = new Set([
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
    87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
    139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
    540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
    2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
    10080,
  ]);

  async function startServer(
    overrides: Parameters<typeof createLighthouseServer>[0] = {},
  ): Promise<{ inst: LighthouseAppInstance; port: number; baseUrl: string; wsBase: string }> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const inst = createLighthouseServer({
        brainMode: 'scripted',
        enableSilenceTimers: false,
        hangupDelayMs: 25,
        ...overrides,
      });
      await new Promise<void>((resolve) => {
        inst.server.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = inst.server.address() as AddressInfo;
      if (FETCH_BAD_PORTS.has(addr.port)) {
        await inst.close();
        continue;
      }
      instances.push(inst);
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const wsBase = `ws://127.0.0.1:${addr.port}`;
      return { inst, port: addr.port, baseUrl, wsBase };
    }
    throw new Error('Failed to bind a non-forbidden ephemeral test port');
  }

  it('rejects string interruptible on text/play frames at runtime guard (prevents Twilio Error 64101)', () => {
    expect(() =>
      assertValidTwilioOutboundFrame({
        type: 'text',
        token: 'hello',
        last: true,
        interruptible: 'any',
      }),
    ).toThrow(/boolean/i);

    expect(() =>
      assertValidTwilioOutboundFrame({
        type: 'play',
        source: 'https://example.com/chime.mp3',
        interruptible: 'speech',
      }),
    ).toThrow(/boolean/i);

    expect(() =>
      assertValidTwilioOutboundFrame({
        type: 'text',
        token: 'valid',
        last: true,
        interruptible: true,
      }),
    ).not.toThrow();

    expect(() =>
      assertValidTwilioOutboundFrame({
        type: 'play',
        source: 'https://example.com/chime.mp3',
        interruptible: false,
      }),
    ).not.toThrow();
  });

  it('omits voice attribute when TWILIO_VOICE is unset/empty/placeholder (prevents Error 64106) and enables applicationReconnect="true"', async () => {
    // Direct TwiML builder assertions for empty & placeholder values
    for (const badVoice of [undefined, '', '   ', '<unselected>', '<voice-id>', 'TBD']) {
      const xml = buildConversationRelayTwiml({
        relayWsUrl: 'wss://lighthouse.example.com/relay',
        afterActionUrl: 'https://lighthouse.example.com/voice/after',
        welcomeGreeting: 'Last Lighthouse, night desk.',
        ttsProvider: 'ElevenLabs',
        voice: badVoice,
      });
      expect(xml).not.toMatch(/\bvoice=/i);
      expect(xml).toContain('applicationReconnect="true"');
      expect(xml).toContain('interruptible="any"');
      expect(xml).toContain('welcomeGreetingInterruptible="any"');
      expect(xml).toContain('dtmfDetection="true"');
    }

    // Explicit valid voice ID IS rendered
    const withVoice = buildConversationRelayTwiml({
      relayWsUrl: 'wss://lighthouse.example.com/relay',
      afterActionUrl: 'https://lighthouse.example.com/voice/after',
      welcomeGreeting: 'Last Lighthouse, night desk.',
      ttsProvider: 'ElevenLabs',
      voice: 'UgBBYS2sOqTuMpoF3BR0',
    });
    expect(withVoice).toContain('voice="UgBBYS2sOqTuMpoF3BR0"');

    // Verify live POST /voice endpoint with no TWILIO_VOICE configured
    const { baseUrl } = await startServer({
      twilio: {
        publicBaseUrl: 'https://lighthouse.example.com',
        validateSignature: false,
        ttsProvider: 'ElevenLabs',
        voice: '',
        transcriptionProvider: 'Deepgram',
        enableOutboundTrigger: false,
        outboundRateLimitPerHour: 3,
        maxCallDurationSeconds: 210,
      },
    });

    const resp = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: '+14155550199', CallSid: 'CA_VOICE_1' }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toContain('text/xml');
    const twiml = await resp.text();
    expect(twiml).not.toMatch(/\bvoice=/i);
    expect(twiml).toContain('applicationReconnect="true"');
    expect(twiml).toContain('url="wss://lighthouse.example.com/relay"');
    expect(twiml).toContain('greetingDeliveredByTwiml');
  });

  it('recognizes returning callers in POST /voice TwiML welcomeGreeting for both inbound (From) and outbound (To) calls', async () => {
    const store = new CallbackStore({ hmacSecret: 'twiml-return-secret' });
    store.save('+14155550888', {
      callerAlias: 'Elena',
      lostSummary: 'her silver compass',
      claimCode: 'COMPASS-COVE-77',
    });

    const { baseUrl } = await startServer({ callbackStore: store });

    // Inbound call (caller is From)
    const inboundRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        Direction: 'inbound',
        From: '+14155550888',
        To: '+15550100000',
      }),
    });
    expect(inboundRes.status).toBe(200);
    const inboundXml = await inboundRes.text();
    expect(inboundXml).toContain('COMPASS-COVE-77');
    expect(inboundXml).toContain('Elena');

    // Outbound-api call (judge recipient is To)
    const outboundRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        Direction: 'outbound-api',
        From: '+15550100000',
        To: '+14155550888',
      }),
    });
    expect(outboundRes.status).toBe(200);
    const outboundXml = await outboundRes.text();
    expect(outboundXml).toContain('COMPASS-COVE-77');
    expect(outboundXml).toContain('Elena');
  });

  it('validates every WS frame during full replay: boolean interruptible, last:true flush, immediate hints, and zero output on invalid frames', async () => {
    const { wsBase } = await startServer();
    const ws = new WebSocket(`${wsBase}/relay`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const allReceived: Record<string, unknown>[] = [];
    ws.on('message', (raw) => {
      allReceived.push(JSON.parse(raw.toString('utf-8')) as Record<string, unknown>);
    });

    // 1. Malformed / unknown frames MUST emit ZERO outbound frames
    ws.send('not-valid-json{{{');
    ws.send(JSON.stringify([1, 2, 3]));
    ws.send(JSON.stringify({ type: 'unknown_event', foo: 'bar' }));
    ws.send(JSON.stringify({ type: 'setup' })); // missing sessionId & callSid
    await new Promise((r) => setTimeout(r, 80));
    expect(allReceived.length).toBe(0);

    // 2. Valid setup -> MUST receive hints frame immediately, followed by opening text ending in last:true
    const setupDone = waitForFrames(ws, (frames) =>
      frames.some((f) => f.type === 'text' && f.last === true),
    );
    ws.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX_PROTO_1',
        callSid: 'CA_PROTO_1',
        from: '+14155550200',
        to: '+15550100000',
        direction: 'inbound',
      }),
    );
    const setupFrames = await setupDone;
    expect(setupFrames[0]).toMatchObject({ type: 'hints' });
    expect(String(setupFrames[0].hints)).toContain('Moss');
    expect(String(setupFrames[0].hints)).toContain('lighthouse');

    // 3. Turn through INTAKE -> SHELF_RITUAL -> DTMF "2" -> FAREWELL + end
    const turn1Done = waitForFrames(ws, (frames) =>
      frames.some((f) => f.type === 'text' && f.last === true),
    );
    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: "I'm Sam and I lost an unsent apology.",
        last: true,
      }),
    );
    const turn1Frames = await turn1Done;
    expect(turn1Frames.at(-1)).toMatchObject({ type: 'text', last: true });

    const turn2Done = waitForFrames(ws, (frames) =>
      frames.some((f) => f.type === 'text' && f.last === true),
    );
    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Last autumn on the ferry.',
        last: true,
      }),
    );
    const turn2Frames = await turn2Done;
    expect(turn2Frames.at(-1)).toMatchObject({ type: 'text', last: true });

    const turn3Done = waitForFrames(ws, (frames) =>
      frames.some((f) => f.type === 'text' && f.last === true),
    );
    ws.send(JSON.stringify({ type: 'dtmf', digit: '2' }));
    const turn3Frames = await turn3Done;
    expect(turn3Frames.at(-1)).toMatchObject({ type: 'text', last: true });

    const endDone = waitForFrames(ws, (frames) =>
      frames.some((f) => f.type === 'end'),
    );
    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Ink it closed, goodnight Moss.',
        last: true,
      }),
    );
    const farewellFrames = await endDone;
    expect(farewellFrames.some((f) => f.type === 'text' && f.last === true)).toBe(true);
    const endFrame = farewellFrames.find((f) => f.type === 'end');
    expect(endFrame).toBeDefined();
    expect(typeof endFrame?.handoffData).toBe('string');
    const handoff = JSON.parse(String(endFrame?.handoffData)) as { claimCode?: string };
    expect(handoff.claimCode).toMatch(/^[A-Z]+-[A-Z]+-\d{2}$/);

    // 4. Schema-validate EVERY single frame emitted over /relay during the entire session
    expect(allReceived.length).toBeGreaterThan(5);
    for (const frame of allReceived) {
      expect(() => assertValidTwilioOutboundFrame(frame)).not.toThrow();
      const typed = frame as unknown as TwilioOutboundFrame;
      if (typed.type === 'text' || typed.type === 'play') {
        expect(typeof typed.interruptible).toBe('boolean');
      }
      // Must NEVER leak mock_telemetry or session.state over Twilio WS
      expect(frame.type).not.toBe('mock_telemetry');
      expect(frame.type).not.toBe('session.state');
    }

    ws.close();
  });

  it('restores active session state seamlessly on setup connectionType="reconnect"', async () => {
    const { inst, wsBase } = await startServer();

    // Connection 1: progress to SHELF_RITUAL
    const ws1 = new WebSocket(`${wsBase}/relay`);
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', reject);
    });

    const s1 = waitForFrames(ws1, (f) => f.some((x) => x.type === 'hints'));
    ws1.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX_RECON_1',
        callSid: 'CA_RECON_1',
        from: '+14155550333',
        customParameters: { greetingDeliveredByTwiml: 'true' },
      }),
    );
    await s1;

    const t1 = waitForFrames(ws1, (f) => f.some((x) => x.type === 'text' && x.last === true));
    ws1.send(JSON.stringify({ type: 'prompt', voicePrompt: "I'm Rio, I lost my brass ring." }));
    await t1;

    const t2 = waitForFrames(ws1, (f) => f.some((x) => x.type === 'text' && x.last === true));
    ws1.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Down by the lighthouse stairs.' }));
    await t2;
    expect(inst.engine.getSnapshot('VX_RECON_1')?.beat).toBe('SHELF_RITUAL');

    // Simulate network drop
    ws1.close();
    await new Promise((r) => setTimeout(r, 40));

    // Connection 2: Twilio reconnects with connectionType="reconnect"
    const ws2 = new WebSocket(`${wsBase}/relay`);
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', reject);
    });

    const reconHints = waitForFrames(ws2, (f) => f.some((x) => x.type === 'hints'));
    ws2.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX_RECON_1',
        callSid: 'CA_RECON_1',
        from: '+14155550333',
        connectionType: 'reconnect',
      }),
    );
    await reconHints;
    // State preserved at SHELF_RITUAL (did NOT reset to OPENING)
    expect(inst.engine.getSnapshot('VX_RECON_1')?.beat).toBe('SHELF_RITUAL');
    expect(inst.engine.getSnapshot('VX_RECON_1')?.ledgerEntry.callerAlias).toBe('Rio');

    // Immediately pressing DTMF 1 after reconnect advances to CLAIM_CODE
    const t3 = waitForFrames(ws2, (f) => f.some((x) => x.type === 'text' && x.last === true));
    ws2.send(JSON.stringify({ type: 'dtmf', digit: '1' }));
    const frames3 = await t3;
    const text3 = frames3
      .filter((f) => f.type === 'text')
      .map((f) => String(f.token))
      .join('');
    expect(inst.engine.getSnapshot('VX_RECON_1')?.beat).toBe('CLAIM_CODE');
    expect(text3).toContain(inst.engine.getSnapshot('VX_RECON_1')?.ledgerEntry.claimCode ?? '');
    ws2.close();
  });

  it('enforces dual HTTP + WebSocket X-Twilio-Signature validation when TWILIO_VALIDATE_SIGNATURE=true', async () => {
    const authToken = 'test_super_secret_twilio_auth_token_12345';
    const { baseUrl, wsBase, port } = await startServer({
      twilio: {
        publicBaseUrl: '',
        twilioAuthToken: authToken,
        validateSignature: true,
        ttsProvider: 'ElevenLabs',
        transcriptionProvider: 'Deepgram',
        enableOutboundTrigger: false,
        outboundRateLimitPerHour: 3,
        maxCallDurationSeconds: 210,
      },
    });

    const formBody = { From: '+14155550777', CallSid: 'CA_SIG_1' };

    // 1. HTTP POST /voice with forged signature -> 403
    const forgedHttp = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': 'Zm9yZ2VkLXNpZ25hdHVyZQ==',
      },
      body: new URLSearchParams(formBody),
    });
    expect(forgedHttp.status).toBe(403);

    // 2. HTTP POST /voice with valid signature -> 200
    const voiceUrl = `http://127.0.0.1:${port}/voice`;
    const validHttpSig = computeTwilioSignature(authToken, voiceUrl, formBody);
    const validHttp = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': validHttpSig,
      },
      body: new URLSearchParams(formBody),
    });
    expect(validHttp.status).toBe(200);
    expect(await validHttp.text()).toContain('<ConversationRelay');

    // 3. HTTP POST /voice/after with missing signature -> 403, valid -> 200
    const forgedAfter = await fetch(`${baseUrl}/voice/after`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_SIG_1' }),
    });
    expect(forgedAfter.status).toBe(403);

    const afterUrl = `http://127.0.0.1:${port}/voice/after`;
    const validAfterSig = computeTwilioSignature(authToken, afterUrl, { CallSid: 'CA_SIG_1' });
    const validAfter = await fetch(`${baseUrl}/voice/after`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': validAfterSig,
      },
      body: new URLSearchParams({ CallSid: 'CA_SIG_1' }),
    });
    expect(validAfter.status).toBe(200);

    // 4. WebSocket upgrade /relay with forged signature -> rejected with 403
    const forgedWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/relay`, {
        headers: { 'X-Twilio-Signature': 'invalid-ws-signature' },
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Forged WS should never open'));
      });
    });
    expect(forgedWsStatus).toBe(403);

    // 5. WebSocket upgrade /relay with valid HMAC-SHA1 signature -> succeeds!
    const relayWsUrl = `ws://127.0.0.1:${port}/relay`;
    const validWsSig = computeTwilioSignature(authToken, relayWsUrl);
    const validWs = new WebSocket(`${wsBase}/relay`, {
      headers: { 'X-Twilio-Signature': validWsSig },
    });
    await new Promise<void>((resolve, reject) => {
      validWs.once('open', () => resolve());
      validWs.once('error', reject);
    });
    const hintsReceived = waitForFrames(validWs, (f) => f.some((x) => x.type === 'hints'));
    validWs.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX_SIG_WS',
        callSid: 'CA_SIG_WS',
      }),
    );
    const frames = await hintsReceived;
    expect(frames[0]).toMatchObject({ type: 'hints' });
    validWs.close();
  });

  it('protects POST /api/call-me with PIN check, E.164 validation, hourly rate limit, and 210s TimeLimit', async () => {
    const capturedBodies: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ sid: 'CA_OUTBOUND_MOCK_99' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const { baseUrl } = await startServer({
      callbackStore: new CallbackStore({ hmacSecret: 'outbound-secret' }),
      rateLimiter: new HourlyRateLimiter(2),
      twilio: {
        publicBaseUrl: 'https://lighthouse.example.com',
        twilioAccountSid: 'AC_MOCK_TEST_ONLY',
        twilioAuthToken: 'mock_token',
        twilioPhoneNumber: '+15550100000',
        validateSignature: false,
        ttsProvider: 'ElevenLabs',
        transcriptionProvider: 'Deepgram',
        enableOutboundTrigger: true,
        judgeTriggerPin: 'LIGHTHOUSE2027',
        outboundRateLimitPerHour: 2,
        maxCallDurationSeconds: 210,
        fetchImpl: mockFetch,
      },
    });

    // Wrong PIN -> 401
    const badPin = await fetch(`${baseUrl}/api/call-me`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+14155550199', pin: 'WRONG' }),
    });
    expect(badPin.status).toBe(401);

    // Invalid phone -> 400
    const badPhone = await fetch(`${baseUrl}/api/call-me`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '415-555-0199', pin: 'LIGHTHOUSE2027' }),
    });
    expect(badPhone.status).toBe(400);

    // Valid call #1 and #2 -> 200 with TimeLimit=210
    for (let i = 0; i < 2; i += 1) {
      const ok = await fetch(`${baseUrl}/api/call-me`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: '+14155550199', pin: 'LIGHTHOUSE2027' }),
      });
      expect(ok.status).toBe(200);
      const data = (await ok.json()) as { ok: boolean; callSid: string; maxDurationSeconds: number };
      expect(data.ok).toBe(true);
      expect(data.callSid).toBe('CA_OUTBOUND_MOCK_99');
      expect(data.maxDurationSeconds).toBe(210);
    }
    expect(capturedBodies[0]).toContain('TimeLimit=210');

    // Call #3 within same hour -> 429 Too Many Requests
    const rateLimited = await fetch(`${baseUrl}/api/call-me`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+14155550199', pin: 'LIGHTHOUSE2027' }),
    });
    expect(rateLimited.status).toBe(429);
  });
});
