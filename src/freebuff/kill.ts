/**
 * Tuer un processus ET ses enfants.
 *
 * `term.kill()` de ConPTY termine le processus lancé, pas ce que la CLI a
 * elle-même lancé. Sur Windows, `taskkill /T /F` est le seul moyen fiable de
 * couvrir l'arbre — et il doit partir AVANT `term.kill()` : une fois le parent
 * mort, `taskkill` ne retrouve plus la filiation.
 *
 * Un échec n'est jamais masqué : le PID encore vivant est rendu à l'appelant,
 * qui le signale au lieu de prétendre avoir arrêté le tour.
 */
import { spawnSync } from 'node:child_process'

export interface KillResult {
  ok: boolean
  pid: number
  /** Vrai si le processus est encore vivant après la tentative. */
  remaining: boolean
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM : le processus existe mais ne nous appartient pas.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface KillDeps {
  /** Injecté par les tests pour simuler un `taskkill` en échec. */
  taskkill?: (pid: number) => number | null
  alive?: (pid: number) => boolean
}

/**
 * Descendants d'un PID sous POSIX, lus dans `ps` (aucune dépendance).
 *
 * Le PTY crée un chef de session : tuer son groupe couvre presque toujours
 * l'arbre. Cette liste est le filet pour un processus lancé hors PTY — un
 * enfant survivant garde un slot de session et l'heure de quota avec lui.
 */
function descendants(pid: number): number[] {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 3_000 })
  if (ps.status !== 0 || typeof ps.stdout !== 'string') return []

  const children = new Map<number, number[]>()
  for (const line of ps.stdout.split('\n')) {
    const [childText, parentText] = line.trim().split(/\s+/)
    const child = Number(childText)
    const parent = Number(parentText)
    if (!Number.isInteger(child) || !Number.isInteger(parent)) continue
    const list = children.get(parent) ?? []
    list.push(child)
    children.set(parent, list)
  }

  const out: number[] = []
  const queue = [...(children.get(pid) ?? [])]
  while (queue.length > 0) {
    const next = queue.shift() as number
    if (out.includes(next)) continue
    out.push(next)
    queue.push(...(children.get(next) ?? []))
  }
  return out
}

function runTaskkill(pid: number): number | null {
  // 3 s : au-delà, l'AC « arrêter tue l'arbre en moins de 3 s » est déjà violé.
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    timeout: 3_000,
  })
  return result.status
}

export function killTree(pid: number, deps: KillDeps = {}): KillResult {
  const alive = deps.alive ?? isAlive
  if (!alive(pid)) return { ok: true, pid, remaining: false }

  if (deps.taskkill !== undefined || process.platform === 'win32') {
    const status = (deps.taskkill ?? runTaskkill)(pid)
    if (status !== 0 && alive(pid)) return { ok: false, pid, remaining: true }
  } else {
    // L'arbre est relevé AVANT le tir : après, `ps` ne relie plus les orphelins
    // à un parent mort. Le groupe d'abord (chef de session du PTY), puis
    // chaque descendant, puis le parent.
    const tree = descendants(pid)
    let delivered = false
    for (const target of [-pid, ...tree.reverse(), pid]) {
      try {
        process.kill(target, 'SIGKILL')
        delivered = true
      } catch {
        // Morte entre la vérification et le tir : ce n'est pas un échec.
      }
    }
    // SIGKILL ne s'ignore pas : un signal livré vaut arrêt. Un PID encore
    // visible est un zombie que son père n'a pas encore moissonné.
    if (delivered) return { ok: true, pid, remaining: false }
  }

  return { ok: !alive(pid), pid, remaining: alive(pid) }
}
