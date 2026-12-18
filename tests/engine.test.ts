import { describe, expect, it } from 'vitest';
import { ScriptedBrain } from '../src/brain/scriptedBrain.js';
import { CallbackStore } from '../src/engine/callbackStore.js';
import { ConversationEngine } from '../src/engine/conversationEngine.js';
import { sanitizeForSpeech } from '../src/engine/persona.js';
import type { BrainRequest, BrainResult, OutEvent, VoiceBrain } from '../src/types/events.js';

function collectTurnText(events: OutEvent[]): string {
  return events
    .filter((e): e is Extract<OutEvent, { type: 'npc.token' }> => e.type === 'npc.token')
    .map((e) => e.token)
    .join('')
    .trim();
}

describe('Persona speech sanitization', () => {
  it('strips asterisks, stage directions, brackets, markdown, and caps word count <= 45', () => {
    const dirty =
      '*sighs softly* **Welcome** to the lighthouse! (flips brass ledger) [bell chimes]\n- Here is `code` and ' +
      Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const clean = sanitizeForSpeech(dirty, 45);
    expect(clean).not.toContain('*');
    expect(clean).not.toContain('sighs');
    expect(clean).not.toContain('flips brass ledger');
    expect(clean).not.toContain('bell chimes');
    expect(clean).not.toContain('`');
    expect(clean.split(/\s+/).length).toBeLessThanOrEqual(45);
  });
});

describe('ConversationEngine five-act state machine & dynamic voice mechanics', () => {
  it('walks through all 5 acts via DTMF, persists HMAC callback memory, and greets returning caller with claimCode', async () => {
    const store = new CallbackStore({ hmacSecret: 'test-lighthouse-secret' });
    const engine = new ConversationEngine({
      brain: new ScriptedBrain(),
      callbackStore: store,
      enableSilenceTimers: false,
    });

    const callerPhone = '+14155550123';
    const events1: OutEvent[] = [];
    const emit1 = (e: OutEvent) => events1.push(e);

    // Act 1: OPENING
    await engine.handleEvent(
      'sess-1',
      { type: 'call.start', sessionId: 'sess-1', callSid: 'CA001', callerPhone },
      emit1,
    );
    expect(events1[0]).toMatchObject({ type: 'relay.hints' });
    expect(collectTurnText(events1)).toContain('Last Lighthouse');
    expect(engine.getSnapshot('sess-1')?.beat).toBe('OPENING');

    // Act 2: INTAKE
    events1.length = 0;
    await engine.handleEvent(
      'sess-1',
      { type: 'caller.speech', text: "Hi, I'm Maya and I lost my sleep this week." },
      emit1,
    );
    const snapIntake = engine.getSnapshot('sess-1');
    expect(snapIntake?.beat).toBe('INTAKE');
    expect(snapIntake?.ledgerEntry.callerAlias).toBe('Maya');
    expect(snapIntake?.ledgerEntry.lostSummary.toLowerCase()).toContain('sleep');

    // Act 3: SHELF_RITUAL
    events1.length = 0;
    await engine.handleEvent(
      'sess-1',
      { type: 'caller.speech', text: 'About three nights ago near the pier.' },
      emit1,
    );
    expect(engine.getSnapshot('sess-1')?.beat).toBe('SHELF_RITUAL');
    const shelfText = collectTurnText(events1).toLowerCase();
    expect(shelfText).toContain('1');
    expect(shelfText).toContain('2');
    expect(shelfText).toContain('3');

    // Act 4: CLAIM_CODE via DTMF "2"
    events1.length = 0;
    await engine.handleEvent('sess-1', { type: 'caller.dtmf', digit: '2' }, emit1);
    const snapClaim = engine.getSnapshot('sess-1');
    expect(snapClaim?.beat).toBe('CLAIM_CODE');
    expect(snapClaim?.ledgerEntry.selectedShelfItem?.digit).toBe('2');
    const claimCode = snapClaim?.ledgerEntry.claimCode;
    expect(claimCode).toMatch(/^[A-Z]+-[A-Z]+-\d{2}$/);
    expect(collectTurnText(events1)).toContain(claimCode!);

    // Act 5: FAREWELL + hangup
    events1.length = 0;
    await engine.handleEvent(
      'sess-1',
      { type: 'caller.speech', text: 'Sounds right, ink it shut. Goodnight!' },
      emit1,
    );
    expect(engine.getSnapshot('sess-1')?.beat).toBe('FAREWELL');
    expect(engine.getSnapshot('sess-1')?.ended).toBe(true);
    const hangup = events1.find((e) => e.type === 'call.hangup');
    expect(hangup).toBeDefined();
    if (hangup && hangup.type === 'call.hangup') {
      expect(hangup.handoffData?.claimCode).toBe(claimCode);
    }

    // Privacy check: raw phone number is NEVER stored anywhere in CallbackStore
    const serializedRecords = JSON.stringify(store.listAllHashed());
    expect(serializedRecords).not.toContain('4155550123');
    expect(serializedRecords).not.toContain(callerPhone);

    // Second call from same number: Moss recognizes claimCode on the very first turn!
    const events2: OutEvent[] = [];
    await engine.handleEvent(
      'sess-2',
      { type: 'call.start', sessionId: 'sess-2', callSid: 'CA002', callerPhone },
      (e) => events2.push(e),
    );
    const secondGreeting = collectTurnText(events2);
    expect(secondGreeting).toContain(claimCode!);
    expect(secondGreeting).toContain('Maya');
    expect(engine.getSnapshot('sess-2')?.isReturningCaller).toBe(true);
  });

  it('supports voice selection (dual channel with DTMF) in SHELF_RITUAL', async () => {
    const engine = new ConversationEngine({
      brain: new ScriptedBrain(),
      callbackStore: new CallbackStore({ hmacSecret: 'voice-choice-secret' }),
      enableSilenceTimers: false,
    });
    const sink: OutEvent[] = [];
    const emit = (e: OutEvent) => sink.push(e);

    await engine.handleEvent(
      'sess-voice',
      { type: 'call.start', sessionId: 'sess-voice', callSid: 'CA003', callerPhone: '+14155550999' },
      emit,
    );
    await engine.handleEvent(
      'sess-voice',
      { type: 'caller.speech', text: 'I misplaced my apartment keys.' },
      emit,
    );
    await engine.handleEvent(
      'sess-voice',
      { type: 'caller.speech', text: 'Yesterday evening in the rain.' },
      emit,
    );
    expect(engine.getSnapshot('sess-voice')?.beat).toBe('SHELF_RITUAL');

    await engine.handleEvent(
      'sess-voice',
      { type: 'caller.speech', text: 'I will take the sea-glass key please.' },
      emit,
    );
    const snap = engine.getSnapshot('sess-voice');
    expect(snap?.beat).toBe('CLAIM_CODE');
    expect(snap?.ledgerEntry.selectedShelfItem?.digit).toBe('3');
    expect(snap?.ledgerEntry.claimCode).toMatch(/^BRASS-/);
  });

  it('aborts an in-flight streaming brain on caller.interrupt and speaks a barge-in reaction next turn', async () => {
    let observedAbort = false;
    let releaseSlowBrain: (() => void) | undefined;

    const slowInterruptibleBrain: VoiceBrain = {
      name: 'slow-mock',
      async generate(
        req: BrainRequest,
        onToken: (chunk: string) => void,
        signal: AbortSignal,
      ): Promise<BrainResult> {
        if (req.beat === 'INTAKE') {
          onToken('First chunk before interrupt ');
          await new Promise<void>((resolve) => {
            releaseSlowBrain = resolve;
            signal.addEventListener(
              'abort',
              () => {
                observedAbort = true;
                resolve();
              },
              { once: true },
            );
          });
          if (!signal.aborted) {
            onToken('STALE TOKEN SHOULD NEVER APPEAR');
          }
          return {
            fullText: 'First chunk before interrupt',
            brainUsed: 'llm',
            firstTokenMs: 1,
            totalMs: 10,
            fellBack: false,
          };
        }
        return new ScriptedBrain().generate(req, onToken, signal);
      },
    };

    const engine = new ConversationEngine({
      brain: slowInterruptibleBrain,
      callbackStore: new CallbackStore({ hmacSecret: 'barge-secret' }),
      enableSilenceTimers: false,
    });
    const events: OutEvent[] = [];
    const emit = (e: OutEvent) => events.push(e);

    await engine.handleEvent(
      'sess-int',
      { type: 'call.start', sessionId: 'sess-int', callSid: 'CA004' },
      emit,
    );

    // Start slow INTAKE turn without awaiting immediately
    events.length = 0;
    const intakePromise = engine.handleEvent(
      'sess-int',
      { type: 'caller.speech', text: 'I lost my nerve before a big talk.' },
      emit,
    );
    await new Promise((r) => setTimeout(r, 10));

    // Fire barge-in interrupt mid-stream
    await engine.handleEvent(
      'sess-int',
      { type: 'caller.interrupt', utteranceUntilInterrupt: 'First chunk' },
      emit,
    );
    await intakePromise;
    releaseSlowBrain?.();

    expect(observedAbort).toBe(true);
    expect(collectTurnText(events)).not.toContain('STALE TOKEN');
    expect(engine.getSnapshot('sess-int')?.wasInterrupted).toBe(true);

    // Next turn carries barge-in reaction prefix and clears wasInterrupted
    events.length = 0;
    await engine.handleEvent(
      'sess-int',
      { type: 'caller.speech', text: 'Actually it happened this morning.' },
      emit,
    );
    const nextReply = collectTurnText(events);
    expect(nextReply).toMatch(/fair enough|sorry, you were saying|talk too much|Cut me off|Good catch/i);
    expect(engine.getSnapshot('sess-int')?.wasInterrupted).toBe(false);
  });

  it('executes three-stage silence watchdog and hangs up gracefully on silence #3', async () => {
    const engine = new ConversationEngine({
      brain: new ScriptedBrain(),
      callbackStore: new CallbackStore({ hmacSecret: 'silence-secret' }),
      enableSilenceTimers: false,
    });
    const events: OutEvent[] = [];
    const emit = (e: OutEvent) => events.push(e);

    await engine.handleEvent(
      'sess-sil',
      { type: 'call.start', sessionId: 'sess-sil', callSid: 'CA005' },
      emit,
    );

    // Silence 1: gentle fog check-in
    events.length = 0;
    await engine.handleEvent('sess-sil', { type: 'caller.silence' }, emit);
    expect(collectTurnText(events).toLowerCase()).toContain('sea fog');
    expect(engine.getSnapshot('sess-sil')?.ended).toBe(false);

    // Silence 2: keypad 1 prompt
    events.length = 0;
    await engine.handleEvent('sess-sil', { type: 'caller.silence' }, emit);
    expect(collectTurnText(events)).toContain('Press 1');
    expect(engine.getSnapshot('sess-sil')?.ended).toBe(false);

    // Silence 3: warm goodnight + hangup
    events.length = 0;
    await engine.handleEvent('sess-sil', { type: 'caller.silence' }, emit);
    expect(collectTurnText(events).toLowerCase()).toContain('goodnight');
    expect(engine.getSnapshot('sess-sil')?.ended).toBe(true);
    const hangup = events.find((e) => e.type === 'call.hangup');
    expect(hangup).toBeDefined();
    if (hangup && hangup.type === 'call.hangup') {
      expect(hangup.handoffData?.reason).toBe('silence_timeout');
    }
  });

  it('handles AI meta-question in character and de-escalates repeated abuse cleanly', async () => {
    const engine = new ConversationEngine({
      brain: new ScriptedBrain(),
      callbackStore: new CallbackStore({ hmacSecret: 'guard-secret' }),
      enableSilenceTimers: false,
    });
    const events: OutEvent[] = [];
    const emit = (e: OutEvent) => events.push(e);

    await engine.handleEvent(
      'sess-guard',
      { type: 'call.start', sessionId: 'sess-guard', callSid: 'CA006' },
      emit,
    );

    // Ask "Are you an AI?" -> in-character honest answer, beat stays intact
    events.length = 0;
    await engine.handleEvent(
      'sess-guard',
      { type: 'caller.speech', text: 'Wait, are you an AI?' },
      emit,
    );
    const aiReply = collectTurnText(events).toLowerCase();
    expect(aiReply).toMatch(/switchboard|ai|circuit|copper/);
    expect(engine.getSnapshot('sess-guard')?.beat).toBe('OPENING');
    expect(engine.getSnapshot('sess-guard')?.ended).toBe(false);

    // Abuse strike 1 -> calm warning, line remains open
    events.length = 0;
    await engine.handleEvent(
      'sess-guard',
      { type: 'caller.speech', text: 'Shut the fuck up idiot bot' },
      emit,
    );
    expect(collectTurnText(events).toLowerCase()).toContain('take a breath');
    expect(engine.getSnapshot('sess-guard')?.ended).toBe(false);

    // Abuse strike 2 -> dignified farewell and hangup
    events.length = 0;
    await engine.handleEvent(
      'sess-guard',
      { type: 'caller.speech', text: 'Fuck you go to hell' },
      emit,
    );
    expect(engine.getSnapshot('sess-guard')?.ended).toBe(true);
    expect(events.some((e) => e.type === 'call.hangup')).toBe(true);
  });
});
