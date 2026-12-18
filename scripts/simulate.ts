import assert from 'node:assert/strict';
import { AutoBrain } from '../src/brain/autoBrain.js';
import { ScriptedBrain } from '../src/brain/scriptedBrain.js';
import { CallbackStore } from '../src/engine/callbackStore.js';
import { ConversationEngine } from '../src/engine/conversationEngine.js';
import {
  assertValidTwilioOutboundFrame,
  type OutEvent,
  type TwilioOutboundFrame,
} from '../src/types/events.js';

interface TurnLog {
  actor: string;
  text: string;
  latencyMs?: number;
  framesCount?: number;
}

/**
 * Translates Engine OutEvents into strict Twilio ConversationRelay JSON frames
 * and validates every single frame against protocol lifelines (boolean interruptible,
 * last:true flush, hints frame).
 */
function outEventsToValidatedTwilioFrames(events: OutEvent[]): TwilioOutboundFrame[] {
  const frames: TwilioOutboundFrame[] = [];
  for (const ev of events) {
    if (ev.type === 'relay.hints') {
      const f: TwilioOutboundFrame = { type: 'hints', hints: ev.hints };
      assertValidTwilioOutboundFrame(f);
      frames.push(f);
    } else if (ev.type === 'npc.token') {
      const f: TwilioOutboundFrame = {
        type: 'text',
        token: ev.token,
        last: Boolean(ev.last),
        interruptible: Boolean(ev.interruptible),
      };
      assertValidTwilioOutboundFrame(f);
      frames.push(f);
    } else if (ev.type === 'npc.play') {
      const f: TwilioOutboundFrame = {
        type: 'play',
        source: ev.source,
        ...(ev.loop !== undefined ? { loop: ev.loop } : {}),
        interruptible: Boolean(ev.interruptible),
      };
      assertValidTwilioOutboundFrame(f);
      frames.push(f);
    } else if (ev.type === 'call.hangup') {
      const f: TwilioOutboundFrame = {
        type: 'end',
        ...(ev.handoffData ? { handoffData: JSON.stringify(ev.handoffData) } : {}),
      };
      assertValidTwilioOutboundFrame(f);
      frames.push(f);
    }
  }
  return frames;
}

function extractSpoken(frames: TwilioOutboundFrame[]): string {
  return frames
    .filter((f): f is Extract<TwilioOutboundFrame, { type: 'text' }> => f.type === 'text')
    .map((f) => f.token)
    .join('')
    .trim();
}

function assertTurnHasLastTrue(frames: TwilioOutboundFrame[], label: string): void {
  const textFrames = frames.filter((f) => f.type === 'text');
  assert.ok(textFrames.length > 0, `${label}: expected at least one text frame`);
  const lastFrame = textFrames[textFrames.length - 1];
  assert.equal(lastFrame.last, true, `${label}: final text frame must have last: true`);
  for (const tf of textFrames) {
    assert.equal(
      typeof tf.interruptible,
      'boolean',
      `${label}: interruptible must be boolean`,
    );
  }
}

async function runScenario1(callbackStore: CallbackStore): Promise<void> {
  console.log('\n======================================================================');
  console.log('SCENARIO 1: Full 5-Act Arc -> Claim Code -> Immediate Redial Callback');
  console.log('======================================================================');

  const engine = new ConversationEngine({
    brain: new AutoBrain({ mode: 'scripted', scriptedBrain: new ScriptedBrain() }),
    callbackStore,
    enableSilenceTimers: false,
  });

  const phone = '+14155550199';
  const turns: TurnLog[] = [];
  let totalFrames = 0;

  const dispatch = async (
    sessionId: string,
    label: string,
    callerDisplay: string | null,
    event: Parameters<ConversationEngine['handleEvent']>[1],
  ) => {
    const out: OutEvent[] = [];
    const t0 = performance.now();
    await engine.handleEvent(sessionId, event, (e) => out.push(e));
    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    const frames = outEventsToValidatedTwilioFrames(out);
    totalFrames += frames.length;
    if (callerDisplay) {
      turns.push({ actor: 'CALLER', text: callerDisplay });
    }
    const spoken = extractSpoken(frames);
    if (spoken) {
      assertTurnHasLastTrue(frames, label);
      turns.push({
        actor: `MOSS [${engine.getSnapshot(sessionId)?.beat}]`,
        text: spoken,
        latencyMs: elapsed,
        framesCount: frames.length,
      });
    }
    return frames;
  };

  // Call #1
  const openFrames = await dispatch('SIM1-A', 'S1-Open', null, {
    type: 'call.start',
    sessionId: 'SIM1-A',
    callSid: 'CA_SIM1_A',
    callerPhone: phone,
  });
  assert.equal(openFrames[0]?.type, 'hints', 'First frame after setup must be hints');

  await dispatch('SIM1-A', 'S1-Intake', "Hi, I'm Maya and I lost my sleep this week.", {
    type: 'caller.speech',
    text: "Hi, I'm Maya and I lost my sleep this week.",
  });

  await dispatch('SIM1-A', 'S1-Shelf', 'Probably three nights ago staring at the harbor.', {
    type: 'caller.speech',
    text: 'Probably three nights ago staring at the harbor.',
  });

  await dispatch('SIM1-A', 'S1-Pick', 'I will take the brass compass.', {
    type: 'caller.speech',
    text: 'I will take the brass compass.',
  });

  const claimCode = engine.getSnapshot('SIM1-A')?.ledgerEntry.claimCode;
  assert.ok(claimCode && /^[A-Z]+-[A-Z]+-\d{2}$/.test(claimCode), 'Expected valid claimCode');

  const farewellFrames = await dispatch(
    'SIM1-A',
    'S1-Farewell',
    'Thanks Moss, ink it shut. Goodnight.',
    {
      type: 'caller.speech',
      text: 'Thanks Moss, ink it shut. Goodnight.',
    },
  );
  assert.ok(
    farewellFrames.some((f) => f.type === 'end'),
    'Farewell must emit Twilio end frame',
  );

  // Verify privacy: no raw phone in CallbackStore
  const rawDump = JSON.stringify(callbackStore.listAllHashed());
  assert.ok(!rawDump.includes('4155550199'), 'Raw phone number must never be stored');

  // Call #2 immediately from the SAME number
  turns.push({ actor: 'SYSTEM', text: `--- Caller hangs up & redials from same number (HMAC matched) ---` });
  const redialFrames = await dispatch('SIM1-B', 'S1-Redial', null, {
    type: 'call.start',
    sessionId: 'SIM1-B',
    callSid: 'CA_SIM1_B',
    callerPhone: phone,
  });
  const redialGreeting = extractSpoken(redialFrames);
  assert.ok(
    redialGreeting.includes(claimCode),
    `Redial greeting must cite ${claimCode}, got: ${redialGreeting}`,
  );

  printTranscript(turns, totalFrames);
  console.log(`PASS [Scenario 1]: Issued ${claimCode}, recognized on Call #2 Turn 1, zero raw phone stored.`);
}

async function runScenario2(callbackStore: CallbackStore): Promise<void> {
  console.log('\n======================================================================');
  console.log('SCENARIO 2: Barge-In Interrupt + "Are you an AI?" + DTMF "2" Selection');
  console.log('======================================================================');

  const engine = new ConversationEngine({
    brain: new AutoBrain({ mode: 'scripted', scriptedBrain: new ScriptedBrain() }),
    callbackStore,
    enableSilenceTimers: false,
  });

  const turns: TurnLog[] = [];
  let totalFrames = 0;

  const dispatch = async (
    label: string,
    callerDisplay: string | null,
    event: Parameters<ConversationEngine['handleEvent']>[1],
  ) => {
    const out: OutEvent[] = [];
    const t0 = performance.now();
    await engine.handleEvent('SIM2', event, (e) => out.push(e));
    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    const frames = outEventsToValidatedTwilioFrames(out);
    totalFrames += frames.length;
    if (callerDisplay) turns.push({ actor: 'CALLER', text: callerDisplay });
    const spoken = extractSpoken(frames);
    if (spoken) {
      assertTurnHasLastTrue(frames, label);
      turns.push({
        actor: `MOSS [${engine.getSnapshot('SIM2')?.beat}]`,
        text: spoken,
        latencyMs: elapsed,
        framesCount: frames.length,
      });
    }
    return frames;
  };

  await dispatch('S2-Open', null, {
    type: 'call.start',
    sessionId: 'SIM2',
    callSid: 'CA_SIM2',
    callerPhone: '+14155550222',
  });

  await dispatch('S2-Intake', "This is Alex. I misplaced an apology I owed my brother.", {
    type: 'caller.speech',
    text: "This is Alex. I misplaced an apology I owed my brother.",
  });

  // Trigger barge-in interrupt
  turns.push({ actor: 'SYSTEM', text: '[Caller interrupts Moss mid-sentence -> interrupt frame]' });
  await dispatch('S2-Interrupt', null, {
    type: 'caller.interrupt',
    utteranceUntilInterrupt: 'Got it, Alex—inked',
    durationUntilInterruptMs: 650,
  });

  const postInterruptFrames = await dispatch(
    'S2-PostInt',
    'Sorry to cut in—it happened last Thanksgiving.',
    {
      type: 'caller.speech',
      text: 'Sorry to cut in—it happened last Thanksgiving.',
    },
  );
  const postInterruptText = extractSpoken(postInterruptFrames);
  assert.match(
    postInterruptText,
    /fair enough|sorry, you were saying|talk too much|Cut me off|Good catch/i,
    'Expected natural barge-in acknowledgement',
  );

  // Ask "Are you an AI?" during SHELF_RITUAL
  const aiMetaFrames = await dispatch('S2-AiMeta', 'Hold on—are you an AI?', {
    type: 'caller.speech',
    text: 'Hold on—are you an AI?',
  });
  const aiMetaText = extractSpoken(aiMetaFrames);
  assert.match(aiMetaText, /switchboard|ai|circuit|copper/i, 'Expected in-character AI response');
  assert.equal(engine.getSnapshot('SIM2')?.beat, 'SHELF_RITUAL');

  // Press DTMF "2" for Pocket Watch
  const dtmfFrames = await dispatch('S2-DTMF2', '[Pressed Keypad DTMF: 2]', {
    type: 'caller.dtmf',
    digit: '2',
  });
  const snap = engine.getSnapshot('SIM2');
  assert.equal(snap?.beat, 'CLAIM_CODE');
  assert.equal(snap?.ledgerEntry.selectedShelfItem?.digit, '2');
  assert.ok(extractSpoken(dtmfFrames).toLowerCase().includes('watch'));

  const endFrames = await dispatch('S2-End', 'Appreciate it Moss, goodnight.', {
    type: 'caller.speech',
    text: 'Appreciate it Moss, goodnight.',
  });
  assert.ok(endFrames.some((f) => f.type === 'end'));

  printTranscript(turns, totalFrames);
  console.log(
    `PASS [Scenario 2]: Barge-in reaction verified, AI meta answered in character, DTMF "2" -> ${snap?.ledgerEntry.claimCode}.`,
  );
}

async function runScenario3(callbackStore: CallbackStore): Promise<void> {
  console.log('\n======================================================================');
  console.log('SCENARIO 3: 3-Stage Silence Watchdog -> Gentle Goodnight + End Frame');
  console.log('======================================================================');

  const engine = new ConversationEngine({
    brain: new AutoBrain({ mode: 'scripted', scriptedBrain: new ScriptedBrain() }),
    callbackStore,
    enableSilenceTimers: false,
  });

  const turns: TurnLog[] = [];
  let totalFrames = 0;

  const dispatch = async (
    label: string,
    sysNote: string | null,
    event: Parameters<ConversationEngine['handleEvent']>[1],
  ) => {
    const out: OutEvent[] = [];
    const t0 = performance.now();
    await engine.handleEvent('SIM3', event, (e) => out.push(e));
    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    const frames = outEventsToValidatedTwilioFrames(out);
    totalFrames += frames.length;
    if (sysNote) turns.push({ actor: 'SYSTEM', text: sysNote });
    const spoken = extractSpoken(frames);
    if (spoken) {
      assertTurnHasLastTrue(frames, label);
      turns.push({
        actor: `MOSS [${engine.getSnapshot('SIM3')?.beat}]`,
        text: spoken,
        latencyMs: elapsed,
        framesCount: frames.length,
      });
    }
    return frames;
  };

  await dispatch('S3-Open', null, {
    type: 'call.start',
    sessionId: 'SIM3',
    callSid: 'CA_SIM3',
    callerPhone: '+14155550333',
  });

  const sil1 = await dispatch('S3-Sil1', '[7s silence elapsed — stage 1]', {
    type: 'caller.silence',
  });
  assert.ok(extractSpoken(sil1).toLowerCase().includes('fog'));

  const sil2 = await dispatch('S3-Sil2', '[14s silence elapsed — stage 2]', {
    type: 'caller.silence',
  });
  assert.ok(extractSpoken(sil2).includes('Press 1'));

  const sil3 = await dispatch('S3-Sil3', '[21s silence elapsed — stage 3]', {
    type: 'caller.silence',
  });
  assert.ok(extractSpoken(sil3).toLowerCase().includes('goodnight'));
  assert.ok(
    sil3.some((f) => f.type === 'end'),
    'Stage 3 silence must emit Twilio end frame',
  );
  assert.equal(engine.getSnapshot('SIM3')?.ended, true);

  printTranscript(turns, totalFrames);
  console.log('PASS [Scenario 3]: All 3 silence stages fired and closed gracefully with end frame.');
}

function printTranscript(turns: TurnLog[], totalFrames: number): void {
  let latencySum = 0;
  let latencyCount = 0;
  for (const t of turns) {
    if (t.latencyMs !== undefined) {
      latencySum += t.latencyMs;
      latencyCount += 1;
      console.log(`  ${t.actor} (${t.latencyMs}ms, ${t.framesCount} frames): ${t.text}`);
    } else {
      console.log(`  ${t.actor}: ${t.text}`);
    }
  }
  const avg = latencyCount > 0 ? (latencySum / latencyCount).toFixed(2) : '0.00';
  console.log(`  [Stats] Validated Twilio WS Frames=${totalFrames} | Avg Turn Compute=${avg}ms`);
}

async function main(): Promise<void> {
  const store = new CallbackStore({ hmacSecret: 'simulate-cli-secret' });
  await runScenario1(store);
  await runScenario2(store);
  await runScenario3(store);
  console.log('\nALL 3 CALL SIMULATIONS PASSED WITH 100% TWILIO PROTOCOL COMPLIANCE.');
}

main().catch((err) => {
  console.error('SIMULATION FAILED:', err);
  process.exit(1);
});
