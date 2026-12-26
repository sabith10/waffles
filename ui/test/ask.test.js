import { expect, test } from 'bun:test'
import { answerHTML } from '../src/ask.js'

test('an answer is text: nothing in it becomes markup or loads anything', () => {
  const h = answerHTML('<img src=x onerror=alert(1)> **<b onclick=x>** [a](javascript:x) ![p](https://x/y.png)')
  expect(h).not.toMatch(/<(img|a|script|b )/)
})
test('paragraphs, lists and bold', () => {
  expect(answerHTML('**Bob** asked:\n\n- one\n- two\n\nDone')).toBe('<p><b>Bob</b> asked:</p><ul><li>one</li><li>two</li></ul><p>Done</p>')
  expect(answerHTML('')).toBe('')
})
