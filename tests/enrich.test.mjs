import test from 'node:test';
import assert from 'node:assert/strict';

import { enrichVocabulary, extractExamPhrase } from '../lib/enrich.mjs';

test('真题短语：去掉开头的代词，保留核心搭配', () => {
  const phrase = extractExamPhrase(
    'If they abandon their beliefs in the face of danger, they lose.',
    'abandon',
  );
  assert.equal(phrase?.text, 'abandon their beliefs');
  assert.equal(phrase?.source, '真题');
});

test('真题短语：不会以 the 或 from 结尾', () => {
  const phrase = extractExamPhrase('The best answer from the crowd was silence.', 'answer');
  assert.equal(phrase?.text, 'best answer');
});

test('真题短语：目标词在句首时仍带出后面的内容', () => {
  const phrase = extractExamPhrase('adapt to the new environment quickly.', 'adapt');
  assert.equal(phrase?.text, 'adapt to the new');
});

test('真题短语：词不在句中时返回 null', () => {
  assert.equal(extractExamPhrase('This sentence has no target.', 'abandon'), null);
});

test('词典词组：中文释义不会被当成独立词组', () => {
  const vocab = {
    words: [
      {
        word: 'poor',
        meaning: 'adj. 贫穷的；贫乏的',
        example: 'poor quality：质量差的；品质低劣的；poor people：贫民，穷人',
      },
    ],
  };
  enrichVocabulary(vocab, null);
  const phrases = vocab.words[0].phrases;
  assert.deepEqual(
    phrases.map((item) => item.text),
    ['poor quality', 'poor people'],
  );
  assert.equal(phrases[0].gloss, '质量差的；品质低劣的');
  assert.equal(phrases[1].gloss, '贫民，穷人');
});
