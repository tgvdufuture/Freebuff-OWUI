import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AccountStore,
  accountRecord,
  displayProfilePath,
  isPiChatId,
  workspaceKey,
} from '../src/freebuff/accounts.ts'

const tempFile = (): string => path.join(mkdtempSync(path.join(os.tmpdir(), 'fb-accounts-')), 'accounts.json')

/** Un chemin « D:/… » n'a de sens que sous Windows ; ailleurs, on reste POSIX. */
const PROFILE = process.platform === 'win32' ? 'D:/profils/freebuff' : '/tmp/profils/freebuff'

test('un fichier de comptes n’est créé qu’à la première écriture, en JSON lisible', () => {
  const file = tempFile()
  const store = new AccountStore(file)
  assert.equal(existsSync(file), false)

  store.set('orca-pi-1', accountRecord(PROFILE, 'manual', 42))

  assert.equal(existsSync(file), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    'orca-pi-1': {
      profilePath: PROFILE,
      profileName: 'freebuff',
      updatedAt: 42,
      source: 'manual',
    },
  })
})

test('un redémarrage relit les pins et les applique', () => {
  const file = tempFile()
  new AccountStore(file).set('orca-pi-1', accountRecord(PROFILE, 'auto', 7))

  const reloaded = new AccountStore(file)

  assert.equal(reloaded.get('orca-pi-1')?.profileName, 'freebuff')
  assert.equal(reloaded.get('orca-pi-1')?.source, 'auto')
  assert.equal(reloaded.readError, null)
})

test('un fichier illisible n’est jamais réécrit', () => {
  const file = tempFile()
  writeFileSync(file, '{pas du json', 'utf8')
  const store = new AccountStore(file)

  assert.notEqual(store.readError, null)
  assert.throws(() => store.set('orca-pi-1', accountRecord('D:/profils/freebuff', 'manual')), /illisible/)
  assert.equal(readFileSync(file, 'utf8'), '{pas du json')
})

test('une entrée invalide est ignorée sans rendre le fichier entier illisible', () => {
  const file = tempFile()
  writeFileSync(
    file,
    JSON.stringify({
      bon: accountRecord('D:/profils/freebuff', 'manual', 1),
      mauvais: { profilePath: '', profileName: 'x', updatedAt: 1, source: 'manual' },
    }),
    'utf8',
  )

  const store = new AccountStore(file)

  assert.equal(store.readError, null)
  assert.equal(store.count(), 1)
  assert.equal(store.get('bon')?.profileName, 'freebuff')
  assert.equal(store.get('mauvais'), null)
})

test('la clé workspace normalise les séparateurs et la casse Windows', () => {
  const first = workspaceKey('D:/Code/Bot')
  const second = workspaceKey('D:\\code\\bot\\')

  if (process.platform === 'win32') {
    assert.equal(first, 'd:/code/bot')
    assert.equal(second, first, 'même workspace malgré les séparateurs et la casse')
  } else {
    assert.equal(first, displayProfilePath('D:/Code/Bot'))
  }
})

test('seuls les chats orca-pi- sont des chats Pi', () => {
  assert.equal(isPiChatId('orca-pi-abc'), true)
  assert.equal(isPiChatId('4f6c2b6e-6f2e-4d6e-9d6e-123456789abc'), false)
  assert.equal(isPiChatId('orca-pi'), false)
})
