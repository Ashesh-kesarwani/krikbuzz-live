import { describe, expect, it, vi } from 'vitest';
import {
  containsBlockedLanguage,
  ModerationService,
  normalizeForModeration,
} from '../../src/modules/chat/moderation';

describe('chat moderation word list', () => {
  it('normalizes case, accents, leetspeak, emoji and zero-width characters', () => {
    expect(normalizeForModeration('  HéLLo   WORLD!! ')).toBe('hello world');
    expect(normalizeForModeration('Sh1t happens 🏏')).toBe('shit happens');
    expect(normalizeForModeration('fu\u200Bck')).toBe('fuck');
    expect(normalizeForModeration('@ss h0le')).toBe('ass hole');
  });

  it('allows ordinary cricket and Hinglish chat, including innocent substrings', () => {
    const allowed = [
      'Kya baat hai! Mastiffs jeetenge 🏏',
      'What a catch by Arjun Rane!',
      'Classic cover drive, assist from the fielder was close.',
      'Document the analysis please, pass it on.',
      'Gandhi Road pe match dekhne aa rahe ho?',
      'Chutney with samosa is elite.',
      'Six! That went over long-on.',
      '',
      '   ',
    ];
    for (const text of allowed) {
      expect(containsBlockedLanguage(text), text).toBe(false);
    }
  });

  it('blocks direct English profanity and Hinglish abuses', () => {
    const blocked = [
      'fuck this match',
      'You are a BITCH',
      'what a shit day',
      'madarchod umpire',
      'chutiya player',
      'bsdk kya kar raha hai',
      'bhenchod, kya shot tha',
      'bhosdike',
      'gandu',
      'randi',
      'harami',
      'kutta',
    ];
    for (const text of blocked) {
      expect(containsBlockedLanguage(text), text).toBe(true);
    }
  });

  it('blocks obfuscated variants: leet, spacing, elongation, split phrases and emoji separators', () => {
    const blocked = [
      'sh1t',
      'f.u.c.k',
      'f u c k',
      'F U C K',
      'fuuuuck',
      'madarchoooood',
      'm@darchod',
      'madar chod',
      'bhen chod',
      'chutiya🤬',
      'b k l',
      'you are a f u c k i n g idiot',
      'a f u c k i n g idiot',
    ];
    for (const text of blocked) {
      expect(containsBlockedLanguage(text), text).toBe(true);
    }
  });

  it('does not flag innocuous words that merely contain a blocked fragment', () => {
    for (const text of ['pass', 'class', 'assist', 'assessment', 'document', 'shirt', 'chute', 'gander', 'saalam']) {
      expect(containsBlockedLanguage(text), text).toBe(false);
    }
  });
});

describe('ModerationService (word list first, optional AI classifier)', () => {
  it('rejects blocked text without calling the AI classifier', async () => {
    const aiClassifier = vi.fn(async () => false);
    const service = new ModerationService({ aiClassifier });
    expect(await service.check('bhenchod kya match hai')).toEqual({ allowed: false, reason: 'word_list' });
    expect(aiClassifier).not.toHaveBeenCalled();
  });

  it('uses the AI classifier when the word list passes and rejects on a positive flag', async () => {
    const aiClassifier = vi.fn(async () => true);
    const service = new ModerationService({ aiClassifier, logger: () => undefined });
    expect(await service.check('you throw like a wet noodle')).toEqual({ allowed: false, reason: 'ai' });
    expect(aiClassifier).toHaveBeenCalledWith('you throw like a wet noodle');

    aiClassifier.mockResolvedValueOnce(false);
    expect(await service.check('great shot')).toEqual({ allowed: true });
  });

  it('falls back to the word-list decision when the AI classifier throws', async () => {
    const messages: string[] = [];
    const service = new ModerationService({
      aiClassifier: async () => {
        throw new Error('provider timeout');
      },
      logger: (message) => messages.push(message),
    });
    expect(await service.check('great shot')).toEqual({ allowed: true });
    expect(messages.join('\n')).toMatch(/word-list fallback/);
    // Blocked language is still rejected even while AI is down.
    expect(await service.check('chutiya')).toEqual({ allowed: false, reason: 'word_list' });
  });

  it('allows everything that passes the word list when no AI classifier is configured', async () => {
    const service = new ModerationService();
    expect(await service.check('Kya shot hai!')).toEqual({ allowed: true });
  });
});
