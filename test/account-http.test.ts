import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { beforeEach } from 'node:test'
import type { AgentSession, StopResult, TurnResult } from '../src/freebuff/session.ts'
import { displayProfilePath } from '../src/freebuff/accounts.ts'

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'fb-accounts-http-'))
const projectsRoot = mkdtempSync(path.join(os.tmpdir(), 'fb-accounts-projects-'))
const profileA = path.join(dataDir, 'freebuff-session')
const profileB = path.join(dataDir, 'freebuff')
const ALPHA = path.join(projectsRoot, 'alpha').replace(/\\/g, '/')
const BETA = path.join(projectsRoot, 'beta').replace(/\\/g, '/')

for (const [dir, name] of [
  [profileA, 'freebuff-session'],
  [profileB, 'freebuff'],
] as const) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'credentials.json'), '{}', 'utf8')
  mkdirSync(path.join(dir, name), { recursive: true })
}
for (const dir of [ALPHA, BETA]) mkdirSync(dir, { recursive: true })
writeFileSync(
  path.join(dataDir, 'models.json'),
  JSON.stringify([{ id: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash' }]),
  'utf8',
)

process.env.BRIDGE_STUB = '0'
process.env.BRIDGE_DATA_DIR = dataDir
process.env.BRIDGE_API_KEY = 'test-key-accounts'
process.env.BRIDGE_PROJECTS_ROOT = projectsRoot
process.env.BRIDGE_PROFILE_DIR = profileA

const { buildServer } = await import('../src/server.ts')
// Import APRÈS l'environnement : `session.ts` charge `config.ts`, qui lit
// `BRIDGE_PROFILE_DIR` au chargement. Un import statique figerait le vrai profil.
const { SessionRefused } = await import('../src/freebuff/session.ts')

const AUTH = { authorization: 'Bearer test-key-accounts' }
const accountsFile = path.join(dataDir, 'chat-accounts.json')
const workspaceFile = path.join(dataDir, 'workspace-accounts.json')
let bindingCounter = 0
const opened: string[] = []

const report = (a: number | null, b: number | null): string =>
  JSON.stringify({
    at: Date.now(),
    profiles: [
      { name: 'freebuff-session', path: profileA, remainingHours: a, totalHours: 12 },
      { name: 'freebuff', path: profileB, remainingHours: b, totalHours: 12 },
    ],
  })

class FakeSession implements AgentSession {
  static stops = 0
  readonly pid: number
  readonly projectDir: string
  readonly chatRef = null
  readonly alive = true
  readonly quota = { found: true, remainingHours: 3, totalHours: 12, exhausted: false }
  readonly sessionLeft = null

  constructor(projectDir: string) {
    this.projectDir = projectDir
    this.pid = 8000 + FakeSession.stops
  }

  async send(): Promise<TurnResult> {
    return { text: 'tour factice', reasoning: '', finish: 'ok', refusal: null }
  }

  stop(): StopResult {
    FakeSession.stops += 1
    return { ok: true, remaining: false }
  }
}

interface AppOptions {
  maxSessions?: number
  openSession?: (projectDir: string, continueRef: string | undefined, profile: string) => Promise<AgentSession>
}

const makeApp = (options: AppOptions = {}) =>
  buildServer({
    bindingsFile: path.join(dataDir, `bindings-${String(bindingCounter++)}.json`),
    accountsFile,
    workspaceAccountsFile: workspaceFile,
    openSession:
      options.openSession ??
      (async (projectDir, _continueRef, profile) => {
        opened.push(displayProfilePath(profile))
        return new FakeSession(projectDir)
      }),
    maxSessions: options.maxSessions,
    quotaProbe: async () => {
      throw new Error('une route ne doit pas sonder la CLI')
    },
    quotaRefreshMs: 0,
  })

type App = ReturnType<typeof makeApp>

const bind = async (app: App, chatId: string, projectPath = ALPHA): Promise<void> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/bind',
    headers: AUTH,
    payload: { chatId, projectPath },
  })
  assert.equal(response.statusCode, 200)
}

const turn = (app: App, chatId: string, prompt = 'travaille') =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...AUTH, 'x-openwebui-chat-id': chatId },
    payload: {
      model: 'freebuff-deepseek-v4-flash',
      stream: false,
      messages: [{ role: 'user', content: prompt }],
    },
  })

const select = (app: App, chatId: string, profile: string) =>
  app.inject({
    method: 'POST',
    url: '/api/account',
    headers: AUTH,
    payload: { chatId, profile },
  })

const profiles = (app: App, chatId: string) =>
  app.inject({ method: 'GET', url: `/api/profiles?chatId=${encodeURIComponent(chatId)}`, headers: AUTH })

beforeEach(() => {
  rmSync(accountsFile, { force: true })
  rmSync(workspaceFile, { force: true })
  rmSync(path.join(dataDir, 'profiles.json'), { force: true })
  rmSync(path.join(dataDir, 'quota.json'), { force: true })
  opened.length = 0
  FakeSession.stops = 0
})

test('un pin de chat et son défaut de workspace survivent au redémarrage', async () => {
  const app = makeApp()
  await bind(app, 'orca-pi-a')
  await bind(app, 'orca-pi-b')

  const response = await select(app, 'orca-pi-a', 'freebuff')
  assert.equal(response.statusCode, 200)
  assert.deepEqual(
    (response.json() as { workspaceUpdated: boolean; stopped: boolean }).workspaceUpdated,
    true,
  )
  assert.equal((response.json() as { stopped: boolean }).stopped, false)

  const listed = (await profiles(app, 'orca-pi-a')).json() as {
    current: string
    chatAccount: { name: string } | null
    profiles: Array<{ name: string; selected: boolean }>
  }
  assert.equal(listed.current, 'freebuff-session', 'le compte global ne change pas')
  assert.equal(listed.chatAccount?.name, 'freebuff')
  assert.deepEqual(
    listed.profiles.filter(profile => profile.selected).map(profile => profile.name),
    ['freebuff'],
  )

  // Un nouveau chat du même workspace hérite du compte du bot.
  assert.equal((await turn(app, 'orca-pi-b')).statusCode, 200)
  assert.deepEqual(opened, [displayProfilePath(profileB)])

  // Un chat OpenWebUI sur le MÊME dossier garde le compte global.
  await bind(app, '8f9c4f6e-2f1a-4d6b-9e8f-123456789abc')
  assert.equal((await turn(app, '8f9c4f6e-2f1a-4d6b-9e8f-123456789abc')).statusCode, 200)
  assert.deepEqual(opened, [displayProfilePath(profileB), displayProfilePath(profileA)])

  await app.close()

  const restarted = makeApp()
  const after = (await profiles(restarted, 'orca-pi-a')).json() as {
    chatAccount: { name: string } | null
  }
  assert.equal(after.chatAccount?.name, 'freebuff', 'le pin est relu après redémarrage')
  await restarted.close()
})

test('un profil inconnu ou un chatId absent ne modifie aucun état', async () => {
  const app = makeApp()

  const noChat = await app.inject({
    method: 'POST',
    url: '/api/account',
    headers: AUTH,
    payload: { profile: 'freebuff' },
  })
  assert.equal(noChat.statusCode, 400)
  assert.equal((noChat.json() as { error: { code: string } }).error.code, 'no_chat_id')

  const unknown = await select(app, 'orca-pi-a', 'compte-inexistant')
  assert.equal(unknown.statusCode, 404)
  assert.equal((unknown.json() as { error: { code: string } }).error.code, 'profile_unknown')
  assert.equal(existsSync(accountsFile), false)
  assert.equal(existsSync(workspaceFile), false)

  await app.close()
})

test('un fichier de comptes illisible rend 503 et reste intact', async () => {
  writeFileSync(accountsFile, '{corrompu', 'utf8')
  const app = makeApp()
  await bind(app, 'orca-pi-a')

  const response = await select(app, 'orca-pi-a', 'freebuff')
  assert.equal(response.statusCode, 503)
  assert.equal((response.json() as { error: { code: string } }).error.code, 'accounts_unreadable')
  assert.equal(readFileSync(accountsFile, 'utf8'), '{corrompu')

  const listed = await profiles(app, 'orca-pi-a')
  assert.equal(listed.statusCode, 503)

  // Le chat continue de travailler sur le compte global, sans pin.
  assert.equal((await turn(app, 'orca-pi-a')).statusCode, 200)
  assert.deepEqual(opened, [displayProfilePath(profileA)])

  await app.close()
})

test('choisir un compte arrête la session inactive du chat', async () => {
  const app = makeApp()
  await bind(app, 'orca-pi-a')
  assert.equal((await turn(app, 'orca-pi-a')).statusCode, 200)

  const response = await select(app, 'orca-pi-a', 'freebuff')
  assert.equal(response.statusCode, 200)
  assert.equal((response.json() as { stopped: boolean }).stopped, true)
  assert.equal(FakeSession.stops, 1)

  // Le message suivant naît sur le nouveau compte (consigne différente : pas
  // une régénération rejouée depuis le cache).
  assert.equal((await turn(app, 'orca-pi-a', 'encore')).statusCode, 200)
  assert.deepEqual(opened, [displayProfilePath(profileA), displayProfilePath(profileB)])

  await app.close()
})

test('choisir un compte ne ferme pas une session avec un tour en cours', async () => {
  const gate: { release: (() => void) | null; started: (() => void) | null } = {
    release: null,
    started: null,
  }
  const startedPromise = new Promise<void>(resolve => {
    gate.started = resolve
  })
  const app = makeApp({
    openSession: async (projectDir, _continueRef, profile) => {
      opened.push(displayProfilePath(profile))
      return new (class extends FakeSession {
        private first = true
        async send(): Promise<TurnResult> {
          if (this.first) {
            this.first = false
            gate.started?.()
            await new Promise<void>(resolve => {
              gate.release = resolve
            })
          }
          return { text: 'tour factice', reasoning: '', finish: 'ok', refusal: null }
        }
      })(projectDir)
    },
  })
  await bind(app, 'orca-pi-a')

  const running = turn(app, 'orca-pi-a')
  await startedPromise
  const response = await select(app, 'orca-pi-a', 'freebuff')
  assert.equal(response.statusCode, 200)
  assert.equal((response.json() as { stopped: boolean }).stopped, false)
  assert.equal(FakeSession.stops, 0)

  gate.release?.()
  assert.equal((await running).statusCode, 200)
  await app.close()
})

test('quota épuisé : rotation une seule fois vers le meilleur compte du cache', async () => {
  writeFileSync(path.join(dataDir, 'profiles.json'), report(0, 9), 'utf8')
  const app = makeApp({
    openSession: async (projectDir, _continueRef, profile) => {
      opened.push(displayProfilePath(profile))
      if (displayProfilePath(profile) === displayProfilePath(profileA)) {
        throw new SessionRefused('quota_exhausted')
      }
      return new FakeSession(projectDir)
    },
  })
  await bind(app, 'orca-pi-rot')

  // Un compte explicite à 0 h reste sélectionnable : le choix est un pin.
  const pinned = await select(app, 'orca-pi-rot', 'freebuff-session')
  assert.equal(pinned.statusCode, 200)

  const response = await turn(app, 'orca-pi-rot')
  assert.equal(response.statusCode, 200)
  assert.deepEqual(
    opened,
    [displayProfilePath(profileA), displayProfilePath(profileB)],
    'un seul réessai, sur le compte B',
  )

  const after = (await profiles(app, 'orca-pi-rot')).json() as {
    chatAccount: { name: string; source: string } | null
  }
  assert.deepEqual(after.chatAccount, {
    name: 'freebuff',
    path: displayProfilePath(profileB),
    source: 'auto',
  })

  const logs = path.join(dataDir, 'logs')
  const text = readdirSync(logs)
    .map(file => readFileSync(path.join(logs, file), 'utf8'))
    .join('')
  assert.match(text, /"event":"quota_rotation"/)
  assert.match(text, /"to":"freebuff"/)

  await app.close()
})

test('un chat OpenWebUI n’hérite pas du workspace Pi et n’est jamais rotaté', async () => {
  writeFileSync(path.join(dataDir, 'profiles.json'), report(0, 9), 'utf8')
  const app = makeApp({
    openSession: async (projectDir, _continueRef, profile) => {
      opened.push(displayProfilePath(profile))
      if (profile === profileA) throw new SessionRefused('quota_exhausted')
      return new FakeSession(projectDir)
    },
  })
  await bind(app, 'orca-pi-a')
  assert.equal((await select(app, 'orca-pi-a', 'freebuff')).statusCode, 200)

  const owui = '8f9c4f6e-2f1a-4d6b-9e8f-123456789abc'
  await bind(app, owui)
  const response = await turn(app, owui)

  assert.equal(response.statusCode, 429)
  assert.equal((response.json() as { error: { code: string } }).error.code, 'quota_exhausted')
  assert.deepEqual(opened, [displayProfilePath(profileA)], 'aucune rotation pour un chat OWUI')
  await app.close()
})

test('un profil illisible n’est jamais réécrit par un cycle de mesure', async () => {
  writeFileSync(path.join(dataDir, 'profiles.json'), '{cassé', 'utf8')
  // Cycle réel immédiat : la sonde n'ouvre aucune TUI grâce au faux probe.
  const started = buildServer({
    bindingsFile: path.join(dataDir, 'bindings-quota.json'),
    accountsFile,
    workspaceAccountsFile: workspaceFile,
    openSession: async projectDir => new FakeSession(projectDir),
    quotaProbe: async () => ({
      quota: { found: true, remainingHours: 5, totalHours: 12, exhausted: false },
      refusal: null,
    }),
    quotaRefreshMs: 60_000,
    autoQuotaRefresh: true,
  })
  await started.ready()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(readFileSync(path.join(dataDir, 'profiles.json'), 'utf8'), '{cassé')
  await started.close()
})

test('un cycle redemande UNE fois une mesure ambiguë', async () => {
  const calls = new Map<string, number>()
  const started = buildServer({
    bindingsFile: path.join(dataDir, 'bindings-retry.json'),
    accountsFile,
    workspaceAccountsFile: workspaceFile,
    openSession: async projectDir => new FakeSession(projectDir),
    quotaProbe: async ({ profileDir }) => {
      const count = (calls.get(profileDir) ?? 0) + 1
      calls.set(profileDir, count)
      return count === 1
        ? { quota: { found: true, remainingHours: 0, totalHours: 0, exhausted: false }, refusal: null }
        : { quota: { found: true, remainingHours: 5, totalHours: 12, exhausted: false }, refusal: null }
    },
    quotaRefreshMs: 60_000,
    autoQuotaRefresh: true,
  })
  await started.ready()

  interface Written {
    profiles: Array<{ name: string; remainingHours: number | null }>
  }
  let written: Written | null = null
  for (let attempt = 0; attempt < 120 && written === null; attempt += 1) {
    try {
      written = JSON.parse(readFileSync(path.join(dataDir, 'profiles.json'), 'utf8')) as Written
    } catch {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  assert.deepEqual(
    written?.profiles.map(profile => [profile.name, profile.remainingHours]),
    [
      ['freebuff-session', 5],
      ['freebuff', 5],
    ],
    'le second essai remplace la mesure 0/0',
  )
  assert.deepEqual([...calls.values()], [2, 2], 'une seule relance par profil')
  await started.close()
})
