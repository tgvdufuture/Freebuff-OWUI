import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentSession, StopResult, TurnResult } from '../src/freebuff/session.ts'

/**
 * Une image envoyée dans le chat du bot doit atteindre la CLI Freebuff.
 *
 * La TUI n'expose pas d'API d'attachement : le pont écrit l'image dans le
 * projet et la nomme dans la consigne, où l'outil `read` de l'agent l'affiche.
 * Le second contrat est la fusion de deux messages consécutifs : si l'utilisateur
 * en envoie un second avant que le premier ait répondu, les deux forment la
 * même consigne et ne doivent pas en perdre un.
 */

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'fb-images-http-'))
const projectsRoot = mkdtempSync(path.join(os.tmpdir(), 'fb-images-http-projects-'))
const profileDir = path.join(dataDir, 'profile')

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
process.env.BRIDGE_API_KEY = 'test-key-images'
process.env.BRIDGE_PROJECTS_ROOT = projectsRoot
process.env.BRIDGE_PROFILE_DIR = profileDir
// Chaque test lie un chat neuf : le plafond de sessions ne doit pas interférer.
process.env.BRIDGE_MAX_SESSIONS = '10'

const { buildServer } = await import('../src/server.ts')

const AUTH = { authorization: 'Bearer test-key-images' }
const ALPHA = path.join(projectsRoot, 'alpha').replace(/\\/g, '/')
const MODEL = 'freebuff-deepseek-v4-flash'
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const DATA_URL = `data:image/png;base64,${PNG}`

/** Tout ce que la CLI factice a réellement reçu, dans l'ordre. */
const sent: string[] = []

class FakeSession implements AgentSession {
  readonly pid = 8200
  chatRef: string | null = null
  readonly alive = true
  readonly projectDir: string
  readonly quota = { found: true, remainingHours: 3, totalHours: 12, exhausted: false }
  readonly sessionLeft = null

  constructor(projectDir: string) {
    this.projectDir = projectDir
  }

  async send(prompt: string): Promise<TurnResult> {
    sent.push(prompt)
    this.chatRef = `ref-${String(sent.length)}`
    return { text: 'réponse factice', reasoning: '', finish: 'ok', refusal: null }
  }

  stop(): StopResult {
    return { ok: true, remaining: false }
  }
}

const app = buildServer({
  bindingsFile: path.join(dataDir, 'bindings.json'),
  openSession: async projectDir => new FakeSession(projectDir),
  quotaProbe: async () => {
    throw new Error('aucune sonde ne doit être lancée')
  },
})

const bind = async (chatId: string): Promise<void> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/bind',
    headers: AUTH,
    payload: { chatId, projectPath: ALPHA },
  })
  assert.equal(response.statusCode, 200)
}

const userTurn = (chatId: string, messages: unknown[]) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...AUTH, 'x-openwebui-chat-id': chatId },
    payload: { model: MODEL, stream: false, messages },
  })

test('une image jointe est écrite dans le projet et nommée dans la consigne', async () => {
  const chat = 'chat-image'
  await bind(chat)
  sent.length = 0

  const response = await userTurn(chat, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Que vois-tu sur cette image ?' },
        { type: 'image_url', image_url: { url: DATA_URL } },
      ],
    },
  ])
  assert.equal(response.statusCode, 200)

  const prompt = sent.at(-1) ?? ''
  assert.match(prompt, /Que vois-tu sur cette image \?/)
  assert.match(prompt, /outil read/)
  assert.match(prompt, /\.freebuff-images/)

  const file = /^- (.+)$/m.exec(prompt)?.[1]
  assert.ok(file, `aucun chemin dans la consigne : ${prompt}`)
  assert.ok(existsSync(file), `le fichier nommé n'existe pas : ${file}`)
  assert.deepEqual(readFileSync(file), Buffer.from(PNG, 'base64'))
})

test('un message fait uniquement d’une image lance quand même un tour', async () => {
  const chat = 'chat-image-seule'
  await bind(chat)
  sent.length = 0

  const response = await userTurn(chat, [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] },
  ])

  assert.equal(response.statusCode, 200)
  const prompt = sent.at(-1) ?? ''
  assert.match(prompt, /Regarde l’image jointe\./)
  assert.match(prompt, /\.freebuff-images/)
})

test('deux messages consécutifs forment une seule consigne', async () => {
  const chat = 'chat-double'
  await bind(chat)
  sent.length = 0

  const response = await userTurn(chat, [
    { role: 'user', content: 'Premier message.' },
    { role: 'user', content: 'Deuxième message, plus précis.' },
  ])

  assert.equal(response.statusCode, 200)
  const prompt = sent.at(-1) ?? ''
  assert.match(prompt, /Premier message\./)
  assert.match(prompt, /Deuxième message, plus précis\./)
  assert.equal(prompt, 'Premier message.\n\nDeuxième message, plus précis.', 'aucune consigne perdante')
})

test('deux images dans un même message sont toutes nommées', async () => {
  const chat = 'chat-deux-images'
  await bind(chat)
  sent.length = 0

  const response = await userTurn(chat, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Compare ces deux images.' },
        { type: 'image_url', image_url: { url: DATA_URL } },
        { type: 'image_url', image_url: { url: DATA_URL } },
      ],
    },
  ])

  assert.equal(response.statusCode, 200)
  const prompt = sent.at(-1) ?? ''
  const files = prompt.split('\n').filter(line => line.startsWith('- '))
  assert.equal(files.length, 2, `deux chemins attendus, reçu : ${prompt}`)
  for (const line of files) assert.ok(existsSync(line.slice(2)), `fichier manquant : ${line}`)
})
