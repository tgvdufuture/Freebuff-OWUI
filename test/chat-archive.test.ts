import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  ChatArchive,
  contextFromArchive,
  visibleAnswer,
  type ArchivedTurn,
} from '../src/freebuff/chat-archive.ts'
import { REPLAY_HEADER } from '../src/freebuff/replay.ts'

/**
 * Une CLI neuve (redémarrage du pont, bascule de compte, modification) ne
 * connaît pas le fil. La mémoire de chat doit le lui rejouer depuis un fichier,
 * y compris les images que l'ancienne session avait vues.
 */

const archive = () => new ChatArchive(mkdtempSync(path.join(os.tmpdir(), 'fb-chat-archive-')))

test('un tour écrit se relit à l’identique', () => {
  const store = archive()
  store.append('chat-1', [
    { role: 'user', text: 'Salut, je suis Timothée.' },
    { role: 'assistant', text: 'Enchanté.' },
  ])

  assert.deepEqual(store.turns('chat-1'), [
    { role: 'user', text: 'Salut, je suis Timothée.' },
    { role: 'assistant', text: 'Enchanté.' },
  ])
})

test('la réponse archivée garde le visible, pas le travail replié', () => {
  const answer = [
    '_Tour en cours — Freebuff travaille…_',
    '',
    '<details>',
    '<summary>🧠 réflexion interne</summary>',
    'du bruit',
    '</details>',
    '',
    'Voici la vraie réponse.',
  ].join('\n')

  assert.equal(visibleAnswer(answer), 'Voici la vraie réponse.')
})

test('un ancien indicateur d’activité (avec sablier) reste filtré', () => {
  // Les archives écrites avant le retrait des emojis gardent la ligne d'origine.
  assert.equal(visibleAnswer('_⏳ Tour en cours — Freebuff travaille…_\n\nRéponse.'), 'Réponse.')
})

test('les blocs de travail imbriqués ne laissent que la réponse', () => {
  const answer = '<details>bloc externe <details>bloc interne</details> suite</details>Réponse finale.'

  assert.equal(visibleAnswer(answer), 'Réponse finale.')
})

test('les chemins d’images sont archivés avec leur tour', () => {
  const store = archive()
  store.append('chat-image', [
    {
      role: 'user',
      text: 'Regarde ça.',
      images: ['C:/projet/.freebuff-images/photo.png'],
    },
    { role: 'assistant', text: 'C’est un carré rouge.' },
  ])

  assert.deepEqual(store.turns('chat-image')[0]?.images, ['C:/projet/.freebuff-images/photo.png'])
})

test('le contexte rejoué contient les tours, les images et la consigne finale', () => {
  const turns: ArchivedTurn[] = [
    { role: 'user', text: 'Je m’appelle Timothée.' },
    { role: 'assistant', text: 'Bien noté.' },
    { role: 'user', text: 'Regarde l’image.', images: ['C:/p/.freebuff-images/a.png'] },
    { role: 'assistant', text: 'C’est un carré bleu.' },
  ]

  const prompt = contextFromArchive('Et maintenant ?', turns, 8000)

  assert.ok(prompt !== null)
  assert.ok(prompt.includes(REPLAY_HEADER))
  assert.match(prompt, /Utilisateur : Je m’appelle Timothée\./)
  assert.match(prompt, /Agent : Bien noté\./)
  assert.match(prompt, /Images jointes : C:\/p\/\.freebuff-images\/a\.png/)
  assert.ok(prompt.endsWith('Consigne à traiter maintenant : Et maintenant ?'))
})

test('sans tour archivé, aucun contexte n’est inventé', () => {
  assert.equal(contextFromArchive('salut', [], 8000), null)
})

test('le budget coupe les plus anciens, jamais la consigne finale', () => {
  const turns: ArchivedTurn[] = []
  for (let i = 0; i < 30; i++) {
    turns.push({ role: 'user', text: `message ${String(i)}` })
    turns.push({ role: 'assistant', text: `réponse ${String(i)}` })
  }

  const prompt = contextFromArchive('termine', turns, 500)

  assert.ok(prompt !== null)
  assert.ok(prompt.length <= 500)
  assert.ok(prompt.endsWith('Consigne à traiter maintenant : termine'))
  assert.match(prompt, /message\(s\) plus ancien\(s\) omis\./)
})

test('un fichier corrompu est lu comme une conversation vide', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'fb-chat-archive-'))
  const store = new ChatArchive(directory)
  store.append('chat-ko', [{ role: 'user', text: 'avant' }])
  const file = path.join(directory, readdirSync(directory)[0] as string)
  writeFileSync(file, '{ tronqué', 'utf8')

  assert.deepEqual(store.turns('chat-ko'), [])
  assert.doesNotThrow(() => store.append('chat-ko', [{ role: 'assistant', text: 'après' }]))
  assert.deepEqual(store.turns('chat-ko'), [{ role: 'assistant', text: 'après' }])
})

test('le fichier écrit est un JSON lisible, sans temporaire restant', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'fb-chat-archive-'))
  const store = new ChatArchive(directory)
  store.append('chat-json', [{ role: 'user', text: 'bonjour' }])

  const files = readdirSync(directory)
  assert.equal(files.length, 1, `un seul fichier attendu : ${files.join(', ')}`)
  assert.match(files[0] as string, /\.json$/)
  const file = path.join(directory, files[0] as string)
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { turns: ArchivedTurn[] }
  assert.deepEqual(parsed.turns, [{ role: 'user', text: 'bonjour' }])
})
