import crypto from 'node:crypto';
import type { CallbackRecord, ConversationBeat, ShelfItem } from '../types/events.js';

export const MOSS_NAME = 'Moss';
export const LIGHTHOUSE_TITLE = 'The Last Lighthouse Lost & Found';

/**
 * Sent immediately after Twilio ConversationRelay `setup` to boost STT accuracy
 * for lighthouse domain vocabulary.
 */
export const MOSS_STT_HINTS =
  'Moss, lighthouse, ledger, claim code, ember, harbor, brass, memory';

export const OPENING_GREETING_NEW =
  "Last Lighthouse, night desk. Hold on, my brass ledger just chimed. Says you misplaced something recently. Who's calling, or what did you lose?";

export const SHELF_ITEMS: readonly ShelfItem[] = [
  {
    digit: '1',
    id: 'brass-compass',
    name: 'a brass compass',
    shortLabel: 'Brass Compass',
    detail: 'a brass compass whose needle points to unfinished conversations',
    resonance: 'Still pulls slightly left whenever someone holds back a truth.',
  },
  {
    digit: '2',
    id: 'pocket-watch',
    name: 'a salt-frosted pocket watch',
    shortLabel: 'Pocket Watch',
    detail: 'a salt-frosted pocket watch stopped at the minute someone almost stayed',
    resonance: 'Ticked once when you pressed two, like it recognized the hour.',
  },
  {
    digit: '3',
    id: 'seaglass-key',
    name: 'a sea-glass key',
    shortLabel: 'Sea-Glass Key',
    detail: 'a sea-glass key that only fits doors you forgot you locked',
    resonance: 'Cold as low tide, yet it warms right up in the right pocket.',
  },
] as const;

export const INTERRUPT_REACTIONS: readonly string[] = [
  'Fair enough, go ahead.',
  'Sorry, you were saying?',
  'Fair, I talk too much on night shift.',
  'Cut me off anytime.',
  'Good catch, my turn to listen.',
] as const;

export function getOpeningGreeting(returningRecord?: CallbackRecord): string {
  if (!returningRecord) {
    return OPENING_GREETING_NEW;
  }
  const hasPersonalAlias =
    returningRecord.callerAlias &&
    !GENERIC_ALIASES.has(returningRecord.callerAlias.toLowerCase());
  if (hasPersonalAlias) {
    return sanitizeForSpeech(
      `Wait—ledger tag ${returningRecord.claimCode}. ${returningRecord.callerAlias}, you called back. Did it stay found this time?`,
    );
  }
  return sanitizeForSpeech(
    `Wait—ledger tag ${returningRecord.claimCode}. You called back. Did it stay found this time?`,
  );
}

/**
 * Strips stage directions, Markdown punctuation, asterisks, brackets, and
 * list markers so TTS never reads "*sighs*" or "**bold**" aloud, and caps
 * responses to <= maxWords (default 45) for crisp telephone pacing.
 */
export function sanitizeForSpeech(raw: string, maxWords = 45): string {
  if (!raw) return '';

  let text = raw
    // Remove fenced code blocks or inline code ticks
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    // Remove asterisk-wrapped stage actions like *sighs*, *chuckles softly*, *flips ledger*
    .replace(/\*[^*\n]{1,60}\*/g, ' ')
    // Remove bracketed / parenthetical stage cues like [bell chimes], (pauses)
    .replace(/\[[^\]\n]{1,60}\]/g, ' ')
    .replace(/\([^)\n]{1,60}\)/g, ' ')
    // Remove remaining markdown bold/italic/heading/quote/bullet symbols
    .replace(/^[\s]*#{1,6}\s+/gm, '')
    .replace(/^[\s]*[-*+•]\s+/gm, '')
    .replace(/^[\s]*\d+\.\s+/gm, '')
    .replace(/^[\s]*>\s?/gm, '')
    .replace(/[*_~`#<>]/g, '')
    // Normalize unicode quotes and whitespace
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Clean stray punctuation artifacts left after stripping stage cues
  text = text
    .replace(/^[,;:]+\s*/, '')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\.{4,}/g, '...')
    .trim();

  if (!text) return '';

  const words = text.split(/\s+/);
  if (words.length <= maxWords) {
    return text;
  }

  // Try to cut cleanly at the last complete sentence within maxWords
  const sliced = words.slice(0, maxWords).join(' ');
  const lastPunctuation = Math.max(
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('?'),
    sliced.lastIndexOf('!'),
  );
  if (lastPunctuation >= Math.floor(sliced.length * 0.45)) {
    return sliced.slice(0, lastPunctuation + 1).trim();
  }

  const trimmed = sliced.replace(/[,;:\-—]+$/, '').trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Strips non-spoken markdown/action characters from an individual streaming
 * chunk without breaking inter-word spacing.
 */
export function sanitizeStreamChunk(chunk: string): string {
  return chunk
    .replace(/\*[^*\n]{1,40}\*/g, '')
    .replace(/\[[^\]\n]{1,40}\]/g, '')
    .replace(/\([^)\n]{1,40}\)/g, '')
    .replace(/[*_~`#<>]/g, '')
    .replace(/\r?\n/g, ' ');
}

const CLAIM_PREFIX_KEYWORDS: Array<{ pattern: RegExp; word: string }> = [
  { pattern: /\b(sleep|dream|rest|tired|insomnia|night)\b/i, word: 'DRIFT' },
  { pattern: /\b(key|keys|door|lock|house|home|apartment)\b/i, word: 'BRASS' },
  { pattern: /\b(sorry|apology|forgive|friend|love|heart|mom|dad|her|him)\b/i, word: 'EMBER' },
  { pattern: /\b(courage|nerve|brave|hope|focus|drive|spark|motivation)\b/i, word: 'BEACON' },
  { pattern: /\b(watch|clock|time|summer|year|memory|youth|yesterday)\b/i, word: 'TIDE' },
  { pattern: /\b(umbrella|rain|coat|scarf|wallet|ring|phone|letter)\b/i, word: 'LANTERN' },
];

const CLAIM_FIRST_WORDS = [
  'EMBER',
  'LANTERN',
  'BRASS',
  'BEACON',
  'DRIFT',
  'COMPASS',
  'COPPER',
  'TIDE',
] as const;

const CLAIM_SECOND_WORDS = [
  'HARBOR',
  'COVE',
  'PIER',
  'WICK',
  'BELL',
  'SHOAL',
  'REEF',
  'MIST',
] as const;

export function generateClaimCode(seedText: string, sessionSalt = ''): string {
  const normalized = (seedText || 'fog').trim();
  const hash = crypto
    .createHash('sha256')
    .update(`${normalized.toLowerCase()}|${sessionSalt}`)
    .digest();

  let firstWord: string | undefined;
  for (const entry of CLAIM_PREFIX_KEYWORDS) {
    if (entry.pattern.test(normalized)) {
      firstWord = entry.word;
      break;
    }
  }
  if (!firstWord) {
    firstWord = CLAIM_FIRST_WORDS[hash[0] % CLAIM_FIRST_WORDS.length];
  }

  const secondWord = CLAIM_SECOND_WORDS[hash[1] % CLAIM_SECOND_WORDS.length];
  const digits = 11 + (hash[2] % 88); // 11..98
  return `${firstWord}-${secondWord}-${digits}`;
}

const GENERIC_ALIASES = new Set([
  'night caller',
  'harbor guest',
  'fog visitor',
  'caller',
  'friend',
]);

const NON_NAME_WORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'your',
  'just',
  'really',
  'very',
  'so',
  'not',
  'calling',
  'looking',
  'trying',
  'lost',
  'losing',
  'tired',
  'exhausted',
  'sleepy',
  'fine',
  'good',
  'okay',
  'ok',
  'sorry',
  'here',
  'back',
  'sure',
  'afraid',
  'scared',
  'sad',
  'mad',
  'happy',
  'busy',
  'late',
  'alone',
  'stuck',
  'confused',
  'looking',
  'missing',
  'about',
  'from',
  'still',
  'already',
  'also',
  'only',
  'actually',
  'pretty',
  'kind',
  'sort',
  'feeling',
  'having',
  'doing',
  'going',
  'something',
  'nothing',
  'someone',
  'nobody',
]);

export function extractCallerAndLostItem(
  utterance: string,
  existingAlias?: string,
  existingHasName = false,
): { callerAlias: string; hasExplicitName: boolean; lostSummary: string } {
  const cleaned = utterance.trim();
  let callerAlias = existingAlias || 'Night Caller';
  let hasExplicitName = existingHasName;

  if (!hasExplicitName) {
    const namePatterns = [
      /\b(?:my name is|call me|this is|name's|names)\s+([A-Za-z][A-Za-z'-]{1,18})\b/i,
      /\b(?:i am|i'm|im)\s+([A-Za-z][A-Za-z'-]{1,18})\b/i,
    ];
    for (const pattern of namePatterns) {
      const m = cleaned.match(pattern);
      if (m && m[1]) {
        const candidate = m[1].trim();
        if (!NON_NAME_WORDS.has(candidate.toLowerCase())) {
          callerAlias =
            candidate.charAt(0).toUpperCase() + candidate.slice(1).toLowerCase();
          hasExplicitName = true;
          break;
        }
      }
    }
  }

  let lostSummary = '';
  const lostPatterns = [
    /\b(?:i\s+)?(?:lost|misplaced|dropped|forgot|left behind|can't find|cannot find|missing)\s+(?:my\s+|the\s+|a\s+|an\s+)?([^.!?;]{2,55})/i,
    /\blooking for\s+(?:my\s+|the\s+|a\s+|an\s+)?([^.!?;]{2,55})/i,
  ];
  for (const pattern of lostPatterns) {
    const m = cleaned.match(pattern);
    if (m && m[1]) {
      lostSummary = m[1].trim();
      break;
    }
  }

  if (!lostSummary) {
    // Strip leading greeting/name intro to keep the core phrase
    const stripped = cleaned
      .replace(
        /^(?:hi|hey|hello|uh|um|well|yeah|yes|no|moss)[,\s]*/i,
        '',
      )
      .replace(
        /\b(?:my name is|call me|this is|i am|i'm)\s+[A-Za-z][A-Za-z'-]{1,18}[,.\s]*/i,
        '',
      )
      .replace(/^(?:and\s+)?(?:i\s+)?(?:think\s+)?/i, '')
      .trim();
    lostSummary = stripped || cleaned;
  }

  // Condense to a natural 1..6 word phrase for ledger display & callbacks
  const summaryWords = lostSummary
    .replace(/[.!?,;]+$/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  const finalLost =
    summaryWords.length > 0 ? summaryWords.join(' ') : 'something unnamed';

  return {
    callerAlias,
    hasExplicitName,
    lostSummary: finalLost,
  };
}

export function matchShelfSelection(input: string): ShelfItem | undefined {
  const norm = input.trim().toLowerCase();
  if (!norm) return undefined;

  if (norm === '1' || /\b(one|first|1st|compass|brass|needle)\b/.test(norm)) {
    return SHELF_ITEMS[0];
  }
  if (
    norm === '2' ||
    /\b(two|second|2nd|watch|pocket|clock|time|salt)\b/.test(norm)
  ) {
    return SHELF_ITEMS[1];
  }
  if (
    norm === '3' ||
    /\b(three|third|3rd|key|glass|sea-glass|seaglass|lantern|door)\b/.test(norm)
  ) {
    return SHELF_ITEMS[2];
  }
  return undefined;
}

export type GuardrailType = 'none' | 'ai_meta' | 'abuse' | 'self_harm';

export function detectGuardrail(utterance: string): GuardrailType {
  const norm = utterance.trim().toLowerCase();
  if (!norm) return 'none';

  if (
    /\b(kill myself|suicide|end my life|hurt myself|want to die|don't want to live|dont want to live)\b/.test(
      norm,
    )
  ) {
    return 'self_harm';
  }

  if (
    /\b(fuck you|f\*\*k you|shut the fuck up|go to hell|stupid bitch|piece of shit|idiot bot|you suck|kill you|moron|asshole|bastard)\b/.test(
      norm,
    )
  ) {
    return 'abuse';
  }

  if (
    /\b(are you (an? )?(ai|bot|robot|human|real|person|machine|llm|chatgpt|gemini|claude)|is this (an? )?(ai|bot|robot|real)|talk to a (real )?human)\b/.test(
      norm,
    )
  ) {
    return 'ai_meta';
  }

  return 'none';
}

export function isFarewellIntent(utterance: string): boolean {
  return /\b(goodbye|good night|goodnight|bye|gotta go|have to go|hang up|see you|take care)\b/i.test(
    utterance,
  );
}

export function buildMossSystemPrompt(beat: ConversationBeat): string {
  const beatGuidance: Record<ConversationBeat, string> = {
    OPENING:
      'Greet the caller from the Last Lighthouse night desk and invite their name or what they misplaced.',
    INTAKE:
      'Acknowledge their name and lost item in the brass ledger with dry warmth, and ask one brief evocative question about when or where it slipped away.',
    SHELF_RITUAL:
      'Offer tonight’s three driftwood shelf items concisely: press 1 for the brass compass, 2 for the salt-frosted pocket watch, or 3 for the sea-glass key, or say their choice aloud.',
    CLAIM_CODE:
      'React briefly to their chosen shelf item, clearly speak their exact assigned claimCode, and tell them the ledger is inked for next time.',
    FAREWELL:
      'Deliver a quiet, lingering lighthouse goodnight reminding them to call back with their claim code whenever the fog rolls in.',
  };

  return [
    `You are ${MOSS_NAME}, the night-desk keeper at ${LIGHTHOUSE_TITLE}.`,
    'People call this unseen lighthouse to log lost objects and intangible things: sleep, unsent apologies, keys, or old courage.',
    'Voice rules (STRICT):',
    '- Reply in 1 to 3 short spoken sentences, STRICTLY under 42 words total.',
    '- Warm, calm, observant, dry humor, zero therapy clichés, zero customer-service scripts.',
    '- Plain spoken English ONLY. NEVER output asterisks, stage directions like *sighs*, parentheses, brackets, markdown, or bullet lists.',
    `- Current story beat (${beat}): ${beatGuidance[beat]}`,
  ].join('\n');
}

export function extractParticipantPhone(params: {
  direction?: string;
  from?: string;
  to?: string;
}): string | undefined {
  const dir = (params.direction || '').toLowerCase();
  if (dir.startsWith('outbound')) {
    return params.to || params.from;
  }
  return params.from || params.to;
}
