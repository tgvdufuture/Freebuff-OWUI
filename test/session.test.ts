import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FreebuffSession, SessionRefused } from '../src/freebuff/session.ts'

/**
 * Fausse CLI : elle prend la consigne comme la vraie (une ligne, puis Entrée)
 * et écrit son journal — mais elle n'écrit AUCUN message `user` dans le
 * transcript, exactement comme la vraie CLI pendant un tour (mesuré le
 * 2026-10-23 : le message `user` n'arrive qu'à la fin du tour).
 */
const FAKE_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const chatRoot = path.join(profile, 'projects', path.basename(process.cwd()), 'chats')
const line = (entry) => JSON.stringify(entry) + '\n'

// Le dossier de chat est créé AU DEMARRAGE, comme la vraie CLI.
const dir = path.join(chatRoot, new Date().toISOString().replace(/[:.]/g, '-'))
fs.mkdirSync(dir, { recursive: true })
const log = path.join(dir, 'log.jsonl')
fs.writeFileSync(log, line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[chat-runtime] started' }))
// Handle gardé OUVERT comme la vraie CLI : sous Windows, la date de
// modification du fichier reste figée jusqu'au fsync/close.
const handle = fs.openSync(log, 'a')

let buffer = ''
let done = false

function take(prompt) {
  if (done) return
  done = true
  const send = line({
    level: 'INFO',
    timestamp: new Date().toISOString(),
    msg: '[send-message] Sending message with sdk run config',
    // La CLI a reçu une consigne un peu PLUS COURTE que celle écrite (mesuré
    // le 2026-10-23 sur une reprise de fil) : la longueur ne doit pas servir
    // de preuve d'acceptation.
    data: { runConfig: { agent: 'base3-free-catalog', promptLength: Math.max(1, prompt.length - 30) } },
  })
  fs.writeSync(handle, Buffer.from(send))
  // Le transcript n'a que la réponse : pas de message user, donc aucune
  // acceptation possible par le transcript.
  fs.writeFileSync(
    path.join(dir, 'chat-messages.json'),
    JSON.stringify([{ variant: 'ai', isComplete: true, blocks: [{ type: 'text', textType: 'text', content: 'fait' }] }]),
  )
}

// Comme la TUI réelle : mode brut. Sans lui, POSIX transforme Entrée en
// « \n » et la doublure n'accepterait jamais la consigne.
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\r') {
      take(buffer.replace(/\s+/g, ' ').trim())
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse CLI qui PEINT son écran au fur et à mesure, comme la vraie TUI :
 * la réponse s'écrit ligne à ligne toutes les 500 ms, alors que le transcript
 * n'arrive qu'à la fin. C'est ce décalage que le canal « réflexion » exploite.
 */
const PAINTING_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const chatRoot = path.join(profile, 'projects', path.basename(process.cwd()), 'chats')
const dir = path.join(chatRoot, new Date().toISOString().replace(/[:.]/g, '-'))
fs.mkdirSync(dir, { recursive: true })
const log = path.join(dir, 'log.jsonl')
const line = (entry) => JSON.stringify(entry) + '\n'
fs.writeFileSync(log, line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[chat-runtime] started' }))
const handle = fs.openSync(log, 'a')

const paint = (text) => process.stdout.write('\r\n' + text)
let buffer = ''
let done = false

function run(prompt) {
  if (done) return
  done = true
  fs.writeSync(handle, Buffer.from(line({
    level: 'INFO', timestamp: new Date().toISOString(),
    msg: '[send-message] Sending message with sdk run config',
    data: { runConfig: { promptLength: prompt.length } },
  })))

  paint('[09:17]')
  paint('   ' + prompt)
  paint('')
  const stages = [
    '   Premiere ligne de la reponse,',
    '   deuxieme ligne qui la prolonge,',
    '   troisieme ligne pour la fin.',
  ]
  stages.forEach((text, index) => {
    setTimeout(() => {
      paint(text)
      if (index < stages.length - 1) return
      // Le transcript n'arrive qu'APRÈS l'écran, comme la vraie CLI.
      setTimeout(() => {
        fs.writeFileSync(
          path.join(dir, 'chat-messages.json'),
          JSON.stringify([{ variant: 'ai', isComplete: true, blocks: [{ type: 'text', textType: 'text', content: stages.map(s => s.trim()).join(' ') }] }]),
        )
        fs.writeSync(handle, Buffer.from(line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[send-message] Main prompt finished' })))
      }, 800)
    }, 500 * (index + 1))
  })
}

// Comme la TUI réelle : mode brut, sinon POSIX livre Entrée en « \n ».
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\r') {
      run(buffer.replace(/\s+/g, ' ').trim())
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse CLI qui écrit le fichier de session de la vraie : `expiresAt` est la
 * fin de l'heure payée, reprise telle quelle par une CLI relancée.
 */
const LIVE_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const offset = Number(process.env.FAKE_EXPIRES_OFFSET_MS || 1800000)
fs.mkdirSync(profile, { recursive: true })
fs.writeFileSync(
  path.join(profile, 'freebuff-live-' + String(process.pid) + '.json'),
  JSON.stringify({
    instanceId: 'cli:test',
    model: 'm-test',
    tokenKey: 'token-test',
    ownerPid: process.pid,
    expiresAt: Date.now() + offset,
  }),
)
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse CLI qui, comme la vraie, s'arrête sur `Esc` : elle écrit alors son
 * transcript (`isComplete`) et son `Main prompt finished`, puis rend la saisie.
 * Sans `Esc`, ce tour ne se termine pas pendant la durée du test.
 */
const INTERRUPTIBLE_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const chatRoot = path.join(profile, 'projects', path.basename(process.cwd()), 'chats')
const dir = path.join(chatRoot, new Date().toISOString().replace(/[:.]/g, '-'))
fs.mkdirSync(dir, { recursive: true })
const log = path.join(dir, 'log.jsonl')
const line = (entry) => JSON.stringify(entry) + '\n'
fs.writeFileSync(log, line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[chat-runtime] started' }))
const handle = fs.openSync(log, 'a')

let buffer = ''
let started = false

function finish() {
  fs.writeFileSync(
    path.join(dir, 'chat-messages.json'),
    JSON.stringify([{ variant: 'ai', isComplete: true, blocks: [{ type: 'text', textType: 'text', content: 'premiere ligne reponse interrompue' }] }]),
  )
  fs.writeSync(handle, Buffer.from(line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[send-message] Main prompt finished' })))
}

// Comme la TUI réelle : mode brut, sinon Esc resterait dans le tampon de
// ligne en attendant une Entrée.
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\x1b') {
      if (process.env.FAKE_IGNORE_ESC === '1') continue
      if (started) finish()
      continue
    }
    if (char === '\r') {
      if (!started) {
        started = true
        fs.writeSync(handle, Buffer.from(line({
          level: 'INFO', timestamp: new Date().toISOString(),
          msg: '[send-message] Sending message with sdk run config',
          data: { runConfig: { promptLength: buffer.length } },
        })))
        // Ligne vide entre l'écho et la réponse : c'est là que le pont coupe.
        process.stdout.write('\r\n   ' + buffer + '\r\n\r\n')
        process.stdout.write('   premiere ligne de la reponse, encore inachevee\r\n')
      }
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse CLI qui digère un long collage comme la vraie TUI depuis le 23/10 :
 * elle redessine son écran pendant 3 s et PERD tout `Entrée` reçu avant la fin.
 * C'est exactement ce qui rendait un prompt de 7,5 Ko `not_accepted` : écrit,
 * soumis 900 ms plus tard, jamais envoyé — même en réécrivant la consigne.
 */
const INGESTING_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const chatRoot = path.join(profile, 'projects', path.basename(process.cwd()), 'chats')
const line = (entry) => JSON.stringify(entry) + '\n'
const dir = path.join(chatRoot, new Date().toISOString().replace(/[:.]/g, '-'))
fs.mkdirSync(dir, { recursive: true })
const log = path.join(dir, 'log.jsonl')
fs.writeFileSync(log, line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[chat-runtime] started' }))
const handle = fs.openSync(log, 'a')

// Comme la vraie TUI : chaque octet arrive tel quel, Entrée comprise.
process.stdin.setRawMode(true)

let buffer = ''
let ingestUntil = 0
let pump = null
let done = false

function touch() {
  ingestUntil = Date.now() + 3000
  if (pump !== null) return
  pump = setInterval(() => {
    if (Date.now() > ingestUntil) { clearInterval(pump); pump = null; return }
    process.stdout.write('digestion ' + buffer.slice(-8) + '\r\n')
  }, 150)
}

function send(prompt) {
  if (done) return
  done = true
  fs.writeSync(handle, Buffer.from(line({
    level: 'INFO', timestamp: new Date().toISOString(),
    msg: '[send-message] Sending message with sdk run config',
    data: { runConfig: { promptLength: prompt.length } },
  })))
  fs.writeFileSync(
    path.join(dir, 'chat-messages.json'),
    JSON.stringify([{ variant: 'ai', isComplete: true, blocks: [{ type: 'text', textType: 'text', content: 'fait' }] }]),
  )
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.replace(/\r/g, '') !== '') touch()
  for (const char of chunk) {
    if (char === '\r') {
      // Entrée perdue : la TUI n'a pas fini de digérer la consigne.
      if (Date.now() < ingestUntil) continue
      send(buffer.replace(/\s+/g, ' ').trim())
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse CLI dont le COMPTE est à 0 h mais dont l'HEURE de session court
 * encore : une session déjà payée reste utilisable même quand le bandeau du
 * compte ne montre plus rien.
 */
const RUNNING_HOUR_CLI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const profile = process.env.FREEBUFF_CONFIG_DIR
const chatRoot = path.join(profile, 'projects', path.basename(process.cwd()), 'chats')
const line = (entry) => JSON.stringify(entry) + '\n'

setTimeout(() => {
  process.stdout.write('\r\n10/17 • max · Chat: New chat0/12 hours remaining\r\n╯ 42m left\r\n')
}, 100)

const dir = path.join(chatRoot, new Date().toISOString().replace(/[:.]/g, '-'))
fs.mkdirSync(dir, { recursive: true })
const log = path.join(dir, 'log.jsonl')
fs.writeFileSync(log, line({ level: 'INFO', timestamp: new Date().toISOString(), msg: '[chat-runtime] started' }))
const handle = fs.openSync(log, 'a')

let buffer = ''
let done = false

function take(prompt) {
  if (done) return
  done = true
  fs.writeSync(handle, Buffer.from(line({
    level: 'INFO', timestamp: new Date().toISOString(),
    msg: '[send-message] Sending message with sdk run config',
    data: { runConfig: { promptLength: prompt.length } },
  })))
  fs.writeFileSync(
    path.join(dir, 'chat-messages.json'),
    JSON.stringify([{ variant: 'ai', isComplete: true, blocks: [{ type: 'text', textType: 'text', content: 'fait' }] }]),
  )
}

// Comme la TUI réelle : mode brut, sinon POSIX livre Entrée en « \n ».
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const char of chunk) {
    if (char === '\r') {
      take(buffer.replace(/\s+/g, ' ').trim())
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/**
 * Fausse TUI récente : le bandeau d'accueil n'a plus de quota, et le pied
 * « hours daily » n'apparaît qu'après avoir fait défiler `/model` à la molette.
 * C'est exactement le parcours de `/quota` depuis la refonte de la CLI.
 */
const SCROLLING_CLI = String.raw`
const initial = 'DeepSeek V4.1 Flash Fast • max · /model to change · Chat: New chat\r\n'
const panel = '↑↓ choose model · Tab reasoning · Enter select · Esc cancel\r\nPREMIUM\r\n'
const footer = 'FREE · 9/21 hours daily · resets in 3h 21m\r\n'
process.stdout.write(initial)
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
let buffer = ''
let wheels = 0
process.stdin.on('data', (chunk) => {
  // La molette SGR arrive par lots de deux : trois événements suffisent.
  if (chunk.includes('\x1b[<65;')) {
    wheels += 1
    if (wheels === 3) process.stdout.write(footer)
    return
  }
  for (const char of chunk) {
    if (char === '\r') {
      if (buffer.trim() === '/model') process.stdout.write(panel)
      buffer = ''
    } else {
      buffer += char
    }
  }
})
process.stdin.resume()
setInterval(() => {}, 1_000)
`

/** Fausse CLI à 0 h SANS heure en cours : aucun tour ne peut démarrer. */
const EXHAUSTED_CLI = String.raw`
setTimeout(() => {
  process.stdout.write('\r\n0/12 hours remaining\r\n╯ 0m left\r\n')
}, 100)
setInterval(() => {}, 1_000)
`

const root = mkdtempSync(path.join(os.tmpdir(), 'fb-session-'))
const bin = path.join(root, 'fausse-cli.cjs')
writeFileSync(bin, FAKE_CLI, 'utf8')
const ingestingBin = path.join(root, 'fausse-cli-digestion.cjs')
writeFileSync(ingestingBin, INGESTING_CLI, 'utf8')
const paintingBin = path.join(root, 'fausse-cli-peinture.cjs')
writeFileSync(paintingBin, PAINTING_CLI, 'utf8')
const runningHourBin = path.join(root, 'fausse-cli-heure-en-cours.cjs')
writeFileSync(runningHourBin, RUNNING_HOUR_CLI, 'utf8')
const exhaustedBin = path.join(root, 'fausse-cli-quota-epuise.cjs')
writeFileSync(exhaustedBin, EXHAUSTED_CLI, 'utf8')
const scrollingBin = path.join(root, 'fausse-cli-scroll.cjs')
writeFileSync(scrollingBin, SCROLLING_CLI, 'utf8')
const interruptibleBin = path.join(root, 'fausse-cli-interruptible.cjs')
writeFileSync(interruptibleBin, INTERRUPTIBLE_CLI, 'utf8')
const liveBin = path.join(root, 'fausse-cli-session-vivante.cjs')
writeFileSync(liveBin, LIVE_CLI, 'utf8')

test('l’écran alimente un flux fin, avant que le transcript ne reçoive quoi que ce soit', async () => {
  const projectDir = path.join(root, 'projet-peinture')
  const session = await FreebuffSession.start({
    projectDir,
    profileDir: path.join(root, 'profil-peinture'),
    bin: process.execPath,
    args: [paintingBin],
    bootMs: 1_500,
  })

  const live: string[] = []
  try {
    const result = await session.send(
      'ecris trois lignes de reponse',
      () => {},
      text => live.push(text),
    )

    assert.equal(result.finish, 'ok')
    // La réponse arrive en PLUSIEURS morceaux : une image d'écran ne suffit pas.
    assert.ok(live.length >= 3, `trop peu de morceaux (${String(live.length)}) : pas de flux fin`)
    // La dernière ligne est INCLUSE : le texte avance pendant qu'elle s'écrit,
    // au lieu d'attendre la ligne suivante.
    assert.equal(
      live.join(''),
      'Premiere ligne de la reponse, deuxieme ligne qui la prolonge, troisieme ligne pour la fin.',
    )
  } finally {
    session.stop()
  }
})

test('un long prompt est soumis après que la TUI a fini de le digérer', async () => {
  const projectDir = path.join(root, 'projet-digestion')
  const session = await FreebuffSession.start({
    projectDir,
    profileDir: path.join(root, 'profil-digestion'),
    bin: process.execPath,
    args: [ingestingBin],
    bootMs: 1_500,
  })

  try {
    // 7,5 Ko : la taille d'une reprise de fil, celle des tours perdus du 23/10.
    const prompt = `Contexte de la conversation précédente. ${'mot '.repeat(1_500)}`
    const result = await session.send(prompt, () => {})

    // Un `Entrée` envoyé pendant la digestion est perdu ; l'ancien envoi (900 ms
    // puis réécriture à 20 s) n'était donc jamais accepté.
    assert.equal(result.finish, 'ok')
  } finally {
    session.stop()
  }
})

test('un compte à 0 h n’empêche pas un tour dans l’heure déjà payée', async () => {
  const projectDir = path.join(root, 'projet-heure-en-cours')
  // L'ancien classement refusait la session au démarrage (0/12), donc tous les
  // messages des 42 min restantes.
  const session = await FreebuffSession.start({
    projectDir,
    profileDir: path.join(root, 'profil-heure-en-cours'),
    bin: process.execPath,
    args: [runningHourBin],
    bootMs: 1_500,
  })

  try {
    const result = await session.send('un message dans l’heure en cours', () => {})
    assert.equal(result.finish, 'ok')
  } finally {
    session.stop()
  }
})

test('la relecture du quota scrolle /model jusqu’au pied « hours daily »', async () => {
  const projectDir = path.join(root, 'projet-scroll')
  const session = await FreebuffSession.start({
    projectDir,
    profileDir: path.join(root, 'profil-scroll'),
    bin: process.execPath,
    args: [scrollingBin],
    bootMs: 1_500,
  })

  try {
    const quota = await session.refreshQuota()
    assert.equal(quota?.remainingHours, 9)
    assert.equal(quota?.totalHours, 21)
  } finally {
    session.stop()
  }
})

test('un compte à 0 h sans heure en cours refuse toujours la session', async () => {
  await assert.rejects(
    () =>
      FreebuffSession.start({
        projectDir: path.join(root, 'projet-quota-epuise'),
        profileDir: path.join(root, 'profil-quota-epuise'),
        bin: process.execPath,
        args: [exhaustedBin],
        bootMs: 1_500,
      }),
    (error: unknown) => error instanceof SessionRefused && error.code === 'quota_exhausted',
  )
})

test('un prompt est accepté sur le journal de la CLI, sans message `user`', async () => {
  const projectDir = path.join(root, 'projet')
  const session = await FreebuffSession.start({
    projectDir,
    profileDir: path.join(root, 'profil'),
    bin: process.execPath,
    args: [bin],
    bootMs: 1_500,
  })

  try {
    const prompt = `une consigne de test ${'x'.repeat(400)}`
    const result = await session.send(prompt, () => {})

    // L'ancien critère (message `user` dans le transcript) n'aurait jamais vu
    // l'acceptation et aurait rendu `not_accepted` après deux écritures.
    assert.equal(result.finish, 'ok')
    assert.notEqual(session.chatRef, null)
  } finally {
    session.stop()
  }
})

test('l’heure en cours se lit dans le fichier de session de la CLI', async () => {
  const session = await FreebuffSession.start({
    projectDir: path.join(root, 'projet-heure-session'),
    profileDir: path.join(root, 'profil-heure-session'),
    bin: process.execPath,
    args: [liveBin],
    bootMs: 1_500,
  })

  try {
    const left = session.sessionLeft
    assert.ok(left !== null, 'la session doit exposer la fin de son heure')
    assert.ok(left.minutes > 25 && left.minutes <= 30, `minutes inattendues : ${String(left.minutes)}`)
    assert.equal(left.totalMinutes, 60)
  } finally {
    session.stop()
  }
})

test('une heure déjà finie rend zéro minute, jamais un négatif', async () => {
  process.env.FAKE_EXPIRES_OFFSET_MS = '-60000'
  try {
    const session = await FreebuffSession.start({
      projectDir: path.join(root, 'projet-heure-finie'),
      profileDir: path.join(root, 'profil-heure-finie'),
      bin: process.execPath,
      args: [liveBin],
      bootMs: 1_500,
    })

    try {
      assert.equal(session.sessionLeft?.minutes, 0)
    } finally {
      session.stop()
    }
  } finally {
    delete process.env.FAKE_EXPIRES_OFFSET_MS
  }
})

test('une interruption douce rend le tour `stopped` et laisse la CLI vivante', async () => {
  const session = await FreebuffSession.start({
    projectDir: path.join(root, 'projet-interruption'),
    profileDir: path.join(root, 'profil-interruption'),
    bin: process.execPath,
    args: [interruptibleBin],
    bootMs: 1_500,
  })

  try {
    let interrupted = false
    const result = await session.send(
      'ecris une reponse interrompue',
      () => {},
      () => {
        if (interrupted) return
        interrupted = true
        session.interrupt()
      },
    )

    assert.equal(result.finish, 'stopped')
    assert.equal(session.alive, true, 'la CLI reste utilisable pour le message suivant')
  } finally {
    session.stop()
  }
})

test('une CLI qui ignore `Esc` est tuée au lieu de travailler en fond', async () => {
  process.env.FAKE_IGNORE_ESC = '1'
  try {
    const session = await FreebuffSession.start({
      projectDir: path.join(root, 'projet-esc-ignore'),
      profileDir: path.join(root, 'profil-esc-ignore'),
      bin: process.execPath,
      args: [interruptibleBin],
      bootMs: 1_500,
      interruptGraceMs: 400,
    })

    try {
      let interrupted = false
      const result = await session.send(
        'ecris une reponse qui ne s’arretera pas',
        () => {},
        () => {
          if (interrupted) return
          interrupted = true
          session.interrupt()
        },
      )

      assert.equal(result.finish, 'stopped')
      assert.equal(session.alive, false, 'rien ne doit continuer en arrière-plan')
    } finally {
      session.stop()
    }
  } finally {
    delete process.env.FAKE_IGNORE_ESC
  }
})
