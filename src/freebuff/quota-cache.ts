/**
 * Snapshot des quotas Freebuff, rafraîchi en fond.
 *
 * Les routes ordinaires ne sondent jamais : la barre OpenWebUI appelle
 * `/api/quota` en boucle. Un cycle mesure les profils, écrit
 * `data/profiles.json` (même format que `scripts/pick-profile.ts`) et met à
 * jour le cache mémoire ; `/api/profiles` et `/api/quota` le lisent.
 * `/api/quota?probe=1` est l'exception explicite : une seule mesure à la
 * demande pour `/quota`, partagée avec une sonde de cycle déjà en vol.
 *
 * Un compte qui a déjà une session vivante est lu sur son bandeau : lancer une
 * seconde TUI sur le même profil risquerait de perturber la session. Les autres
 * sont sondés un par un, sans prompt — une TUI ouverte puis refermée ne consomme
 * aucune heure.
 */
import { profileKey, profileReport, type ProfileQuota, type ProfileReading, type ProfileReport } from './profiles.ts'

/** Intervalle par défaut : 30 minutes. */
export const DEFAULT_QUOTA_REFRESH_MS = 30 * 60_000

export interface LiveQuota {
  /** Une session vivante existe-t-elle sur ce compte ? */
  alive: boolean
  /** Son quota, ou `null` si le bandeau n'a pas été lu. */
  quota: ProfileQuota | null
}

export interface QuotaCacheOptions {
  /** 0 désactive le planificateur (mais le cache reste lisible). */
  intervalMs: number
  /** Profils à mesurer, dans l'ordre de préférence. */
  discover: () => string[]
  /** Sonde une TUI sans consigne, ou rend des heures inconnues. */
  probe: (profile: string) => Promise<ProfileQuota>
  /** Variante sans second essai, pour `/quota` (réponse bornée dans le temps). */
  probeOnce?: (profile: string) => Promise<ProfileQuota>
  /** Quota d'une session déjà vivante, sans lancer de TUI. */
  live: (account: string) => LiveQuota
  /** Dernier rapport écrit sur disque, ou `null`. */
  read: () => ProfileReport | null
  /** Écrit le rapport de façon atomique. */
  write: (report: ProfileReport) => void
  now?: () => number
  /** Minuteur injectable pour les tests. */
  schedule?: (run: () => void, intervalMs: number) => () => void
  onError?: (error: unknown) => void
}

const defaultSchedule = (run: () => void, intervalMs: number): (() => void) => {
  const timer = setInterval(run, intervalMs)
  return () => clearInterval(timer)
}

const emptyQuota = (profile: string): ProfileQuota => ({
  profile,
  remainingHours: null,
  totalHours: null,
})

export class ProfileQuotaCache {
  readonly intervalMs: number
  private readonly options: QuotaCacheOptions
  private current: ProfileReport | null
  private cancel: (() => void) | null = null
  private inFlight = false
  /** Mesures explicites en cours, une par profil (`/api/quota?probe=1`). */
  private readonly measurements = new Map<string, Promise<ProfileQuota>>()
  /** Mesures explicites : une sonde, sans le second essai du cycle. */
  private readonly explicitMeasurements = new Map<string, Promise<ProfileQuota>>()
  /** Dernière mesure par profil, pour qu’un cycle et `/quota` se partagent le travail. */
  private readonly measured = new Map<string, { at: number; quota: ProfileQuota }>()

  constructor(options: QuotaCacheOptions) {
    this.options = options
    this.intervalMs = Math.max(0, Math.floor(options.intervalMs))
    this.current = options.read()
  }

  /** Dernier rapport connu (mémoire, pas une relecture disque). */
  get snapshot(): ProfileReport | null {
    return this.current
  }

  get running(): boolean {
    return this.inFlight
  }

  get enabled(): boolean {
    return this.intervalMs > 0
  }

  /** Démarre un cycle immédiat puis un cycle toutes les `intervalMs`. */
  start(): boolean {
    if (!this.enabled || this.cancel !== null) return false
    this.cancel = (this.options.schedule ?? defaultSchedule)(() => {
      void this.refresh()
    }, this.intervalMs)
    void this.refresh()
    return true
  }

  stop(): void {
    this.cancel?.()
    this.cancel = null
  }

  /**
   * Un cycle complet, sans chevauchement.
   *
   * Une sonde en échec ne fait pas échouer le cycle : elle vaut heures
   * inconnues. Un échec d'écriture conserve le rapport précédent en mémoire —
   * mieux vaut une mesure datée qu'une mesure qui n'existe nulle part.
   */
  async refresh(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      const now = this.options.now ?? Date.now
      const startedAt = now()
      const results: ProfileQuota[] = []
      for (const profile of this.options.discover()) {
        const key = profileKey(profile)
        const recent = this.measured.get(key)
        if (recent !== undefined && recent.at > startedAt) {
          results.push(recent.quota)
          continue
        }
        const quota = await this.measureOnce(profile)
        results.push(quota)
        this.measured.set(key, { at: now(), quota })
      }
      const report = profileReport(results, now())
      try {
        this.options.write(report)
        this.current = report
      } catch (error) {
        this.options.onError?.(error)
      }
    } catch (error) {
      this.options.onError?.(error)
    } finally {
      this.inFlight = false
    }
  }

  /** Vrai quand la mesure manque ou date de plus de 3 cycles (90 min par défaut). */
  isStale(now = (this.options.now ?? Date.now)()): boolean {
    return this.isStaleAt(this.current?.at ?? null, now)
  }

  /** Même règle pour une date lue sur disque (externe au cache). */
  isStaleAt(at: number | null, now = (this.options.now ?? Date.now)()): boolean {
    if (at === null) return true
    const windowMs = this.intervalMs > 0 ? 3 * this.intervalMs : 3 * DEFAULT_QUOTA_REFRESH_MS
    return now - at > windowMs
  }

  /**
   * Mesure FRAÎCHE d'un profil, pour `/quota` : session vivante d'abord, sinon
   * une TUI sans consigne. Le résultat remplace la mesure du profil dans le
   * rapport ; les autres profils gardent leur dernière valeur.
   *
   * Une requête concurrente sur le même profil attend la même sonde : ouvrir
   * deux TUI sur un compte risquerait de le refuser pour sessions simultanées.
   */
  async measure(profile: string): Promise<ProfileQuota> {
    const key = profileKey(profile)
    const now = this.options.now ?? Date.now
    const recent = this.measured.get(key)
    if (recent !== undefined && now() - recent.at < 5_000) return recent.quota

    const running = this.explicitMeasurements.get(key)
    const pending = running ?? this.readExplicit(profile)
    if (running === undefined) {
      this.explicitMeasurements.set(
        key,
        pending.finally(() => this.explicitMeasurements.delete(key)),
      )
    }
    const quota = await pending
    this.record(quota)
    this.measured.set(key, { at: now(), quota })
    return quota
  }

  /** Une sonde explicite : pas de second essai, la réponse doit rester bornée. */
  private async readExplicit(profile: string): Promise<ProfileQuota> {
    try {
      const live = this.options.live(profile)
      if (live.alive) return live.quota ?? emptyQuota(profile)
      return await (this.options.probeOnce ?? this.options.probe)(profile)
    } catch {
      return emptyQuota(profile)
    }
  }

  /** Une seule sonde en vol par profil, partagée par les cycles. */
  private measureOnce(profile: string): Promise<ProfileQuota> {
    const key = profileKey(profile)
    const running = this.measurements.get(key)
    if (running !== undefined) return running
    const pending = this.readOne(profile)
    this.measurements.set(
      key,
      pending.finally(() => this.measurements.delete(key)),
    )
    return pending
  }

  /**
   * Remplace la mesure d'un profil dans le rapport, sans effacer les autres.
   * Une écriture en échec laisse l'ancien rapport en mémoire, comme un cycle.
   */
  record(quota: ProfileQuota): void {
    const previous = this.current
    const profiles = (previous?.profiles ?? []).filter(
      reading => profileKey(reading.path) !== profileKey(quota.profile),
    )
    profiles.push({
      name: quota.profile.split(/[\\/]/).at(-1) ?? quota.profile,
      path: quota.profile,
      remainingHours: quota.remainingHours,
      totalHours: quota.totalHours,
    })
    const next: ProfileReport = { at: (this.options.now ?? Date.now)(), profiles }
    try {
      this.options.write(next)
      this.current = next
    } catch (error) {
      this.options.onError?.(error)
    }
  }

  /**
   * Meilleur compte du cache avec des heures, différent de `exclude`.
   *
   * `null`/`0` sont écartés : la CLI refuserait le premier tour. À égalité,
   * l'ordre de `discover()` tranche (le premier reste).
   */
  best(exclude?: string): ProfileReading | null {
    const report = this.current
    if (report === null) return null
    const excluded = exclude === undefined ? null : profileKey(exclude)
    let best: ProfileReading | null = null
    for (const reading of report.profiles) {
      const remaining = reading.remainingHours
      if (remaining === null || !Number.isFinite(remaining) || remaining <= 0) continue
      if (excluded !== null && profileKey(reading.path) === excluded) continue
      if (best === null || remaining > (best.remainingHours ?? 0)) best = reading
    }
    return best
  }

  private async readOne(profile: string): Promise<ProfileQuota> {
    try {
      const live = this.options.live(profile)
      if (live.alive) return live.quota ?? emptyQuota(profile)
      return await this.options.probe(profile)
    } catch {
      return emptyQuota(profile)
    }
  }
}
