/**
 * Le portier des sessions Freebuff : une session par CONVERSATION.
 *
 * Deux conversations d'OpenWebUI liées au MÊME dossier ont chacune leur CLI :
 * un `cwd` n'est pas une identité de session, et partager une session forçait
 * deux chats à attendre l'un l'autre (et à se disputer le fil). Sans identifiant
 * de chat (curl, scripts), la session reste celle du projet — c'est le repli.
 *
 * Mesuré en S12 : plusieurs `freebuff` coexistent sur le même profil. Ce
 * fichier garantit quatre choses :
 *
 * 1. **Sérialisation par session.** Une TUI a une seule zone de saisie : deux
 *    prompts écrits dans la MÊME session se mélangent. Les requêtes d'une
 *    conversation passent donc une par une, dans l'ordre d'arrivée ; deux
 *    conversations ne s'attendent pas, même sur le même dossier.
 * 2. **Aucune relance en arrière-plan.** Une session morte n'est rouverte que
 *    par une consigne de l'utilisateur (`ready(..., reopenDead)`) : un appel
 *    interne d'OpenWebUI (titre, RAG) ne doit pas consommer une session.
 * 3. **Une limite PAR COMPTE.** Chaque session ouverte coûte une heure de quota :
 *    au-delà de `limit` sessions vivantes sur un même profil, on refuse
 *    explicitement plutôt que d'en ouvrir une de plus dans le dos de
 *    l'utilisateur. Les sessions d'un autre compte ne comptent pas.
 * 4. **Un `settings.json` partagé.** Le modèle est global au profil : son
 *    écriture est protégée par une section critique et n'a lieu qu'à
 *    l'OUVERTURE d'une session. Une session déjà lancée garde son modèle ; un
 *    changement de modèle ferme et relance la session de la conversation
 *    concernée, et seulement elle.
 * 5. **Une veille d'inactivité.** Une CLI sans tour depuis `idleMs` est fermée :
 *    elle occupe une session Freebuff (limite CLI + Desktop) même sans message.
 *    Un tour en cours n'est jamais interrompu, et les lectures de quota ne
 *    comptent pas comme un tour.
 */
import path from 'node:path'
import type { AgentSession, SessionLeftReading } from './session.ts'
import type { QuotaView } from './screen.ts'

/** Ce qu'il faut écrire dans `settings.json` pour sélectionner un modèle. */
export interface ModelChoice {
  id: string | null
  key: string | null
}

/** L'écriture de `freebuffModel`/`freebuffModelKey`, injectée pour tester sans profil. */
export interface ModelWriter {
  set(choice: ModelChoice, profileDir: string): void
}

/** Étiquette unique d'un modèle : la clé l'emporte, comme dans `settings.json`. */
export function choiceIdentity(choice: ModelChoice): string {
  return choice.key ?? choice.id ?? ''
}

export class SessionGone extends Error {
  constructor() {
    super(
      'la session Freebuff de ce chat est terminée. Envoie un nouveau message pour ' +
        'en ouvrir une neuve ; aucun tour n’a été lancé.',
    )
    this.name = 'SessionGone'
  }
}

/**
 * L'ancien processus a survécu au changement de modèle : on refuse d'en ouvrir
 * un second pour ce projet, qui consommerait une session de plus.
 */
export class SessionStuck extends Error {
  constructor(pid: number) {
    super(
      `le changement de modèle n'a pas pu fermer l'ancienne session Freebuff (processus ${pid} encore ` +
        `vivant). Ferme-le, puis relance la demande : le pont n'ouvre jamais deux sessions pour ce projet.`,
    )
    this.name = 'SessionStuck'
  }
}

/** Trop de sessions vivantes : le quota est une ressource, pas un détail. */
export class TooManySessions extends Error {
  readonly limit: number

  constructor(limit: number, projectDir: string, account = '') {
    const scope = account === '' ? '' : ` pour ${path.basename(account)}`
    super(
      `la limite de ${String(limit)} sessions Freebuff vivantes par compte est atteinte${scope}. ` +
        `Termine une session de ce compte avant d'en ouvrir une pour ${projectDir}.`,
    )
    this.name = 'TooManySessions'
    this.limit = limit
  }
}

/**
 * Cible d'une session : une conversation (`chat:<id>`) ou, à défaut d'
 * identifiant de chat, un projet (`project:<chemin normalisé>`).
 */
export interface SessionRef {
  key: string
  /** Dossier de travail de la CLI — un projet peut porter plusieurs sessions. */
  projectDir: string
}

/** Clé normalisée d'un projet (même chemin = même clé sous Windows). */
export function projectKey(projectDir: string): string {
  const resolved = path.resolve(projectDir)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * La session d'une conversation, ou celle du projet quand il n'y a pas de chat.
 *
 * `chatId` vient d'OpenWebUI (`x-openwebui-chat-id`) : c'est lui qui distingue
 * deux conversations sur le même dossier.
 */
export function sessionRef(chatId: string | null | undefined, projectDir: string): SessionRef {
  const id = typeof chatId === 'string' ? chatId.trim() : ''
  return {
    key: id === '' ? `project:${projectKey(projectDir)}` : `chat:${id}`,
    projectDir,
  }
}

/** Un chemin reste accepté : c'est la session du projet (API sans chatId). */
type SessionTarget = string | SessionRef

function targetOf(target: SessionTarget): SessionRef {
  return typeof target === 'string' ? sessionRef(null, target) : target
}

export interface SessionStatus {
  key: string
  pid: number
  alive: boolean
  chatRef: string | null
  projectDir: string
  /** Compte (profil) sur lequel cette CLI tourne — elle n'en change jamais. */
  account: string
  /**
   * `true` dès que CETTE CLI a reçu une consigne de CONVERSATION.
   *
   * `chatRef` ne suffit pas : un appel interne d'OpenWebUI (génération de
   * requêtes RAG, de titre…) ouvre la session et le pose. Ce qu'on veut savoir,
   * c'est si le fil de l'utilisateur est déjà dans la CLI.
   */
  threadFed: boolean
}

/** Ce que l'arrêt a réellement fait, pour ne pas mentir sur un PID survivant. */
export interface SessionStop {
  pid: number
  ok: boolean
  remaining: boolean
}

/** Ce que le pont veut tracer à chaque relance (modèle ou conversation). */
export interface SessionHooks {
  onModelSwitch?: (from: string, to: string, pid: number) => void
  onResume?: (ref: string, pid: number) => void
  /** Une session inactive vient d'être fermée ; `remaining` dit si le processus a survécu. */
  onIdleClose?: (status: SessionStatus, stopped: SessionStop) => void
}

export interface SessionHostOptions {
  /** Sessions vivantes simultanées PAR COMPTE. Défaut : 3. */
  limit?: number
  /**
   * Compte sur lequel naîtrait une session NEUVE (le profil courant).
   * Une session déjà ouverte garde le sien : basculer ne la déplace pas.
   */
  account?: () => string
  /** Ferme une CLI sans tour depuis ce délai. `0` (défaut) désactive. */
  idleMs?: number
  /** Horloge injectable pour les tests. */
  now?: () => number
  /** Planificateur injectable pour les tests : rend la fonction d'arrêt. */
  schedule?: (run: () => void, intervalMs: number) => () => void
}

interface Entry {
  session: AgentSession
  /** Compte (profil) de la CLI — une session ne change jamais de compte. */
  account: string
  model: ModelChoice | null
  /** Conversation reprise à l'ouverture (`--continue`), ou `null`. */
  continueRef: string | null
  /** Voir `SessionStatus.threadFed`. */
  threadFed: boolean
  /** Dernier tour (début ou fin) : seuls les tours comptent, pas les lectures. */
  lastTurnAt: number
  /** Opérations en cours : une session occupée n'est jamais fermée par la veille. */
  active: number
}

/** Minuteur de veille : `unref()` pour qu'il ne retienne jamais le processus. */
const defaultIdleSchedule = (run: () => void, intervalMs: number): (() => void) => {
  const timer = setInterval(run, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}

export class SessionHost {
  private readonly open: (projectDir: string, continueRef: string | undefined, profileDir: string) => Promise<AgentSession>
  private readonly settings: ModelWriter
  private readonly hooks: SessionHooks
  private readonly limit: number
  /** Profil d'une session qui s'ouvre maintenant ; `''` sans compte déclaré. */
  private readonly currentAccount: () => string
  private readonly entries = new Map<string, Entry>()
  /** Relectures `/model` en cours, par compte. */
  private readonly quotaRefreshes = new Map<string, Promise<QuotaView | null>>()
  /**
   * Chaînes de sérialisation PAR PROJET — tenues à part des entrées pour qu'une
   * première requête sur un projet neuf soit déjà dans la file avant que la
   * session n'existe.
   */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Section critique globale : `settings.json` est partagé par tout le profil. */
  private boot: Promise<unknown> = Promise.resolve()
  /** Délai sans tour au-delà duquel une CLI est fermée ; `0` désactive. */
  private readonly idleMs: number
  /** Horloge injectable (tests). */
  private readonly now: () => number
  /** Arrêt du minuteur de veille, ou `null` sans minuteur. */
  private idleTimer: (() => void) | null = null

  constructor(
    open: (projectDir: string, continueRef: string | undefined, profileDir: string) => Promise<AgentSession>,
    settings: ModelWriter,
    hooks: SessionHooks = {},
    options: SessionHostOptions = {},
  ) {
    this.open = open
    this.settings = settings
    this.hooks = hooks
    this.limit = options.limit ?? 3
    this.currentAccount = options.account ?? (() => '')
    this.idleMs = options.idleMs ?? 0
    this.now = options.now ?? Date.now
    if (this.idleMs > 0) {
      // Une vérification par minute au plus : la session est fermée juste après
      // son échéance, sans réveiller le pont plus souvent.
      const every = Math.min(this.idleMs, 60_000)
      this.idleTimer = (options.schedule ?? defaultIdleSchedule)(() => this.closeIdle(), every)
    }
  }

  /**
   * Nombre de sessions vivantes — toutes, ou celles d'UN compte quand il est
   * donné. La limite ne compte que les vivantes, et compte PAR COMPTE.
   */
  aliveCount(account?: string): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (!entry.session.alive) continue
      if (account !== undefined && entry.account !== account) continue
      count += 1
    }
    return count
  }

  /** Compte de la session d'une cible, ou `null` si aucune session ne correspond. */
  accountOf(target: SessionTarget): string | null {
    return this.matching(target)[0]?.account ?? null
  }

  /**
   * Quota lu sur le bandeau d'une session VIVANTE, ou `null`.
   *
   * Instantané et gratuit : l'écran est déjà en mémoire. Sans session ouverte,
   * il faut une sonde (`probeQuota`), qui lance une TUI sans consigne.
   */
  quota(target?: SessionTarget): QuotaView | null {
    // Le quota est celui d'un COMPTE : après une bascule, une session restée
    // sur l'ancien profil ne doit pas repeindre la barre du nouveau.
    const account = this.currentAccount()
    for (const entry of this.matching(target)) {
      if (entry.account !== account) continue
      if (entry.session.quota?.found === true) return entry.session.quota
    }
    return null
  }

  /** Une session VIVANTE existe-t-elle sur ce compte ? (lecture gratuite) */
  hasLiveSession(account: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.session.alive && entry.account === account) return true
    }
    return false
  }

  /**
   * Quota d'une session vivante d'UN compte, sans lancer de TUI.
   *
   * Plusieurs chats peuvent vivre sur le même compte : le premier bandeau lu
   * répond. `null` si aucune session de ce compte n'a affiché son bilan.
   */
  liveQuota(account: string): QuotaView | null {
    for (const entry of this.entries.values()) {
      if (!entry.session.alive || entry.account !== account) continue
      if (entry.session.quota?.found === true) return entry.session.quota
    }
    return null
  }

  /**
   * Relit le quota d'un compte dans une de ses sessions vivantes (`/model`).
   *
   * Une seule relecture à la fois par compte : deux `/model` concurrents
   * pourraient laisser un panneau ouvert et fausser le prochain tour.
   */
  async refreshQuotaFor(account: string): Promise<QuotaView | null> {
    const running = this.quotaRefreshes.get(account)
    if (running !== undefined) return running
    const task = (async () => {
      for (const [key, entry] of this.entries) {
        if (!entry.session.alive || entry.account !== account) continue
        if (entry.session.refreshQuota === undefined) continue
        return this.useExisting(key, session => session.refreshQuota?.() ?? Promise.resolve(null))
      }
      return null
    })()
    this.quotaRefreshes.set(
      account,
      task.finally(() => this.quotaRefreshes.delete(account)),
    )
    return task
  }

  /**
   * Sessions visibles pour une cible : la sienne, ou celles du projet quand la
   * cible est un simple chemin, ou toutes quand il n'y en a pas.
   */
  private matching(target?: SessionTarget): Entry[] {
    const out: Entry[] = []
    const ref = target === undefined ? null : targetOf(target)
    for (const [key, entry] of this.entries) {
      if (!entry.session.alive) continue
      if (ref === null) {
        out.push(entry)
        continue
      }
      if (ref.key.startsWith('chat:')) {
        if (key === ref.key) out.push(entry)
        continue
      }
      if (projectKey(entry.session.projectDir) === projectKey(ref.projectDir)) out.push(entry)
    }
    return out
  }

  /**
   * Compte à rebours de la session, ou `null` si la TUI n'en a pas encore
   * affiché. `projectDir` limite la lecture à la session d'un projet.
   */
  sessionLeft(target?: SessionTarget): SessionLeftReading | null {
    for (const { session } of this.matching(target)) {
      if (session.sessionLeft !== null && session.sessionLeft !== undefined) return session.sessionLeft
    }
    return null
  }

  /** Toutes les sessions connues, vivantes ou non (ordre d'ouverture). */
  statuses(): SessionStatus[] {
    return [...this.entries].map(([key, { session, threadFed, account }]) => {
      const { pid, alive, chatRef, projectDir } = session
      return { key, pid, alive, chatRef, projectDir, threadFed, account }
    })
  }

  /** Première session ouverte — conservé pour `/health` et les tests simples. */
  status(): SessionStatus | null {
    return this.statuses()[0] ?? null
  }

  /**
   * Ferme les sessions sans tour depuis `idleMs`.
   *
   * Chaque CLI vivante occupe une session Freebuff (limite CLI + Desktop) : une
   * conversation laissée de côté doit rendre son slot. Une session qui exécute
   * un tour (`active > 0`) n'est jamais fermée : un agent peut travailler
   * longtemps sans écrire de message. Les lectures de quota ne comptent pas
   * comme un tour, sinon la barre d'OpenWebUI garderait tout ouvert.
   */
  closeIdle(now = this.now()): SessionStatus[] {
    if (this.idleMs <= 0) return []
    const cutoff = now - this.idleMs
    const closed: SessionStatus[] = []
    for (const [key, entry] of this.entries) {
      if (!entry.session.alive || entry.active > 0 || entry.lastTurnAt > cutoff) continue
      const { pid, alive, chatRef, projectDir } = entry.session
      const status: SessionStatus = {
        key,
        pid,
        alive,
        chatRef,
        projectDir,
        threadFed: entry.threadFed,
        account: entry.account,
      }
      const stopped = entry.session.stop()
      this.hooks.onIdleClose?.(status, { pid: status.pid, ...stopped })
      if (!stopped.ok || stopped.remaining) {
        // Le processus a survécu : retenter au prochain délai complet plutôt
        // que de marteler `taskkill` à chaque minute.
        entry.lastTurnAt = this.now()
        continue
      }
      this.entries.delete(key)
      closed.push(status)
    }
    return closed
  }

  /**
   * Arrête toutes les sessions et leur arbre de processus. Appelé à l'arrêt du
   * pont (un `freebuff.exe` orphelin consommerait un slot).
   */
  stop(): SessionStop[] {
    this.idleTimer?.()
    this.idleTimer = null
    const results: SessionStop[] = []
    for (const { session } of this.entries.values()) {
      const result = session.stop()
      results.push({ pid: session.pid, ok: result.ok, remaining: result.remaining })
    }
    this.entries.clear()
    this.chains.clear()
    return results
  }

  /**
   * Démarre la session du projet si besoin, sans écrire de prompt. Permet de
   * rendre un refus de quota en erreur HTTP avant d'ouvrir un flux SSE.
   */
  ready(
    target: SessionTarget,
    model?: ModelChoice,
    continueRef?: string,
    reopenDead = false,
    account?: string,
  ): Promise<SessionStatus> {
    const ref = targetOf(target)
    return this.queue(ref.key, async () => {
      await this.ensure(target, model, continueRef, reopenDead, account)
      const entry = this.entries.get(ref.key)
      if (entry === undefined) throw new SessionGone()
      const { pid, alive, chatRef } = entry.session
      return {
        key: ref.key,
        pid,
        alive,
        chatRef,
        projectDir: entry.session.projectDir,
        threadFed: entry.threadFed,
        account: entry.account,
      }
    })
  }

  /**
   * Retient que la CLI porte désormais le fil de la conversation.
   *
   * Appelé seulement pour une vraie consigne : un appel interne d'OpenWebUI
   * passe par la même session mais ne dit rien du fil de l'utilisateur.
   */
  markThreadFed(target: SessionTarget): void {
    const { key } = targetOf(target)
    const entry = this.entries.get(key)
    if (entry !== undefined) entry.threadFed = true
  }

  /**
   * Relance EXPLICITEMENT la session d'un projet après sa mort.
   *
   * C'est l'exception au « aucun redémarrage silencieux » : le bouton
   * Continuer est une action de l'utilisateur. Une session vivante n'est pas
   * touchée, et la limite de sessions reste appliquée.
   */
  restart(target: SessionTarget): Promise<SessionStatus> {
    const { key, projectDir } = targetOf(target)
    return this.queue(key, async () => {
      const current = this.entries.get(key)
      if (current !== undefined && current.session.alive) {
        const { pid, alive, chatRef } = current.session
        return {
          key,
          pid,
          alive,
          chatRef,
          projectDir: current.session.projectDir,
          threadFed: current.threadFed,
          account: current.account,
        }
      }

      if (current !== undefined) this.entries.delete(key)
      // Une relance est une session NEUVE : elle naît sur le compte courant,
      // et ne consomme qu'un slot de CE compte.
      return this.withBoot(async () => {
        const account = this.currentAccount()
        if (this.aliveCount(account) >= this.limit) throw new TooManySessions(this.limit, projectDir, account)
        const session = await this.open(projectDir, undefined, account)
        this.entries.set(key, {
          session,
          account,
          model: current?.model ?? null,
          continueRef: null,
          threadFed: false,
          lastTurnAt: this.now(),
          active: 0,
        })
        const { pid, alive, chatRef } = session
        return { key, pid, alive, chatRef, projectDir: session.projectDir, threadFed: false, account }
      })
    })
  }

  /** Exécute `fn` avec la session du projet, une requête à la fois pour lui. */
  use<T>(
    target: SessionTarget,
    fn: (session: AgentSession) => Promise<T>,
    model?: ModelChoice,
    continueRef?: string,
    account?: string,
    reopenDead = false,
  ): Promise<T> {
    const ref = targetOf(target)
    return this.queue(ref.key, async () => {
      const session = await this.ensure(target, model, continueRef, reopenDead, account)
      const entry = this.entries.get(ref.key)
      if (entry !== undefined) {
        entry.active += 1
        entry.lastTurnAt = this.now()
      }
      try {
        return await fn(session)
      } finally {
        const current = this.entries.get(ref.key)
        if (current !== undefined) {
          current.active = Math.max(0, current.active - 1)
          current.lastTurnAt = this.now()
        }
      }
    })
  }

  /**
   * Exécute `fn` sur la session DÉJÀ ouverte du projet, ou rend `null`.
   *
   * Contrairement à `use`, aucune CLI n'est lancée : la barre de quota ne doit
   * jamais ouvrir de session pour se rafraîchir.
   */
  useExisting<T>(target: SessionTarget, fn: (session: AgentSession) => Promise<T>): Promise<T | null> {
    const ref = targetOf(target)
    return this.queue(ref.key, async () => {
      const entry = this.entries.get(ref.key)
      if (entry === undefined || !entry.session.alive) return null
      entry.active += 1
      try {
        return await fn(entry.session)
      } finally {
        entry.active = Math.max(0, entry.active - 1)
      }
    })
  }

  /**
   * Interrompt le tour en cours de la session d'une conversation (`Esc`).
   *
   * Volontairement HORS file : une interruption qui attendrait la fin du tour
   * n'arrêterait rien. Rend `false` quand aucune session vivante ne peut
   * s'interrompre.
   */
  interrupt(target: SessionTarget): boolean {
    const entry = this.entries.get(targetOf(target).key)
    if (entry === undefined || !entry.session.alive || entry.session.interrupt === undefined) return false
    entry.session.interrupt()
    return true
  }

  /** Met `run` à la suite de la file de la SESSION, sans jamais la laisser rejetée. */
  private queue<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous.then(run)
    this.chains.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }

  private async ensure(
    target: SessionTarget,
    model?: ModelChoice,
    continueRef?: string,
    reopenDead = false,
    account?: string,
  ): Promise<AgentSession> {
    const { key, projectDir } = targetOf(target)
    const current = this.entries.get(key)

    if (current !== undefined) {
      if (!current.session.alive) {
        if (!reopenDead) throw new SessionGone()
        // Consigne de l'utilisateur : la CLI morte est remplacée par une neuve.
        // `threadFed` reste faux, donc le fil sera rejoué dans la nouvelle.
        this.entries.delete(key)
      } else {
        // Le compte d'abord : une session sur un autre compte est fermée et
        // rouverte sur celui demandé. Le fil sera rejoué (`threadFed` faux).
        if (account !== undefined && current.account !== account) {
          await this.switchAccount(key, projectDir, account, model)
          const switched = this.entries.get(key)
          if (switched === undefined) throw new SessionGone()
          return switched.session
        }
        // Le modèle ensuite : sa bascule relance déjà la CLI, et reprendre la
        // conversation après évite de perdre le fil deux fois.
        if (model !== undefined && current.model !== null && choiceIdentity(model) !== choiceIdentity(current.model)) {
          await this.switchModel(key, projectDir, model)
        }
        let entry = this.entries.get(key)
        if (entry === undefined) throw new SessionGone()
        if (continueRef !== undefined && entry.continueRef !== continueRef) {
          await this.switchConversation(key, projectDir, continueRef)
          entry = this.entries.get(key)
          if (entry === undefined) throw new SessionGone()
        }
        return entry.session
      }
    }

    const birth = this.requestedAccount(account)
    if (this.aliveCount(birth) >= this.limit) throw new TooManySessions(this.limit, projectDir, birth)

    // Ouverture sérialisée GLOBALEMENT : le modèle s'écrit dans un fichier
    // partagé, puis la CLI démarre avec cette valeur.
    return this.withBoot(async () => {
      const again = this.entries.get(key)
      if (again !== undefined) {
        if (!again.session.alive) {
          if (!reopenDead) throw new SessionGone()
          this.entries.delete(key)
        } else {
          return again.session
        }
      }
      // Relu ici : sans compte demandé, une bascule pendant l'attente change
      // le compte de la session qui va naître, donc les slots déjà pris.
      const born = this.requestedAccount(account)
      if (this.aliveCount(born) >= this.limit) throw new TooManySessions(this.limit, projectDir, born)
      if (model !== undefined) this.settings.set(model, born)
      const session = await this.open(projectDir, continueRef, born)
      if (continueRef !== undefined) this.hooks.onResume?.(continueRef, session.pid)
      this.entries.set(key, {
        session,
        account: born,
        model: model ?? null,
        continueRef: continueRef ?? null,
        // `--continue` porte déjà le fil de la conversation reprise.
        threadFed: continueRef !== undefined,
        lastTurnAt: this.now(),
        active: 0,
      })
      return session
    })
  }

  /**
   * Ferme la session d'un chat pour la rouvrir sur un AUTRE compte.
   *
   * La CLI ne change pas de compte à chaud. Une session reste sur son compte :
   * on l'arrête, on en ouvre une neuve sur le compte demandé, et le fil sera
   * rejoué (`threadFed` faux).
   */
  private async switchAccount(
    key: string,
    projectDir: string,
    account: string,
    model?: ModelChoice,
  ): Promise<void> {
    const previous = this.entries.get(key)
    if (previous === undefined) return
    if (previous.account === account) return
    // Le compte cible plein : refuser AVANT de fermer la session qui marche.
    if (this.aliveCount(account) >= this.limit) {
      throw new TooManySessions(this.limit, projectDir, account)
    }
    const stopped = previous.session.stop()
    if (stopped.remaining) throw new SessionStuck(previous.session.pid)

    this.entries.delete(key)

    const session = await this.withBoot(async () => {
      // Le modèle s'écrit chez le NOUVEAU compte, jamais chez l'ancien.
      if (model !== undefined) this.settings.set(model, account)
      return this.open(projectDir, undefined, account)
    })
    this.entries.set(key, {
      session,
      account,
      model: model ?? null,
      continueRef: null,
      threadFed: false,
      lastTurnAt: this.now(),
      active: 0,
    })
  }

  /** Compte demandé, ou le compte courant quand aucun n'est imposé. */
  private requestedAccount(account: string | undefined): string {
    return account ?? this.currentAccount()
  }

  /**
   * Change le modèle d'UNE session en la fermant (la CLI ne change pas de
   * modèle à chaud). Les autres sessions ne sont pas touchées : le fichier
   * `settings.json` n'est lu qu'au lancement.
   */
  private async switchModel(key: string, projectDir: string, model: ModelChoice): Promise<void> {
    const previous = this.entries.get(key)
    if (previous === undefined) return
    // La session garde SON compte : changer de modèle ne fait pas traverser
    // un compte, et `settings.json` s'écrit chez lui.
    const account = previous.account
    const from = previous.model === null ? '' : choiceIdentity(previous.model)
    const stopped = previous.session.stop()
    if (stopped.remaining) throw new SessionStuck(previous.session.pid)

    this.entries.delete(key)
    this.hooks.onModelSwitch?.(from, choiceIdentity(model), previous.session.pid)

    const session = await this.withBoot(async () => {
      this.settings.set(model, account)
      return this.open(projectDir, undefined, account)
    })
    this.entries.set(key, {
      session,
      account,
      model,
      continueRef: null,
      threadFed: false,
      lastTurnAt: this.now(),
      active: 0,
    })
  }

  /**
   * Reprend une AUTRE conversation du projet dans CETTE session : la CLI ne
   * change pas de fil à chaud, il faut donc la relancer avec `--continue <ref>`
   * (mesuré en S13). La conversation remplacée n'est pas perdue : son dossier
   * `chats/` reste.
   */
  private async switchConversation(key: string, projectDir: string, continueRef: string): Promise<void> {
    const previous = this.entries.get(key)
    if (previous === undefined) return
    // `--continue` lit le transcript du profil : la session garde son compte,
    // même si l'utilisateur a basculé entre-temps.
    const account = previous.account
    const stopped = previous.session.stop()
    if (stopped.remaining) throw new SessionStuck(previous.session.pid)

    this.entries.delete(key)

    const session = await this.withBoot(async () => this.open(projectDir, continueRef, account))
    this.hooks.onResume?.(continueRef, session.pid)
    // La conversation reprise porte son propre fil : rien à rejouer ensuite.
    this.entries.set(key, {
      session,
      account,
      model: previous.model,
      continueRef,
      threadFed: true,
      lastTurnAt: this.now(),
      active: 0,
    })
  }

  /** Une seule écriture de `settings.json` + lancement à la fois, tous projets. */
  private withBoot<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.boot.then(fn)
    this.boot = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
