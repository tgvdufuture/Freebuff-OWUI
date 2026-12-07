/**
 * Images jointes à un message de l'utilisateur.
 *
 * Pi envoie les images en contenu riche OpenAI (`image_url` + data URL base64)
 * dès que le modèle est déclaré avec `input: ["text", "image"]`. Le pont, lui,
 * ne peut pas les injecter dans la TUI Freebuff : il les écrit donc dans le
 * projet et les nomme dans la consigne. L'outil `read` de la CLI affiche les
 * images (PNG, JPEG, GIF, WebP) — l'agent les voit vraiment.
 *
 * Aucun téléchargement : seules les data URLs base64 sont acceptées. Une URL
 * `http(s)` serait une requête réseau déclenchée par un message, ce que le
 * pont ne fait pas.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Dossier créé dans le projet pour les images reçues. */
export const IMAGES_DIR = '.freebuff-images'

/** Assez pour une capture d'écran ; au-delà, ce n'est plus une jointure de chat. */
const MAX_IMAGES = 8

/** Base64 : ~9 Mo décodés. Pi redimensionne déjà bien en dessous par défaut. */
const MAX_DATA_CHARS = 12_000_000

export interface ImageAttachment {
  mediaType: string
  /** Base64, sans préfixe data:. */
  data: string
}

export interface SavedImage {
  path: string
  name: string
  mediaType: string
}

const EXTENSIONS = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
])

function mediaTypeOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return EXTENSIONS.has(normalized) ? normalized : null
}

function fromDataUrl(url: string): ImageAttachment | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url.trim())
  if (match === null) return null
  const mediaType = mediaTypeOf(match[1])
  const data = (match[2] ?? '').replace(/\s+/g, '')
  if (mediaType === null || data === '') return null
  return { mediaType, data }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/**
 * Les images d'un contenu de message, dans l'ordre.
 *
 * Supporte le format OpenAI (`image_url`), le format « input_image » et le
 * format interne de Pi (`image` + `data` + `mimeType`). Tout ce qui n'est pas
 * une data URL valide est ignoré — jamais deviné ni récupéré sur le réseau.
 */
export function imagesOf(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return []
  const images: ImageAttachment[] = []

  for (const part of content) {
    if (images.length >= MAX_IMAGES) break
    const record = recordOf(part)
    if (record === null) continue

    let image: ImageAttachment | null = null
    if (record.type === 'image_url' || record.type === 'input_image') {
      const raw = record.image_url
      const url =
        typeof raw === 'string'
          ? raw
          : typeof recordOf(raw)?.url === 'string'
            ? (recordOf(raw)?.url as string)
            : null
      if (url !== null) image = fromDataUrl(url)
    } else if (record.type === 'image') {
      const mediaType = mediaTypeOf(record.mimeType)
      if (mediaType !== null && typeof record.data === 'string') {
        const data = record.data.replace(/\s+/g, '')
        if (data !== '') image = { mediaType, data }
      }
    }

    if (image !== null && image.data.length <= MAX_DATA_CHARS) images.push(image)
  }

  return images
}

function slug(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'chat' : cleaned.slice(-48)
}

/**
 * Écrit les images dans `<projet>/.freebuff-images/`.
 *
 * Le nom porte le hash du contenu : renvoyer la même image (régénération,
 * rejeu) réécrit le même fichier au lieu d'accumuler les copies.
 */
export function saveImages(projectDir: string, chatId: string, images: ImageAttachment[]): SavedImage[] {
  if (images.length === 0) return []
  const directory = path.join(projectDir, IMAGES_DIR)
  fs.mkdirSync(directory, { recursive: true })

  const prefix = slug(chatId)
  return images.map((image, index) => {
    const hash = crypto.createHash('sha256').update(image.data).digest('hex').slice(0, 10)
    const extension = EXTENSIONS.get(image.mediaType) ?? 'png'
    const name = `${prefix}-${String(index + 1)}-${hash}.${extension}`
    const file = path.join(directory, name)
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'))
    return { path: file, name, mediaType: image.mediaType }
  })
}

/**
 * Consigne + note qui nomme les fichiers.
 *
 * La note est en français, comme le reste du pont : c'est le prompt lu par
 * l'agent Freebuff, pas une réponse à l'utilisateur.
 */
export function promptWithImages(prompt: string, images: SavedImage[]): string {
  if (images.length === 0) return prompt
  const files = images.map(image => `- ${image.path}`).join('\n')
  const heading =
    images.length === 1
      ? "[Image jointe par l'utilisateur — ouvre-la avec l'outil read (il affiche les images) avant de répondre.]"
      : "[Images jointes par l'utilisateur — ouvre-les avec l'outil read (il affiche les images) avant de répondre.]"
  return `${prompt}\n\n${heading}\n${files}`
}

/** Texte de repli quand le message ne contient qu'une image. */
export function imageOnlyPrompt(images: ImageAttachment[]): string {
  return images.length === 0 ? '' : 'Regarde l’image jointe.'
}
