import assert from 'node:assert/strict'
import test from 'node:test'
import { costFromLine, focusedCard } from '../src/freebuff/terminal-card.ts'

const box = (name: string, ...body: string[]): string[] => {
  const width = Math.max(name.length + 6, ...body.map(line => line.length + 4), 12)
  return [
    `┌${'─'.repeat(width)}┐`,
    `│› ${name.padEnd(width - 4)}│`,
    ...body.map(line => `│${line.padEnd(width - 2)}│`),
    `└${'─'.repeat(width)}┘`,
  ]
}

test('focusedCard lit le nom et le coût de SA boîte', () => {
  const lines = [
    ...box('GPT-6.1 Sol', 'Paid plan'),
    ...box('Gemini 4 Argon', 'Paid plan'),
    ...box('DeepSeek V4.1 Flash', '3x · Recommended · May use data'),
  ]
  const card = focusedCard(lines)
  assert.equal(card?.name, 'DeepSeek V4.1 Flash')
  assert.equal(card?.cost, '3x')
})

test('focusedCard lit le multiplicateur dans le panneau de détail', () => {
  const lines = [
    ...box('DeepSeek V4.1 Flash', 'May use data for AI training'),
    '',
    '  DeepSeek V4.1 Flash · Smart & Fast',
    '  3x · Recommended',
  ]
  assert.deepEqual(focusedCard(lines), { name: 'DeepSeek V4.1 Flash', cost: '3x' })
})

test('focusedCard ignore le badge d’une carte voisine', () => {
  const lines = [
    ...box('GPT-6.1 Sol', 'Paid plan'),
    ...box('DeepSeek V4.1 Flash', 'May use data for AI training'),
  ]
  assert.deepEqual(focusedCard(lines), { name: 'DeepSeek V4.1 Flash', cost: null })
})

test('costFromLine mappe les libellés de la TUI', () => {
  assert.equal(costFromLine('│3x · Recommended│'), '3x')
  assert.equal(costFromLine('│5x (10x en pointe)│'), '5x (10x en pointe)')
  assert.equal(costFromLine('│gratuit│'), 'gratuit')
  assert.equal(costFromLine('│Paid plan│'), 'payant')
  assert.equal(costFromLine('│Promotional · May use data│'), 'promo')
  assert.equal(costFromLine('│DeepSeek V4.1 Flash 10/17 • high│'), null)
})
