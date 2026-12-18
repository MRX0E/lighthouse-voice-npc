import { SHELF_ITEMS, sanitizeForSpeech } from '../engine/persona.js';
import type { BrainRequest, BrainResult, VoiceBrain } from '../types/events.js';

function pickVariant<T>(variants: readonly T[], index: number): T {
  const safeIndex = Math.abs(index) % variants.length;
  return variants[safeIndex];
}

function splitIntoVoiceChunks(text: string): string[] {
  // Split into crisp clause-sized chunks to mirror streaming TTS cadence
  const parts = text.match(/[^,.;!?—]+[,.;!?—]?\s*/g);
  if (!parts || parts.length === 0) return [text];
  return parts.map((p) => p).filter((p) => p.length > 0);
}

/**
 * Deterministic, zero-latency voice brain with >= 3 distinct handcrafted
 * variants per beat. Used both when BRAIN=scripted and as the seamless
 * 3.5s TTFT / error fallback for AutoBrain.
 */
export class ScriptedBrain implements VoiceBrain {
  public readonly name = 'scripted';

  public async generate(
    request: BrainRequest,
    onToken: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<BrainResult> {
    const startMs = Date.now();
    if (signal.aborted) {
      return {
        fullText: '',
        brainUsed: 'scripted',
        firstTokenMs: 0,
        totalMs: 0,
        fellBack: false,
      };
    }

    const coreText = this.composeLine(request);
    const withInterrupt =
      request.wasInterrupted && request.interruptPrefix
        ? `${request.interruptPrefix} ${coreText}`
        : coreText;

    const finalText = sanitizeForSpeech(withInterrupt, 45);
    const chunks = splitIntoVoiceChunks(finalText);
    let firstTokenMs = 0;

    for (let i = 0; i < chunks.length; i += 1) {
      if (signal.aborted) {
        return {
          fullText: chunks.slice(0, i).join('').trim(),
          brainUsed: 'scripted',
          firstTokenMs,
          totalMs: Date.now() - startMs,
          fellBack: false,
        };
      }
      if (i === 0) {
        firstTokenMs = Date.now() - startMs;
      }
      onToken(chunks[i]);
    }

    return {
      fullText: finalText,
      brainUsed: 'scripted',
      firstTokenMs,
      totalMs: Date.now() - startMs,
      fellBack: false,
    };
  }

  private composeLine(req: BrainRequest): string {
    const name = req.ledgerEntry.hasExplicitName
      ? req.ledgerEntry.callerAlias
      : '';
    const namePrefix = name ? `${name}, ` : '';
    const nameCallout = name ? `, ${name}` : '';
    const lost = req.ledgerEntry.lostSummary || 'that missing piece';

    // Handle "Are you an AI?" in-character with dry wit and honest copper-wire charm
    if (req.guardrail === 'ai_meta') {
      const followUp = this.getBeatReminder(req);
      const variants = [
        `Voice wired into a brass switchboard—more ghost in the copper than flesh and bone. ${followUp}`,
        `Strictly speaking, I'm an AI keeping the lantern lit on night shift. Still good with lost things, though. ${followUp}`,
        `Half lighthouse keeper, half circuit hum—no pulse, decent memory. ${followUp}`,
      ] as const;
      return pickVariant(variants, req.variantIndex);
    }

    // Keypad recovery after silence prompt ("Press 1 if your mic's acting up")
    if (req.keypadRecovery && req.beat === 'SHELF_RITUAL') {
      return "Loud and clear on the keypad. Let's check tonight's shelf: press 1 for the brass compass, 2 for the pocket watch, or 3 for the sea-glass key.";
    }

    switch (req.beat) {
      case 'OPENING': {
        return "Last Lighthouse, night desk. Tell me your name or what slipped away tonight.";
      }

      case 'INTAKE': {
        if (req.isReturningCaller && req.returningRecord) {
          const variants = [
            `Good to hear your voice again${nameCallout}. Logged ${lost} beside your old entry. When did you first notice it gone?`,
            `Noted in the margin${nameCallout}—${lost}. Fog's thick tonight. Where do you think it slipped away?`,
            `Brass ledger took it down: ${lost}. Funny how the tide keeps returning things here. When did it go missing?`,
          ] as const;
          return pickVariant(variants, req.variantIndex);
        }

        const variants = [
          `Got it${nameCallout}—inked ${lost} into the brass ledger. Happens more than folks admit. When did you last feel sure you had it?`,
          `${namePrefix}logged ${lost} under tonight's tide. Strange things wash up past midnight. Where were you when it slipped away?`,
          `Alright${nameCallout}, ${lost} is on page nine. My desk keeps odder relics than that. Roughly when did it go missing?`,
        ] as const;
        return pickVariant(variants, req.variantIndex);
      }

      case 'SHELF_RITUAL': {
        if (req.inputKind === 'dtmf' && !req.selectedShelfItem && req.dtmfDigit) {
          const invalidDigitVariants = [
            `Heard key ${req.dtmfDigit} rattle the copper wire. Tonight's shelf only takes 1 for the compass, 2 for the pocket watch, or 3 for the sea-glass key.`,
            `Switchboard blinked on ${req.dtmfDigit}. Try 1 for the brass compass, 2 for the pocket watch, or 3 for the sea-glass key.`,
            `Nothing in slot ${req.dtmfDigit} tonight. Press 1, 2, or 3—or just say compass, watch, or key.`,
          ] as const;
          return pickVariant(invalidDigitVariants, req.variantIndex);
        }

        const variants = [
          `Three things washed onto the shelf tonight: press 1 for ${SHELF_ITEMS[0].name}, 2 for ${SHELF_ITEMS[1].name}, or 3 for ${SHELF_ITEMS[2].name}. Or just say your pick.`,
          `Checking tonight's driftwood rack for ${lost}. Press 1 for the brass compass, 2 for the pocket watch, or 3 for the sea-glass key—speech works too.`,
          `Pick a keepsake to hold your place${nameCallout}: 1 is a brass compass, 2 is a stopped pocket watch, 3 is a sea-glass key. Tap a key or tell me.`,
        ] as const;
        return pickVariant(variants, req.variantIndex);
      }

      case 'CLAIM_CODE': {
        const item = req.selectedShelfItem ?? SHELF_ITEMS[0];
        const code = req.claimCode ?? 'EMBER-HARBOR-42';
        const variants = [
          `${item.shortLabel}, solid pick. ${item.resonance} Your lighthouse claim code is ${code}. Want me to ink that shut for tonight?`,
          `Set ${item.name} beside your entry for ${lost}. Your claim code is ${code}—keep it dry until you call back. Sound right?`,
          `Logged ${item.name} for you${nameCallout}. Remember your claim code: ${code}. Say the word and I'll stamp the ledger closed.`,
        ] as const;
        return pickVariant(variants, req.variantIndex);
      }

      case 'FAREWELL': {
        const code = req.claimCode;
        const codeMention = code ? ` with ${code}` : ' with that claim code';
        const variants = [
          `Ledger's inked${nameCallout}. Next time the fog rolls in, call back${codeMention}. Take care of what you still have. Goodnight.`,
          `Stamped and shelved${nameCallout}. Call the lighthouse back${codeMention} whenever the tide turns. Sleep easy tonight. Goodnight.`,
          `All sealed in brass ink. Keep ${code || 'your claim code'} handy for the next foggy night. Mind the shoreline. Goodnight.`,
        ] as const;
        return pickVariant(variants, req.variantIndex);
      }
    }
  }

  private getBeatReminder(req: BrainRequest): string {
    switch (req.beat) {
      case 'OPENING':
        return 'Now, what did you misplace?';
      case 'INTAKE':
        return 'Tell me when it slipped away.';
      case 'SHELF_RITUAL':
        return 'Press 1 for compass, 2 for watch, or 3 for key.';
      case 'CLAIM_CODE':
        return req.claimCode
          ? `Your claim code is ${req.claimCode}—ready to wrap up?`
          : 'Ready for me to stamp the ledger?';
      case 'FAREWELL':
        return 'Goodnight out there.';
    }
  }
}
