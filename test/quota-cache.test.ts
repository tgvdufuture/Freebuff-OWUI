import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_QUOTA_REFRESH_MS,
  ProfileQuotaCache,
  type LiveQuota,
  type QuotaCacheOptions,
} from '../src/freebuff/quota-cache.ts'
import type { ProfileQuota, ProfileReport } from '../src/freebuff/profiles.ts'

const NOW = 1_796_400_000_000

const report = (profiles: ProfileQuota[], at = NOW): ProfileReport => ({
  at,
  profiles: profiles.map(quota => ({ ...quota, name: quota.profile, path: quota.profile })),
})

const quota = (profile: string, remainingHours: number | null, totalHours: number | null = 12): ProfileQuota => ({
  profile,
  remainingHours,
  totalHours,
})

/** Cache dont on contrôle l'écriture et le scheduling. */
function makeCache(
  overrides: Partial<QuotaCacheOptions> = {},
): { cache: ProfileQuotaCache; writes: ProfileReport[]; scheduled: Array<() => void> } {
  const writes: ProfileReport[] = []
  const scheduled: Array<() => void> = []
  const cache = new ProfileQuotaCache({
    intervalMs: DEFAULT_QUOTA_REFRESH_MS,
    discover: () => ['A', 'B'],
    probe: async profile => quota(profile, 1),
    live: () => ({ alive: false, quota: null }),
    read: () => null,
    write: value => writes.push(value),
    now: () => NOW,
    schedule: run => {
      scheduled.push(run)
      return () => undefined
    },
    ...overrides,
  })
  return { cache, writes, scheduled }
}

test('un intervalle nul désactive le scheduler, sans sonde', async () => {
  let probes = 0
  const { cache, scheduled } = makeCache({
    intervalMs: 0,
    probe: async profile => {
      probes += 1
      return quota(profile, 1)
    },
  })

  assert.equal(cache.enabled, false)
  assert.equal(cache.start(), false)
  await cache.refresh()
  assert.equal(scheduled.length, 0)
  assert.equal(probes, 2, 'un refresh manuel mesure quand même les profils')
})

test('le démarrage planifie un cycle immédiat puis l’intervalle', async () => {
  let probes = 0
  const { cache, scheduled } = makeCache({
    probe: async profile => {
      probes += 1
      return quota(profile, probes)
    },
  })

  assert.equal(cache.start(), true)
  // Le cycle immédiat est lancé sans bloquer le démarrage.
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(probes, 2)
  assert.equal(scheduled.length, 1)

  scheduled[0]?.()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(probes, 4)
  cache.stop()
  assert.equal(cache.start(), true, 'arrêté, il peut redémarrer')
  cache.stop()
})

test('un compte à session vivante est lu sans lancer de sonde', async () => {
  const probed: string[] = []
  const live: LiveQuota = {
    alive: true,
    quota: quota('A', 3),
  }
  const { cache, writes } = makeCache({
    discover: () => ['A', 'B'],
    live: account => (account === 'A' ? live : { alive: false, quota: null }),
    probe: async profile => {
      probed.push(profile)
      return quota(profile, 8)
    },
  })

  await cache.refresh()

  assert.deepEqual(probed, ['B'], 'seul le compte sans session est sondé')
  assert.deepEqual(
    writes[0]?.profiles.map(reading => [reading.name, reading.remainingHours]),
    [
      ['A', 3],
      ['B', 8],
    ],
  )
  assert.equal(cache.snapshot?.at, NOW)
})

test('une sonde en échec donne des heures inconnues, jamais une valeur inventée', async () => {
  const { cache, writes } = makeCache({
    probe: async profile => {
      if (profile === 'A') throw new Error('TUI absente')
      return quota('B', null, null)
    },
  })

  await cache.refresh()

  assert.deepEqual(
    writes[0]?.profiles.map(reading => [reading.name, reading.remainingHours, reading.totalHours]),
    [
      ['A', null, null],
      ['B', null, null],
    ],
  )
})

test('une écriture en échec conserve le rapport précédent en mémoire', async () => {
  let fail = false
  const previous = report([quota('A', 4)])
  const { cache } = makeCache({
    read: () => previous,
    write: () => {
      if (fail) throw new Error('disque plein')
    },
    probe: async profile => quota(profile, 9),
  })

  fail = true
  await cache.refresh()

  assert.equal(cache.snapshot, previous, 'pas de mesure à moitié appliquée')
})

test('une mesure explicite est partagée et remplace seulement son profil', async () => {
  let probes = 0
  const { cache, writes } = makeCache({
    read: () => report([quota('A', 1), quota('B', 2)]),
    probe: async profile => {
      probes += 1
      return quota(profile, 7)
    },
  })

  const [first, second] = await Promise.all([cache.measure('A'), cache.measure('A')])

  assert.equal(probes, 1, 'deux /quota concurrents ne lancent qu’une sonde')
  assert.equal(first.remainingHours, 7)
  assert.equal(second.remainingHours, 7)
  assert.deepEqual(
    writes.at(-1)?.profiles.map(reading => [reading.name, reading.remainingHours]),
    [
      ['B', 2],
      ['A', 7],
    ],
  )
  assert.deepEqual(
    cache.snapshot?.profiles.map(reading => [reading.name, reading.remainingHours]),
    [
      ['B', 2],
      ['A', 7],
    ],
  )
})

test('une mesure explicite ne fait qu’une sonde, sans second essai', async () => {
  let probes = 0
  let explicit = 0
  const { cache } = makeCache({
    probe: async profile => {
      probes += 1
      return quota(profile, null, null)
    },
    probeOnce: async profile => {
      explicit += 1
      return quota(profile, 6)
    },
  })

  const measured = await cache.measure('A')

  assert.equal(probes, 0, 'le cycle garde son retry, pas la mesure explicite')
  assert.equal(explicit, 1)
  assert.equal(measured.remainingHours, 6)
})

test('le meilleur compte prend le plus d’heures > 0, hors compte demandé', () => {
  const { cache } = makeCache({
    read: () =>
      report([
        quota('A', 0),
        quota('B', 4),
        quota('C', 9),
        quota('D', null),
        quota('E', 9),
      ]),
  })

  assert.equal(cache.best('C')?.name, 'E', 'C est exclu, E est le meilleur restant')
  assert.equal(cache.best('A')?.name, 'C', 'à égalité, l’ordre de découverte tranche')
  assert.equal(cache.best('F')?.name, 'C')
})

test('aucun profil avec des heures ne rend aucun choix', () => {
  const { cache } = makeCache({
    read: () => report([quota('A', 0), quota('B', null)]),
  })

  assert.equal(cache.best(), null)
})

test('la fraîcheur suit trois intervalles, et 90 min quand le cycle est désactivé', () => {
  const { cache } = makeCache({ read: () => report([quota('A', 1)], NOW - 89 * 60_000) })
  assert.equal(cache.isStale(NOW), false)
  assert.equal(cache.isStaleAt(NOW - 91 * 60_000, NOW), true)
  assert.equal(cache.isStaleAt(null, NOW), true)

  const disabled = makeCache({
    intervalMs: 0,
    read: () => report([quota('A', 1)], NOW - 89 * 60_000),
  }).cache
  assert.equal(disabled.isStale(NOW), false, 'seuil de 90 min avec un cycle désactivé')
})
