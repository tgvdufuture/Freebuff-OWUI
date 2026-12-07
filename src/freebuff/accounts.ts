/**
 * Comptes Freebuff par chat et par workspace.
 *
 * Un chat Pi (`orca-pi-…`) peut choisir un compte différent de `currentProfile`.
 * Le pont retient deux choses :
 *
 * - le pin du CHAT (`chat-accounts.json`) : le compte de cette conversation ;
 * - le défaut du WORKSPACE (`workspace-accounts.json`) : le compte des prochains
 *   chats du même dossier — un bot Orca est un dossier.
 *
 * Le défaut de workspace ne s'applique QU'AUX chats Pi : un chat OpenWebUI lié
 * au même dossier doit garder le compte global, sinon une bascule dans un bot
 * changerait silencieusement le compte d'un chat OWUI.
 *
 * Même règle que `bindings.json` : un fichier illisible n'est JAMAIS réécrit.
 * Écraser un fichier corrompu effacerait tous les pins d'un coup.
 */
import fs from 'node:fs'
import path from 'node:path'

/** Origine d'un pin : choix explicite, rotation automatique, ou héritage. */
export type AccountSource = 'manual' | 'auto' | 'inherit'

export interface AccountRecord {
  profilePath: string
  profileName: string
  updatedAt: number
  source: AccountSource
}

/** Préfixe des chats Pi : seul discriminant pour le défaut de workspace. */
export const PI_CHAT_PREFIX = 'orca-pi-'

export function isPiChatId(chatId: string): boolean {
  return chatId.startsWith(PI_CHAT_PREFIX)
}

/** Chemin stable écrit sur disque (slashs, pas de séparateur final). */
export function displayProfilePath(dir: string): string {
  return path.resolve(dir).replace(/\\/g, '/')
}

/** Clé d'un workspace : Windows ne distingue pas la casse. */
export function workspaceKey(dir: string): string {
  const resolved = displayProfilePath(dir)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Enregistrement prêt à persister pour un profil donné. */
export function accountRecord(
  profilePath: string,
  source: AccountSource,
  now = Date.now(),
): AccountRecord {
  return {
    profilePath: displayProfilePath(profilePath),
    profileName: path.basename(profilePath),
    updatedAt: now,
    source,
  }
}

function parseRecord(value: unknown): AccountRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const entry = value as Record<string, unknown>
  if (typeof entry.profilePath !== 'string' || entry.profilePath.trim() === '') return null
  if (typeof entry.profileName !== 'string' || entry.profileName.trim() === '') return null
  if (typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt)) return null
  const source: AccountSource =
    entry.source === 'auto' || entry.source === 'inherit' || entry.source === 'manual'
      ? entry.source
      : 'manual'
  return {
    profilePath: entry.profilePath,
    profileName: entry.profileName,
    updatedAt: entry.updatedAt,
    source,
  }
}

/**
 * Un fichier de pins (chats ou workspaces).
 *
 * La clé est l'id de chat ou la clé de workspace ; la valeur est toujours un
 * `AccountRecord`. Le fichier est relu quand son empreinte change, comme
 * `bindings.json`, pour qu'une écriture externe ne soit pas ignorée.
 */
export class AccountStore {
  readonly file: string
  /** Message non nul quand le fichier existe mais est illisible. */
  readError: string | null = null
  private data: Record<string, AccountRecord> = {}
  private loadedStamp: string | null = null

  constructor(file: string) {
    this.file = file
    this.load()
  }

  /** Relit le fichier s'il a changé sur le disque. */
  refresh(): void {
    let stamp: string
    try {
      const stat = fs.statSync(this.file)
      stamp = `${String(stat.mtimeMs)}:${String(stat.size)}`
    } catch {
      return
    }
    if (stamp === this.loadedStamp) return
    this.load()
  }

  get(key: string): AccountRecord | null {
    return this.data[key] ?? null
  }

  count(): number {
    return Object.keys(this.data).length
  }

  entries(): Array<[string, AccountRecord]> {
    return Object.entries(this.data)
  }

  /** Écrit après validation. Lève si le fichier est corrompu. */
  set(key: string, record: AccountRecord): void {
    if (this.readError !== null) throw new Error(this.readError)
    this.data[key] = record
    this.flush()
  }

  private load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch {
      return // premier démarrage : fichier absent, ce n'est pas une erreur
    }

    let stamp: string | null = null
    try {
      const stat = fs.statSync(this.file)
      stamp = `${String(stat.mtimeMs)}:${String(stat.size)}`
    } catch {
      // Le fichier a disparu entre la lecture et le stat.
    }

    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('objet attendu')
      }
      const data: Record<string, AccountRecord> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const record = parseRecord(value)
        if (record !== null) data[key] = record
      }
      this.data = data
      this.readError = null
      this.loadedStamp = stamp
    } catch (error) {
      this.readError = `${path.basename(this.file)} illisible (${
        error instanceof Error ? error.message : String(error)
      }) : réécriture refusée.`
      this.loadedStamp = stamp
    }
  }

  private flush(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, this.file)
    try {
      const stat = fs.statSync(this.file)
      this.loadedStamp = `${String(stat.mtimeMs)}:${String(stat.size)}`
    } catch {
      // L'écriture a réussi ; la prochaine relecture posera l'empreinte.
    }
  }
}
