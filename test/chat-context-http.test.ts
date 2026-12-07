import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentSession, StopResult, TurnResult } from '../src/freebuff/session.ts'
import { REPLAY_HEADER } from '../src/freebuff/replay.ts'

/**
 * Après un redémarrage du pont (ou une bascule de compte), la CLI Freebuff
 * repart de zéro. Le client peut ne renvoyer que le dernier message : le pont
 * doit alors rejouer la conversation depuis son fichier, images comprises.
 */

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'fb-chat-context-'))
const projectsRoot = mkdtempSync(path.join(os.tmpdir(), 'fb-chat-context-projects-'))
const profileDir = path.join(dataDir, 'profile')
const bindingsFile = path.join(dataDir, 'bindings.json')

mkdirSync(path.join(projectsRoot, 'alpha'))
mkdirSync(profileDir, { recursive: true })
writeFileSync(path.join(profileDir, 'credentials.json'), '{}', 'utf8')
writeFileSync(
  path.join(dataDir, 'models.json'),
  JSON.stringify([{ id: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash' }]),
  'utf8',
)

process.env.BRIDGE_STUB = '0'
process.env.BRIDGE_DATA_DIR = dataDir
process.env.BRIDGE_API_KEY = 'test-key-context'
process.env.BRIDGE_PROJECTS_ROOT = projectsRoot
process.env.BRIDGE_PROFILE_DIR = profileDir
process.env.BRIDGE_MAX_SESSIONS = '10'

const { buildServer } = await import('../src/server.ts')

const AUTH = { authorization: 'Bearer test-key-context' }
const ALPHA = path.join(projectsRoot, 'alpha').replace(/\\/g, '/')
const MODEL = 'freebuff-deepseek-v4-flash'
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const DATA_URL = `data:image/png;base64,${PNG}`

/** Consignes réellement reçues par la CLI factice. */
const sent: string[] = []

class FakeSession implements AgentSession {
  readonly pid = 8300
  chatRef: string | null = null
  readonly alive = true
  readonly projectDir: string
  readonly quota = { found: true, remainingHours: 3, totalHours: 12, exhausted: false }
  readonly sessionLeft = null
  private readonly answer: string

  constructor(projectDir: string, answer: string) {
    this.projectDir = projectDir
    this.answer = answer
  }

  async send(prompt: string): Promise<TurnResult> {
    sent.push(prompt)
    this.chatRef = `ref-${String(sent.length)}`
    return { text: this.answer, reasoning: '', finish: 'ok', refusal: null }
  }

  stop(): StopResult {
    return { ok: true, remaining: false }
  }
}

/** Une instance de pont = un « redémarrage » (état en mémoire neuf). */
const makeApp = (answer: string) =>
  buildServer({
    bindingsFile,
    openSession: async projectDir => new FakeSession(projectDir, answer),
    quotaProbe: async () => {
      throw new Error('aucune sonde ne doit être lancée')
    },
  })

type App = ReturnType<typeof makeApp>

const bind = async (app: App, chatId: string): Promise<void> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/bind',
    headers: AUTH,
    payload: { chatId, projectPath: ALPHA },
  })
  assert.equal(response.statusCode, 200)
}

const send = (app: App, chatId: string, messages: unknown[]) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...AUTH, 'x-openwebui-chat-id': chatId },
    payload: { model: MODEL, stream: false, messages },
  })

const userTurn = (app: App, chatId: string, content: unknown) =>
  send(app, chatId, [{ role: 'user', content }])

test('après redémarrage, le fil du chat est rejoué depuis le fichier', async () => {
  const chat = 'chat-continu'
  const app1 = makeApp('réponse un')
  await bind(app1, chat)
  sent.length = 0

  const first = await userTurn(app1, chat, [
    { type: 'text', text: 'Première question.' },
    { type: 'image_url', image_url: { url: DATA_URL } },
  ])
  assert.equal(first.statusCode, 200)
  assert.match(sent.at(-1) ?? '', /\.freebuff-images/)

  // Arrêt du pont : la CLI et tout l'état mémoire disparaissent.
  await app1.close()

  const app2 = makeApp('réponse deux')
  sent.length = 0
  const second = await userTurn(app2, chat, 'Deuxième question, sans historique.')
  assert.equal(second.statusCode, 200)

  const prompt = sent.at(-1) ?? ''
  assert.ok(prompt.includes(REPLAY_HEADER), 'le fil doit venir du fichier')
  assert.match(prompt, /Utilisateur : Première question\./)
  assert.match(prompt, /Agent : réponse un\n/)
  assert.match(prompt, /\.freebuff-images/, 'les images du tour précédent sont rejouées')
  assert.ok(prompt.endsWith('Consigne à traiter maintenant : Deuxième question, sans historique.'))

  await app2.close()
})

test('le fil antérieur du client est semé dans le fichier', async () => {
  const chat = 'chat-seed'
  const app1 = makeApp('réponse un')
  await bind(app1, chat)
  sent.length = 0

  await send(app1, chat, [
    { role: 'user', content: 'Ancien message.' },
    { role: 'assistant', content: 'Ancienne réponse.' },
    { role: 'user', content: 'Nouveau message.' },
  ])
  await app1.close()

  const app2 = makeApp('réponse deux')
  sent.length = 0
  await send(app2, chat, [{ role: 'user', content: 'Suite.' }])

  const prompt = sent.at(-1) ?? ''
  assert.match(prompt, /Ancien message\./)
  assert.match(prompt, /Ancienne réponse\./)
  assert.match(prompt, /Nouveau message\./)
  assert.match(prompt, /réponse un/)

  await app2.close()
})

test('une conversation neuve ne rejoue pas le fil d’une autre', async () => {
  const app = makeApp('réponse')
  await bind(app, 'chat-neuf')
  sent.length = 0

  const response = await userTurn(app, 'chat-neuf', 'Bonjour.')
  assert.equal(response.statusCode, 200)
  assert.equal(sent.at(-1), 'Bonjour.')

  await app.close()
})

test('le fichier de conversation existe et contient le tour avec son image', async () => {
  const chat = 'chat-fichier'
  const app = makeApp('réponse fichier')
  await bind(app, chat)
  sent.length = 0

  await userTurn(app, chat, [
    { type: 'text', text: 'Garde ça.' },
    { type: 'image_url', image_url: { url: DATA_URL } },
  ])

  const directory = path.join(dataDir, 'chat-context')
  assert.ok(existsSync(directory), 'dossier de mémoire présent')
  const { readdirSync, readFileSync } = await import('node:fs')
  const contents = readdirSync(directory).map(name => readFileSync(path.join(directory, name), 'utf8'))
  const mine = contents.find(raw => raw.includes('Garde ça.'))
  assert.ok(mine !== undefined, 'le fichier de ce chat doit contenir sa consigne')
  assert.match(mine, /\.freebuff-images/)

  await app.close()
})
