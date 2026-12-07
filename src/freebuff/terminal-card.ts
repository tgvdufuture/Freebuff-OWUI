/**
 * Lecture de la carte focalisée dans la GRILLE du terminal.
 *
 * Le flux texte de la TUI contient toutes les redraws : un badge de carte
 * voisine peut se retrouver linéairement à côté du `›`. La grille, elle, donne
 * une position (ligne, colonne) stable : on isole le rectangle de la carte qui
 * porte le `›`, puis on lit son nom et son coût dans ce rectangle.
 */
export interface FocusedCard {
  name: string
  /** `3x`, `gratuit`, `payant`, `promo`, `le moins cher`… ou `null`. */
  cost: string | null
}

const TOP_LEFT = new Set(['┌', '╭'])
const BOTTOM_LEFT = new Set(['└', '╰'])
const VERTICAL = '│'

function findLastFocused(lines: readonly string[]): { x: number; y: number } | null {
  for (let y = lines.length - 1; y >= 0; y--) {
    const x = lines[y]!.lastIndexOf('›')
    if (x >= 0) return { x, y }
  }
  return null
}

function boxBounds(lines: readonly string[], x: number, y: number): { left: number; right: number; top: number; bottom: number } {
  const row = lines[y] ?? ''
  const left = row.lastIndexOf(VERTICAL, x)
  const right = row.indexOf(VERTICAL, x + 1)
  const boxLeft = left >= 0 ? left : 0
  const boxRight = right >= 0 ? right : row.length - 1
  let top = y
  while (top > 0) {
    const c = lines[top]?.[boxLeft]
    if (c !== undefined && TOP_LEFT.has(c)) break
    top--
  }
  let bottom = y
  while (bottom < lines.length - 1) {
    const c = lines[bottom]?.[boxLeft]
    if (c !== undefined && BOTTOM_LEFT.has(c)) break
    bottom++
  }
  return { left: boxLeft, right: boxRight, top, bottom }
}

/** Coût d'une ligne de carte ; `null` si la ligne n'en porte pas. */
export function costFromLine(line: string): string | null {
  const clean = line.replace(/[│┌┐└┘─▀█╭╮╰╯]/g, ' ').trim()
  if (/^paid plan\b/i.test(clean)) return 'payant'
  if (/^promotional\b/i.test(clean)) return 'promo'
  const match = clean.match(/^(\d+x(?:\s*\([^)]*\))?|gratuit|payant|promo[^·]{0,20}|le moins cher)/i)
  return match?.[1]?.trim() ?? null
}

/**
 * Carte qui porte le dernier `›` visible : son nom (texte après le marqueur)
 * et son coût (ligne de la même boîte). Les cartes voisines sont hors du
 * rectangle et ne peuvent pas contaminer la lecture.
 */
export function focusedCard(lines: readonly string[]): FocusedCard | null {
  const at = findLastFocused(lines)
  if (at === null) return null
  const { left, right, top, bottom } = boxBounds(lines, at.x, at.y)
  const row = lines[at.y] ?? ''
  const name = row.slice(at.x + 1, right < 0 ? undefined : right).trim()
  if (name === '') return null

  const box: string[] = []
  for (let y = top; y <= bottom; y++) box.push((lines[y] ?? '').slice(left, right + 1))
  const costs = box.map(costFromLine).filter((cost): cost is string => cost !== null)
  if (costs.length > 0) return { name, cost: costs[0]! }

  // Les multiplicateurs sont souvent dans le panneau de détail, pas dans la
  // ligne de liste : chercher une autre occurrence du MÊME nom, puis le coût
  // dans les lignes qui suivent (le détail est rendu sous son titre).
  for (let y = 0; y < lines.length; y++) {
    if (y >= top && y <= bottom) continue
    if (!(lines[y] ?? '').includes(name)) continue
    for (let dy = 1; dy <= 6 && y + dy < lines.length; dy++) {
      const cost = costFromLine(lines[y + dy] ?? '')
      if (cost !== null) return { name, cost }
    }
  }
  return { name, cost: null }
}
