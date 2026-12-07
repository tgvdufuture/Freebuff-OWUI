import assert from 'node:assert/strict'
import test from 'node:test'
import { captureEnabled, sessionIdleMs, sessionLimit } from '../src/config.ts'

test('la capture est active pour le harnais S0 (stub par défaut)', () => {
  assert.equal(captureEnabled({}), true)
  assert.equal(captureEnabled({ BRIDGE_STUB: '1' }), true)
})

test('un pont en marche réelle n’écrit pas les prompts sur disque', () => {
  assert.equal(captureEnabled({ BRIDGE_STUB: '0' }), false)
  // Une valeur quelconque autre que '0' reste le stub : on ne capture que là.
  assert.equal(captureEnabled({ BRIDGE_STUB: 'oui' }), true)
})

test('la capture peut être demandée explicitement en marche réelle', () => {
  assert.equal(captureEnabled({ BRIDGE_STUB: '0', BRIDGE_CAPTURE: '1' }), true)
  assert.equal(captureEnabled({ BRIDGE_STUB: '0', BRIDGE_CAPTURE: '0' }), false)
})

test('la limite de sessions vaut 3 par défaut', () => {
  assert.equal(sessionLimit({}), 3)
  assert.equal(sessionLimit({ BRIDGE_MAX_SESSIONS: '2' }), 2)
})

test('une limite absurde retombe sur 3 plutôt que de tout autoriser', () => {
  // `NaN` comparé à un compte vaut toujours faux : sans repli, plus aucune limite.
  assert.equal(sessionLimit({ BRIDGE_MAX_SESSIONS: 'abc' }), 3)
  assert.equal(sessionLimit({ BRIDGE_MAX_SESSIONS: '0' }), 3)
  assert.equal(sessionLimit({ BRIDGE_MAX_SESSIONS: '-1' }), 3)
  assert.equal(sessionLimit({ BRIDGE_MAX_SESSIONS: '2.5' }), 3)
})

test('les sessions inactives se ferment après 30 min par défaut', () => {
  assert.equal(sessionIdleMs({}), 30 * 60_000)
  assert.equal(sessionIdleMs({ BRIDGE_SESSION_IDLE_MS: '600000' }), 600_000)
})

test('BRIDGE_SESSION_IDLE_MS=0 désactive la fermeture ; une valeur absurde retombe sur 30 min', () => {
  assert.equal(sessionIdleMs({ BRIDGE_SESSION_IDLE_MS: '0' }), 0)
  assert.equal(sessionIdleMs({ BRIDGE_SESSION_IDLE_MS: 'abc' }), 30 * 60_000)
  assert.equal(sessionIdleMs({ BRIDGE_SESSION_IDLE_MS: '-5' }), 30 * 60_000)
})
