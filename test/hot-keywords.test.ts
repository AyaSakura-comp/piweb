import { describe, expect, it } from 'vitest';
import { messageKeywords, messagePhrases, rankHotKeywords, rankHotPhrases } from '../src/agent/hot-keywords.js';

describe('hot keywords', () => {
  it('splits Chinese and English into words and drops filler, quotes, commands and numbers', () => {
    expect([...messageKeywords('有沒有辦法 commit and push 到 piweb 2026')]).toEqual(['辦法', 'commit', 'push', 'piweb']);
    expect([...messageKeywords('↪ 引用：「部署 qwen 模型」\n可以測試嗎')]).toEqual(['測試']);
    expect(messageKeywords('/pi model').size).toBe(0);
    expect(messageKeywords('ok pi go').size).toBe(0);
  });

  it('counts each word once per message and ranks by messages, ties alphabetically', () => {
    const ranked = rankHotKeywords([
      'commit commit and push',
      'Commit and push',
      'deploy 測試',
      'deploy 測試',
      'push once more',
      'qwen',
    ]);
    expect(ranked).toEqual([
      { word: 'push', count: 3 },
      { word: 'commit', count: 2 },
      { word: 'deploy', count: 2 },
      { word: '測試', count: 2 },
    ]);
  });

  it('keeps at most ten', () => {
    const many = Array.from({ length: 15 }, (_, i) => `keyword${String.fromCharCode(97 + i)}`);
    expect(rankHotKeywords([...many, ...many].map((word) => word))).toHaveLength(10);
  });

  // 「Piweb 這邊有沒有 merge back to main 的功能？我看他少了一些」 (2026-12-10).
  describe('command phrases', () => {
    it('finds runs of Latin words, not across punctuation, noting which lead a line', () => {
      const phrases = messagePhrases('Merge back to main, push\n看一下 decode tps');
      expect(phrases.get('merge back to main')).toEqual({ text: 'merge back to main', leads: true });
      expect(phrases.get('back to main')?.leads).toBe(false);
      expect(phrases.has('main push')).toBe(false); // a comma between
      expect(phrases.has('merge back to')).toBe(false); // ends on filler
      expect(phrases.get('decode tps')?.leads).toBe(false); // after Chinese on its line
      expect(messagePhrases('↪ 引用：「merge back to main」\nok').size).toBe(0);
      expect(messagePhrases('/pi model qwen4 fast').size).toBe(0);
    });

    it('keeps the commands sent three times or more, the longest form, most used first', () => {
      const messages = [
        'merge back to main',
        'Merge back to main and push',
        'merge back to main',
        '修好了就 merge back to main', // mid-line still counts as a use
        'merge back',
        'deploy push',
        'deploy push',
        'deploy push',
        '看一下 decode tps',
        '再看 decode tps',
        'decode tps 多少',
        '比較 decode tps', // a topic: leads once in four
        'video record and check',
        'video record and check',
        'video record and check',
        'video record',
      ];
      expect(rankHotPhrases(messages)).toEqual([
        { word: 'merge back to main', count: 4 },
        { word: 'deploy push', count: 3 },
        { word: 'video record and check', count: 3 },
      ]);
    });

    it('needs three uses and keeps at most three', () => {
      expect(rankHotPhrases(['merge back to main', 'merge back to main'])).toEqual([]);
      const many = ['alpha one', 'beta two', 'gamma three', 'delta four'].flatMap((p) => [p, p, p]);
      expect(rankHotPhrases(many).map((p) => p.word)).toEqual(['alpha one', 'beta two', 'delta four']);
    });
  });
});
