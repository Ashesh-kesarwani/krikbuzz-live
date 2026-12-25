/**
 * Chat moderation layer.
 *
 * 1. Deterministic normalization + word list runs first (fast, free, always available).
 * 2. An optional AI classifier can flag messages the word list missed. If the AI call
 *    fails or times out, the word-list decision stands (fallback), so chat is never
 *    blocked by an AI outage.
 */

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  '$': 's',
};

/** Lowercase, accent-free, leet-decoded, letters separated by single spaces. */
export function normalizeForModeration(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .toLowerCase()
    .replace(/[0134578@$]/g, (char) => LEET_MAP[char] ?? char)
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

/** Abusive English + Hinglish terms. Only words/phrases, never bare 2-letter abbreviations. */
const BLOCKED_WORDS: ReadonlySet<string> = new Set([
  // English profanity / slurs
  'fuck',
  'fucker',
  'fuckers',
  'fucking',
  'motherfucker',
  'motherfuckers',
  'shit',
  'shitty',
  'bullshit',
  'bitch',
  'bitches',
  'bastard',
  'bastards',
  'asshole',
  'assholes',
  'ass',
  'asses',
  'dick',
  'dicks',
  'dickhead',
  'cunt',
  'cunts',
  'whore',
  'whores',
  'slut',
  'sluts',
  'nigger',
  'niggers',
  'nigga',
  'niggas',
  'faggot',
  'faggots',
  'retard',
  'retards',
  'rape',
  'raped',
  'rapist',
  'kys',
  'killyourself',
  // Hinglish abuses
  'madarchod',
  'maderchod',
  'behenchod',
  'bhenchod',
  'behanchod',
  'bhosdike',
  'bhosdika',
  'bhosdi',
  'bhosda',
  'bsdk',
  'bkl',
  'chutiya',
  'chutiye',
  'chutya',
  'gandu',
  'gaandu',
  'gand',
  'lodu',
  'lawde',
  'laude',
  'lauda',
  'lund',
  'randi',
  'rand',
  'harami',
  'haramkhor',
  'kutta',
  'kamine',
  'kamina',
  'saala',
  'saali',
  'jhatu',
  'jhaatu',
  'tatti',
]);

function collapseRepeats(value: string): string {
  return value.replace(/(.)\1+/g, '$1');
}

const BLOCKED_ELONGATED: ReadonlySet<string> = new Set(
  [...BLOCKED_WORDS].filter((word) => word.length >= 4).map(collapseRepeats),
);

function isBlockedToken(token: string): boolean {
  if (token.length < 2) return false;
  if (BLOCKED_WORDS.has(token)) return true;
  if (token.length >= 4) {
    const collapsed = collapseRepeats(token);
    if (collapsed.length >= 3 && BLOCKED_ELONGATED.has(collapsed)) return true;
  }
  return false;
}

/**
 * True when normalized text contains a blocked word, an elongated/obfuscated variant
 * ("f u c k", "f.u.c.k", "fuuuck", "sh1t") or a split two-word phrase ("madar chod").
 */
export function containsBlockedLanguage(text: string): boolean {
  const normalized = normalizeForModeration(text);
  if (!normalized) return false;
  const tokens = normalized.split(' ');

  for (const token of tokens) {
    if (isBlockedToken(token)) return true;
  }

  // Spaced/punctuated single letters: "f u c k" -> "fuck".
  let run = '';
  const flushRun = (): boolean => {
    if (run.length >= 3) {
      if (isBlockedToken(run)) return true;
      const collapsed = collapseRepeats(run);
      if (BLOCKED_ELONGATED.has(collapsed)) return true;
      // A spelled-out run can absorb neighbouring single-letter words ("a f u c k i n g" ->
      // "afucking"), so also flag any blocked word embedded inside a longer run.
      if (run.length >= 4) {
        for (const word of BLOCKED_WORDS) {
          if (word.length >= 3 && run.includes(word)) return true;
        }
      }
    }
    run = '';
    return false;
  };
  for (const token of tokens) {
    if (token.length === 1) {
      run += token;
    } else if (run) {
      if (flushRun()) return true;
      if (isBlockedToken(token)) return true;
    }
  }
  if (run && flushRun()) return true;

  // Split two-word phrases: "madar chod" -> "madarchod".
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const left = tokens[i]!;
    const right = tokens[i + 1]!;
    if (left.length < 2 || right.length < 2) continue;
    const joined = left + right;
    if (BLOCKED_WORDS.has(joined)) return true;
    if (joined.length >= 4 && BLOCKED_ELONGATED.has(collapseRepeats(joined))) return true;
  }

  return false;
}

export type ModerationReason = 'word_list' | 'ai';

export interface ModerationDecision {
  allowed: boolean;
  reason?: ModerationReason;
}

/** Returns true when the message should be blocked. May throw on provider failure. */
export type AiModerationClassifier = (text: string) => Promise<boolean>;

export interface ModerationServiceOptions {
  aiClassifier?: AiModerationClassifier;
  logger?: (message: string) => void;
}

export class ModerationService {
  private readonly aiClassifier?: AiModerationClassifier;
  private readonly logger: (message: string) => void;

  constructor(options: ModerationServiceOptions = {}) {
    this.aiClassifier = options.aiClassifier;
    this.logger = options.logger ?? ((message) => console.warn(message));
  }

  async check(text: string): Promise<ModerationDecision> {
    if (containsBlockedLanguage(text)) return { allowed: false, reason: 'word_list' };
    if (!this.aiClassifier) return { allowed: true };
    try {
      const flagged = await this.aiClassifier(text);
      return flagged ? { allowed: false, reason: 'ai' } : { allowed: true };
    } catch (error) {
      // Word-list fallback: the deterministic check already passed, so allow and log.
      this.logger(
        `[chat] AI moderation unavailable, using word-list fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { allowed: true };
    }
  }
}
