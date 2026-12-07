import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  IMAGES_DIR,
  imageOnlyPrompt,
  imagesOf,
  promptWithImages,
  saveImages,
} from '../src/freebuff/attachments.ts'

/**
 * Pi n'envoie les images que si le modèle est déclaré `input: ["text","image"]`.
 * Une fois arrivées au pont, elles ne peuvent pas entrer dans la TUI : le pont
 * les écrit dans le projet et les nomme dans la consigne. L'outil `read` de la
 * CLI affiche alors l'image à l'agent.
 *
 * Ces tests fixent ce contrat : les formats acceptés, les octets écrits, et la
 * note qui accompagne la consigne.
 */

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const DATA_URL = `data:image/png;base64,${PNG}`

test('une image_url OpenAI en data URL est extraite', () => {
  const images = imagesOf([{ type: 'image_url', image_url: { url: DATA_URL } }])

  assert.deepEqual(images, [{ mediaType: 'image/png', data: PNG }])
})

test('une image_url en chaîne est extraite', () => {
  const images = imagesOf([{ type: 'image_url', image_url: DATA_URL }])

  assert.deepEqual(images, [{ mediaType: 'image/png', data: PNG }])
})

test('un contenu image interne à Pi est extrait', () => {
  const images = imagesOf([{ type: 'image', data: PNG, mimeType: 'image/png' }])

  assert.deepEqual(images, [{ mediaType: 'image/png', data: PNG }])
})

test('une URL http n’est jamais téléchargée ni acceptée', () => {
  const images = imagesOf([
    { type: 'image_url', image_url: { url: 'https://example.com/photo.png' } },
  ])

  assert.deepEqual(images, [])
})

test('un format non supporté est ignoré, sans faire échouer le reste', () => {
  const images = imagesOf([
    { type: 'image_url', image_url: { url: 'data:image/bmp;base64,AAAA' } },
    { type: 'image_url', image_url: { url: DATA_URL } },
    { type: 'text', text: 'regarde' },
  ])

  assert.deepEqual(images, [{ mediaType: 'image/png', data: PNG }])
})

test('les images sont écrites dans le projet, octet pour octet', () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'fb-images-'))
  const saved = saveImages(project, 'orca-pi-01a245d7', imagesOf([
    { type: 'image_url', image_url: { url: DATA_URL } },
  ]))

  assert.equal(saved.length, 1)
  const file = saved[0]?.path ?? ''
  assert.ok(file.startsWith(path.join(project, IMAGES_DIR)), `hors du projet : ${file}`)
  assert.ok(existsSync(file), 'le fichier doit exister')
  assert.deepEqual(readFileSync(file), Buffer.from(PNG, 'base64'))
})

test('la même image réécrit le même fichier (pas de doublon)', () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'fb-images-'))
  const first = saveImages(project, 'chat', imagesOf([{ type: 'image_url', image_url: { url: DATA_URL } }]))
  const second = saveImages(project, 'chat', imagesOf([{ type: 'image_url', image_url: { url: DATA_URL } }]))

  assert.equal(first[0]?.path, second[0]?.path)
})

test('la consigne nomme les fichiers joints', () => {
  const prompt = promptWithImages('Que vois-tu ?', [
    { path: 'C:/projet/.freebuff-images/a.png', name: 'a.png', mediaType: 'image/png' },
  ])

  assert.match(prompt, /Que vois-tu \?/)
  assert.match(prompt, /outil read/)
  assert.match(prompt, /C:\/projet\/\.freebuff-images\/a\.png/)
})

test('sans image, la consigne reste intacte', () => {
  assert.equal(promptWithImages('salut', []), 'salut')
})

test('un message fait uniquement d’une image a quand même une consigne', () => {
  assert.equal(imageOnlyPrompt([]), '')
  assert.notEqual(imageOnlyPrompt([{ mediaType: 'image/png', data: PNG }]), '')
})
