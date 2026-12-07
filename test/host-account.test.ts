import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SessionHost,
  SessionStuck,
  TooManySessions,
  type ModelChoice,
  type ModelWriter,
} from '../src/freebuff/host.ts'
import type { AgentSession, StopResult, TurnResult } from '../src/freebuff/session.ts'

const PROJECT = 'D:/code/alpha'
const OTHER = 'D:/code/beta'
const A = 'D:/profils/freebuff-session'
const B = 'D:/profils/freebuff'

class FakeSession implements AgentSession {
  static opens = 0
  readonly pid: number
  readonly projectDir: string
  readonly chatRef = null
  alive = true
  readonly quota = { found: true, remainingHours: 2, totalHours: 12, exhausted: false }
  readonly sessionLeft = null
  /** Ce que `stop()` doit répondre, pour simuler un processus qui survit. */
  remaining = false
  readonly stopped: string[] = []

  constructor(projectDir: string) {
    FakeSession.opens += 1
    this.pid = 1000 + FakeSession.opens
    this.projectDir = projectDir
  }

  async send(): Promise<TurnResult> {
    return { text: 'ok', reasoning: '', finish: 'ok', refusal: null }
  }

  stop(): StopResult {
    this.stopped.push(this.projectDir)
    if (!this.remaining) this.alive = false
    return { ok: !this.remaining, remaining: this.remaining }
  }
}

const settings: ModelWriter = { set: (_choice: ModelChoice) => undefined }

/** Envoie une consigne minimale : `send` exige un prompt et un callback. */
const send = (session: AgentSession): Promise<TurnResult> => session.send('travaille', () => undefined)

const makeHost = (maxSessions = 3): { host: SessionHost; opened: string[]; created: FakeSession[] } => {
  const opened: string[] = []
  const created: FakeSession[] = []
  const host = new SessionHost(
    async (projectDir, _continueRef, profileDir) => {
      opened.push(profileDir)
      const session = new FakeSession(projectDir)
      created.push(session)
      return session
    },
    settings,
    {},
    { limit: maxSessions, account: () => A },
  )
  return { host, opened, created }
}

test('un message sur un autre compte remplace la session et rejoue le fil', async () => {
  FakeSession.opens = 0
  const { host, opened } = makeHost()

  await host.use(PROJECT, send, undefined, undefined, A)
  host.markThreadFed(PROJECT)
  assert.equal(host.statuses()[0]?.threadFed, true)

  await host.use(PROJECT, send, undefined, undefined, B)

  assert.deepEqual(opened, [A, B])
  assert.equal(host.accountOf(PROJECT), B)
  assert.equal(host.statuses()[0]?.threadFed, false, 'une CLI neuve doit rejouer le fil')
  assert.equal(host.aliveCount(A), 0)
  assert.equal(host.aliveCount(B), 1)
})

test('changer de compte ne touche pas aux autres chats', async () => {
  const { host, opened } = makeHost()
  await host.use(PROJECT, send, undefined, undefined, A)
  await host.use(OTHER, send, undefined, undefined, A)

  await host.use(PROJECT, send, undefined, undefined, B)

  assert.deepEqual(opened, [A, A, B])
  assert.equal(host.accountOf(OTHER), A)
  assert.equal(host.aliveCount(A), 1)
})

test('un compte cible plein refuse AVANT de fermer la session', async () => {
  const { host, created } = makeHost(1)
  await host.use(PROJECT, send, undefined, undefined, A)
  await host.use(OTHER, send, undefined, undefined, B)
  const before = created[0]

  await assert.rejects(host.use(PROJECT, send, undefined, undefined, B), TooManySessions)

  assert.equal(before?.alive, true, 'la session de A continue de vivre')
  assert.deepEqual(before?.stopped, [], 'aucun arrêt avant le refus')
  assert.equal(host.accountOf(PROJECT), A)
})

test('une session qui survit à l’arrêt rend 503 et n’est pas remplacée', async () => {
  const { host, created } = makeHost()
  await host.use(PROJECT, send, undefined, undefined, A)
  const before = created[0]
  if (before === undefined) throw new Error('session attendue')
  before.remaining = true

  await assert.rejects(
    host.use(PROJECT, send, undefined, undefined, B),
    (error: unknown) => error instanceof SessionStuck,
  )

  assert.equal(host.accountOf(PROJECT), A)
  assert.equal(before.alive, true, 'le processus a survécu à taskkill')
  assert.deepEqual(before.stopped, [PROJECT], 'la tentative d’arrêt a bien eu lieu')
})

test('la limite reste comptée par compte', async () => {
  const { host } = makeHost(1)

  await host.use(PROJECT, send, undefined, undefined, A)
  await assert.rejects(host.use(OTHER, send, undefined, undefined, A), TooManySessions)

  await host.use(OTHER, send, undefined, undefined, B)
  assert.equal(host.aliveCount(A), 1)
  assert.equal(host.aliveCount(B), 1)
})
