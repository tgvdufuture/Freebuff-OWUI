/**
 * Mémoire de conversation d'un chat, sur disque.
 *
 * Une CLI Freebuff neuve (redémarrage du pont, bascule de compte, session
 * morte, modification du pont) ne connaît pas le fil. Le client en renvoie
 * parfois tout l'historique, parfois seulement le dernier message — et après
 * une bascule de compte, la conversation CLI n'existe même plus dans le profil.
 *
 * On garde donc ici les tours réellement traités par le pont : consigne de
 * l'utilisateur (avec les chemins de ses images) et réponse visible de
 * l'agent. À la naissance d'une CLI, ce fichier est rejoué dans la consigne.
 *
 * Le fichier est propre à un chat, pas à un compte : il survit aux bascules et
 * aux redémarrages. Il reste local (`data/chat-context/`), jamais envoyé
 * ailleurs.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ENTRY_CHARS, REPLAY_ASK, REPLAY_CLOSE, REPLAY_HEADER, REPLAY_OPEN } from './replay.ts'

export interface ArchivedTurn {
  role: 'user' | 'assistant'
  text: string
  /** Images réellement écrites pour ce tour (chemins absolus). */
  images?: string[]
}

/** Assez pour une conversation de bot ; au-delà, on oublie les plus vieux. */
const MAX_TURNS = 40

/** Un tour borné : une réponse de 50 Ko ne doit pas remplir le disque. */
const MAX_TURN_CHARS = 6_000

/** Plafond du fichier, tout compris. */
const MAX_FILE_CHARS = 200_000

/**
 * Réponse telle qu'elle doit être rejouée : sans les blocs `<details>` (le
 * travail et la réflexion) ni l'indicateur d'attente. On garde la réponse
 * visible, c'est elle qui porte le fil.
 */
/** Retire les blocs `<details>` (imbriqués ou non) et garde le texte autour. */
function withoutDetails(text: string): string {
  const tags = [...text.matchAll(/<\/?details>/gi)]
  if (tags.length === 0) return text

  let kept = ''
  let last = 0
  let depth = 0
  for (const tag of tags) {
    if (depth === 0) kept += text.slice(last, tag.index)
    depth += tag[0].toLowerCase().startsWith('</') ? -1 : 1
    if (depth < 0) depth = 0
    last = tag.index + tag[0].length
  }
  if (depth === 0) kept += text.slice(last)
  return kept
}

export function visibleAnswer(text: string): string {
  return withoutDetails(text)
    .replace(/<\/?summary>/gi, ' ')
    .replace(/_⏳? ?Tour en cours[^_]*_\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text: string, max: number): string {
  const visible = visibleAnswer(text)
  return visible.length <= max ? visible : `${visible.slice(0, Math.max(0, max - 1))}…`
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function imagesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

function turnsOf(value: unknown): ArchivedTurn[] | null {
  if (!Array.isArray(value)) return null
  const turns: ArchivedTurn[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (record.role !== 'user' && record.role !== 'assistant') continue
    const text = textOf(record.text)
    if (text === '') continue
    const images = imagesOf(record.images)
    turns.push(images.length > 0 ? { role: record.role, text, images } : { role: record.role, text })
  }
  return turns
}

/** Nom de fichier stable, sans caractère interdit par Windows. */
function fileName(chatId: string): string {
  const base = chatId.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(-48) || 'chat'
  const hash = crypto.createHash('sha1').update(chatId).digest('hex').slice(0, 8)
  return `${base}-${hash}.json`
}

export class ChatArchive {
  private readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  private file(chatId: string): string {
    return path.join(this.directory, fileName(chatId))
  }

  /** Les tours connus, du plus ancien au plus récent. Fichier illisible = vide. */
  turns(chatId: string): ArchivedTurn[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(chatId), 'utf8')) as { turns?: unknown }
      return turnsOf(raw.turns) ?? []
    } catch {
      return []
    }
  }

  /**
   * Ajoute des tours et réécrit le fichier d'un bloc.
   *
   * Écriture atomique (temporaire + renommage) : un arrêt au milieu ne laisse
   * jamais un JSON tronqué, qui ferait perdre tout le fil au redémarrage.
   */
  append(chatId: string, turns: ArchivedTurn[]): void {
    const incoming = turns.filter(turn => turn.text.trim() !== '')
    if (incoming.length === 0) return

    const merged = [...this.turns(chatId), ...incoming]
      .map(turn => {
        const text = clip(turn.text, MAX_TURN_CHARS)
        return turn.images !== undefined && turn.images.length > 0
          ? { role: turn.role, text, images: turn.images }
          : { role: turn.role, text }
      })
      .filter(turn => turn.text !== '')
      .slice(-MAX_TURNS)

    let total = merged.reduce((sum, turn) => sum + turn.text.length, 0)
    while (merged.length > 1 && total > MAX_FILE_CHARS) {
      const dropped = merged.shift()
      total -= dropped?.text.length ?? 0
    }

    fs.mkdirSync(this.directory, { recursive: true })
    const file = this.file(chatId)
    const temporary = `${file}.${String(process.pid)}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, chatId, updatedAt: Date.now(), turns: merged }), 'utf8')
    fs.renameSync(temporary, file)
  }
}

/**
 * Contexte rejoué dans une CLI neuve, ou `null` s'il n'y a rien à rejouer.
 *
 * Même contrat que `promptWithContext` : les tours les plus récents d'abord,
 * la consigne finale intacte, et un plafond vérifié sur le prompt complet.
 * Les chemins d'images sont rejoués avec leur tour : la nouvelle CLI peut
 * rouvrir les fichiers et revoir ce que l'ancienne avait vu.
 */
export function contextFromArchive(
  prompt: string,
  turns: ArchivedTurn[],
  maxChars: number,
): string | null {
  if (turns.length === 0) return null

  const assemble = (lines: string[], omitted: number): string => {
    const note = omitted > 0 ? `${String(omitted)} message(s) plus ancien(s) omis. ` : ''
    return [REPLAY_HEADER, note + REPLAY_OPEN, lines.join('\n'), REPLAY_CLOSE, `${REPLAY_ASK} ${prompt}`].join('\n')
  }

  const lines: string[] = []
  let omitted = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i] as ArchivedTurn
    const label = turn.role === 'user' ? 'Utilisateur' : 'Agent'
    const block = [`${label} : ${clip(turn.text, ENTRY_CHARS)}`]
    if (turn.images !== undefined && turn.images.length > 0) {
      block.push(`Images jointes : ${turn.images.join(', ')}`)
    }
    if (assemble([...block, ...lines], i + 1).length > maxChars) {
      omitted = i + 1
      break
    }
    lines.unshift(...block)
  }
  if (lines.length === 0) return null
  return assemble(lines, omitted)
}
