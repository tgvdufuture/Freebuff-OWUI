import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import { Bindings, normalizeProjectPath } from './bindings.ts'
import { config } from './config.ts'
import {
  AccountStore,
  accountRecord,
  displayProfilePath,
  isPiChatId,
  workspaceKey,
  type AccountSource,
} from './freebuff/accounts.ts'
import {
  conversationDir,
  hasAgentContent,
  isConversationRef,
  lastAgentOutput,
  latestAgentOutput,
  listConversations,
  renderAgentOutput,
  renderTranscript,
  type AgentOutput,
  type ConversationSummary,
} from './freebuff/history.ts'
import { browseProjects } from './projects.ts'
import {
  cliStatus,
  renderDiagnosticPage,
  type HealthSnapshot,
  type QuotaSnapshot,
  type RefusalRecord,
} from './diagnostic.ts'
import {
  SessionGone,
  SessionHost,
  SessionStuck,
  TooManySessions,
  sessionRef,
  type ModelChoice,
  type SessionRef,
} from './freebuff/host.ts'
import { FreebuffSession, SessionRefused } from './freebuff/session.ts'
import { REFUSAL_MESSAGES, type QuotaView } from './freebuff/screen.ts'
import { Journal } from './freebuff/journal.ts'
import { ModelSettings, SettingsUnreadable } from './freebuff/settings.ts'
import {
  ASK_TOOL,
  MORE_OPTIONS_LABEL,
  answerFromToolContent,
  toolArguments,
  type AskPanel,
} from './freebuff/ask.ts'
import { isNewProjectModel, listExposedModels, modelCost, resolveModelChoice } from './models.ts'
import {
  imageOnlyPrompt,
  imagesOf,
  promptWithImages,
  saveImages,
  type ImageAttachment,
  type SavedImage,
} from './freebuff/attachments.ts'
import { ChatArchive, contextFromArchive, type ArchivedTurn } from './freebuff/chat-archive.ts'
import {
  discoverProfiles,
  mergeProfileReport,
  parseProfileReport,
  probeProfile,
  profileKey,
  profilesFile,
  resolveFreebuffBin,
  writeProfileReport,
  type ProfileQuota,
  type ProfileReading,
  type ProfileReport,
} from './freebuff/profiles.ts'
import { ProfileQuotaCache } from './freebuff/quota-cache.ts'
import { probeQuota } from './freebuff/quota.ts'
import {
  DEFAULT_ARCHIVE_MODEL,
  ImportScheduler,
  importHealth,
  profileList,
  readStore,
  runImport,
  type ImportHealth,
} from './freebuff/importer.ts'
import { createOwuiClient, resolveOwuiKey } from './freebuff/owui.ts'
import { compareThread, threadSignatures, waitsForInstruction } from './signature.ts'
import { signActionToken, verifyActionToken } from './freebuff/action-token.ts'
import {
  MAX_PROMPT_CHARS,
  followupsFromMarkdown,
  parseTranscript,
  stepsMarkdown,
  turnComplete,
  turnSteps,
  type FollowupUrl,
} from './freebuff/transcript.ts'
import { priorTurns, promptWithContext } from './freebuff/replay.ts'
import { TurnLog, recordOf } from './freebuff/turns.ts'
import { Notifier, windowsToastSender, type Toast } from './freebuff/notify.ts'
import type { AgentSession, TurnFinish, TurnResult } from './freebuff/session.ts'

/**
 * Le pont entre OpenWebUI et UNE session Freebuff, gardée ouverte.
 *
 * Le mode stub (`BRIDGE_STUB=0` désactive) reste pour les tests et les
 * diagnostics : il répond un texte qui décrit la requête reçue, sans CLI.
 * En mode réel, chaque message d'OpenWebUI devient un tour de la MÊME
 * session — jamais un redémarrage de la CLI (cf. `src/freebuff/session.ts`).
 */

interface ChatMessage {
  role: string
  content: unknown
  /** Présent sur un message `tool` : la réponse à la carte de question. */
  tool_call_id?: string
}

interface ChatBody {
  model?: string
  messages?: ChatMessage[]
  stream?: boolean
  metadata?: unknown
  /** Outils annoncés par le client (OpenWebUI y met son `ask_user` natif). */
  tools?: Array<{ type?: string; function?: { name?: string } }>
}

/**
 * Appel interne d'OpenWebUI (génération de requêtes RAG, de titre, d'étiquettes…).
 *
 * Il porte `metadata.task` et n'est PAS un message de l'utilisateur : il ne doit
 * ni recevoir le fil rejoué, ni consommer la reprise pour le message suivant.
 * Sans ça, la tâche RAG ouverte à chaque fichier joint crée la CLI et pose
 * `chatRef` ; la vraie consigne, arrivée ensuite, repartait alors sans contexte.
 */
function isTaskCall(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false
  const task = (metadata as { task?: unknown }).task
  return typeof task === 'string' && task.trim() !== ''
}

function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (key === 'authorization' || key === 'x-api-key') out[key] = '<masqué>'
    else out[key] = value
  }
  return out
}

/**
 * Capture une requête pour le spike. Le corps est borné : une capture qui
 * remplit le disque est un bug, pas une preuve.
 *
 * Désactivée en marche réelle (`config.capture`) : le corps contient le prompt
 * de l'utilisateur, et le journal ne le recopie déjà pas.
 */
function capture(payload: Record<string, unknown>): void {
  if (!config.capture) return
  fs.mkdirSync(config.captureDir, { recursive: true })
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.json`
  const file = path.join(config.captureDir, name)
  const body = JSON.stringify(payload, null, 2)
  fs.writeFileSync(file, body.length > 200_000 ? `${body.slice(0, 200_000)}\n\n… (tronqué à 200 000 caractères)` : body, 'utf8')
}

/**
 * OpenWebUI annonce son outil `ask_user` dans chaque requête (mesuré :
 * `spike/s0/requests`, OWUI 0.12.3). S'il est là, la question part en *tool
 * call* et le client dessine SA carte (screenshot de référence) ; sinon le pont
 * garde le texte numéroté, qui marche partout.
 */
function hasAskTool(tools: ChatBody['tools']): boolean {
  return Array.isArray(tools) && tools.some(tool => tool.function?.name === ASK_TOOL)
}

/** Texte d'un message, qu'il soit une chaîne ou des blocs texte. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part =>
        typeof part === 'object' && part !== null && 'text' in part
          ? String((part as { text: unknown }).text)
          : '',
      )
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/**
 * Réponse de l'utilisateur à la carte, livrée par OpenWebUI en message `tool`.
 * Dernier message seulement : une réponse ancienne ne doit pas répondre à une
 * nouvelle question.
 */
function lastToolAnswer(messages: ChatMessage[]): string | null {
  const last = messages.at(-1)
  if (last?.role !== 'tool') return null
  return answerFromToolContent(textOf(last.content))
}

/** Arguments de la carte native, ou `null` si le panneau sort du contrat OWUI. */
function panelArguments(
  panel: AskPanel | null | undefined,
  stage = 0,
): Record<string, unknown> | null {
  return panel === null || panel === undefined ? null : toolArguments(panel, stage)
}

/** Carte de question renvoyée sans toucher à la CLI (page suivante). */
function cardReply(
  reply: FastifyReply,
  input: { model: string; stream: boolean; args: Record<string, unknown> },
): unknown {
  const id = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const toolCalls = [
    {
      id: `call_${crypto.randomUUID()}`,
      type: 'function',
      function: { name: ASK_TOOL, arguments: JSON.stringify(input.args) },
    },
  ]

  if (!input.stream) {
    return reply.send({
      id,
      object: 'chat.completion',
      created,
      model: input.model,
      choices: [
        { index: 0, message: { role: 'assistant', content: '', tool_calls: toolCalls }, finish_reason: 'tool_calls' },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }

  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: input.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })

  reply.raw.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }))}\n\n`)
  reply.raw.write(
    `data: ${JSON.stringify(
      chunk({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }),
    )}\n\n`,
  )
  reply.raw.write(`data: ${JSON.stringify(chunk({}, 'tool_calls'))}\n\n`)
  reply.raw.write('data: [DONE]\n\n')
  reply.raw.end()
  return reply
}

/**
 * Les messages `user` consécutifs en fin de fil.
 *
 * Deux envois rapprochés peuvent arriver dans une seule requête, sans réponse
 * de l'agent entre les deux (message écrit pendant que le précédent tour
 * travaillait). La CLI ne doit pas recevoir que le dernier : sa consigne est
 * l'ensemble, sinon le premier message est perdu.
 */
function trailingUserMessages(messages: ChatMessage[]): ChatMessage[] {
  let end = messages.length - 1
  while (end >= 0 && messages[end]?.role !== 'user') end--
  if (end < 0) return []
  let start = end
  while (start > 0 && messages[start - 1]?.role === 'user') start--
  return messages.slice(start, end + 1)
}

/** Les images de la ou des consignes finales, dans l'ordre. */
function trailingUserImages(messages: ChatMessage[]): ImageAttachment[] {
  return trailingUserMessages(messages).flatMap(message => imagesOf(message.content))
}

function lastUserText(messages: ChatMessage[]): string {
  const trailing = trailingUserMessages(messages)
  const texts = trailing.map(message => textOf(message.content)).filter(text => text.trim() !== '')
  if (texts.length > 0) return texts.join('\n\n')
  // Message fait uniquement d'une image : la consigne ne peut pas être vide,
  // sinon le tour serait refusé avant même d'écrire le fichier.
  return imageOnlyPrompt(trailing.flatMap(message => imagesOf(message.content)))
}

function diagnosticText(input: {
  chatId: string | null
  model: string
  messages: ChatMessage[]
  stream: boolean
  metadataPresent: boolean
}): string {
  const chatId = input.chatId
    ? `\`${input.chatId}\``
    : '**ABSENT** — active `ENABLE_FORWARD_USER_INFO_HEADERS=true`'
  return [
    '**S0 — requête reçue par le pont.**',
    '',
    `- chat id : ${chatId}`,
    `- modèle demandé : \`${input.model}\``,
    `- messages : ${input.messages.length} (dernier rôle : \`${input.messages.at(-1)?.role ?? 'aucun'}\`)`,
    `- stream : ${input.stream ? 'oui' : 'non'}`,
    `- metadata : ${input.metadataPresent ? 'présent' : 'absent (nettoyé par OpenWebUI)'}`,
    '',
    '<details><summary>Rendu repliable — clique pour ouvrir</summary>',
    '',
    'Si tu lis ce texte après avoir cliqué, `<details>` fonctionne dans OpenWebUI.',
    '',
    '</details>',
    '',
    'Réponds **ok** : le chat id ci-dessus doit rester identique.',
  ].join('\n')
}

/**
 * Mémoire des tours, par chat :
 *
 * - `inFlight` : le tour en vol, pour qu'un rechargement de page attende LE
 *   MÊME tour au lieu d'en lancer un second ;
 * - `answers` : la dernière réponse aboutie, pour que la même liste de messages
 *   rejouée reçoive cette réponse au lieu d'un refus.
 *
 * Sans ça, OpenWebUI relance la génération à chaque rafraîchissement (sa
 * réponse n'était pas marquée terminée), reçoit un refus et reste bloqué. Rien
 * n'est écrit sur disque : le texte ne vit que le temps du processus.
 */
interface CachedTurn {
  signatures: string[]
  text: string
  reasoning: string
}

interface PendingTurn {
  signatures: string[]
  result: Promise<TurnResult>
}

interface TurnCache {
  answers: Map<string, CachedTurn>
  inFlight: Map<string, PendingTurn>
  /** Panneau de la dernière question posée : sert à la carte paginée. */
  panels: Map<string, AskPanel>
  /** Page de carte déjà affichée (0 = première). */
  stages: Map<string, number>
  /**
   * Dernier tour terminé par chat : l'indicateur d'onglet d'OpenWebUI le lit
   * pour attirer l'attention quand un tour se finit ou qu'une question attend.
   */
  attention: Map<string, { at: number; outcome: TurnFinish }>
}

function sameSignatures(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((hash, i) => hash === b[i])
}

/** La réponse déjà produite pour cette liste, ou `null` si elle n'existe pas. */
async function replayTurn(
  turns: TurnCache,
  chatId: string,
  signatures: string[],
): Promise<{ text: string; reasoning: string } | null> {
  const pending = turns.inFlight.get(chatId)
  if (pending !== undefined && sameSignatures(pending.signatures, signatures)) {
    const result = await pending.result.catch(() => null)
    if (result !== null && result.text) return { text: result.text, reasoning: result.reasoning }
  }

  const answer = turns.answers.get(chatId)
  if (answer !== undefined && sameSignatures(answer.signatures, signatures) && answer.text) {
    return { text: answer.text, reasoning: answer.reasoning }
  }
  return null
}

/**
 * Lien cliquable d'une suggestion de suite, signé pour un chat.
 *
 * `now` est figé par l'appelant quand le même tour est rendu plusieurs fois
 * (flux puis rendu final) : deux horodatages différents produiraient deux URL
 * et le texte final ne prolongerait plus ce qui est déjà parti.
 */
function followupLink(chatId: string, now: number, prompt: string): string {
  const token = signActionToken(config.apiKey, chatId, now, prompt)
  return `http://127.0.0.1:${String(config.port)}/a/prompt?t=${encodeURIComponent(token)}`
}

/**
 * Dernière réponse de la CLI pour ce projet, relue dans son transcript.
 *
 * Sert à « Régénérer » quand le cache du pont est vide (il a redémarré) : la
 * CLI a toujours écrit son transcript, et le relire ne consomme aucun tour.
 * On ne rejoue que si la dernière consigne écrite est exactement celle du fil
 * — sinon on rendrait la réponse d'une autre conversation — et si le tour est
 * complet.
 */
function transcriptAnswer(input: {
  profileDir: string
  projectPath: string
  prompt: string
  followupUrl: FollowupUrl | null
}): string | null {
  const wanted = input.prompt.replace(/\s+/g, ' ').trim()
  if (wanted === '') return null

  for (const conversation of listConversations(input.profileDir, input.projectPath, 5)) {
    const dir = conversationDir(input.profileDir, input.projectPath, conversation.ref)
    if (dir === null) continue
    let raw: string
    try {
      raw = fs.readFileSync(path.join(dir, 'chat-messages.json'), 'utf8')
    } catch {
      continue
    }
    const entries = parseTranscript(raw)
    if (entries === null || !turnComplete(entries)) continue
    const said = entries.filter(entry => entry.variant === 'user').at(-1)
    const text = typeof said?.content === 'string' ? said.content.replace(/\s+/g, ' ').trim() : ''
    if (text !== wanted) continue
    const markdown = stepsMarkdown(turnSteps(entries), false, input.followupUrl)
    if (markdown.trim() === '') continue
    return markdown
  }
  return null
}

function refusalStatus(code: string | null): number {
  return code === 'quota_exhausted' || code === 'not_enough_hours' ? 429 : 503
}

/** `/import` ou `/import 2` : une commande du pont, jamais une consigne CLI. */
function isImportCommand(prompt: string): boolean {
  return /^\/import(?:\s|$)/i.test(prompt.trim())
}

function refLabel(ref: string): string {
  return ref.slice(0, 16).replace('T', ' ')
}

/**
 * `/import` dans un chat lié : lister les conversations du projet, puis
 * afficher celle qui est choisie. Aucun tour, aucun quota, aucune écriture
 * dans la CLI.
 */
function importInChat(input: {
  bindings: Bindings
  profileDir: string
  chatId: string
  projectPath: string
  prompt: string
}): { content: string; status: number } {
  const conversations = listConversations(input.profileDir, input.projectPath)
  const argument = input.prompt.trim().replace(/^\/import\b/i, '').trim()

  if (argument === '') {
    if (conversations.length === 0) {
      return {
        status: 200,
        content:
          `Aucune conversation Freebuff enregistrée pour \`${input.projectPath}\`.\n\n` +
          'Un premier message lancera une nouvelle conversation ; il n\'y a rien à importer.',
      }
    }

    const lines = conversations.map((conversation, index) => {
      const prompt = conversation.firstPrompt === '' ? '_(sans consigne)_' : `« ${conversation.firstPrompt} »`
      return `${String(index + 1)}. ${refLabel(conversation.ref)} — ${String(conversation.messageCount)} message(s) — ${prompt}`
    })
    return {
      status: 200,
      content: [
        `**Conversations Freebuff de \`${input.projectPath}\`** (${String(conversations.length)})`,
        '',
        ...lines,
        '',
        'Réponds `/import 2` pour afficher son historique (aucun tour consommé), ou `/import <ref>` ' +
          'pour une plus ancienne. Le prochain message REPREND la conversation choisie côté Freebuff.',
      ].join('\n'),
    }
  }

  let chosen: ConversationSummary | null = null
  if (/^\d+$/.test(argument)) {
    chosen = conversations[Number(argument) - 1] ?? null
  } else if (isConversationRef(argument)) {
    chosen = conversations.find(item => item.ref === argument) ?? {
      ref: argument,
      firstPrompt: '',
      messageCount: 0,
      updatedAt: null,
    }
  }

  if (chosen === null) {
    return {
      status: 200,
      content:
        `Conversation inconnue : « ${argument} ». Envoie \`/import\` seul pour revoir la liste ` +
        `(${String(conversations.length)} conversation(s) récente(s) pour ce projet).`,
    }
  }

  const dir = conversationDir(input.profileDir, input.projectPath, chosen.ref)
  const rendered = dir === null ? null : renderTranscript(dir)
  if (rendered === null) {
    return {
      status: 200,
      content:
        `La conversation \`${chosen.ref}\` existe mais son transcript est absent ou illisible : ` +
        'rien n\'a été affiché ni retenu.',
    }
  }

  try {
    input.bindings.setResumeRef(input.chatId, chosen.ref)
  } catch (error) {
    return {
      status: 200,
      content: `Conversation affichée, mais la reprise n'a pas pu être notée : ${
        error instanceof Error ? error.message : String(error)
      }`,
    }
  }

  // Le fil est REPLIÉ : déversé en clair, il occupait tout l'écran dans un seul
  // message où les tours de l'utilisateur ne sont que des libellés — OWUI
  // échappe le HTML, donc aucune feuille ne peut les distinguer de ceux de
  // l'agent (mesuré). Replié, le chat garde ses vraies bulles et le fil reste
  // à un clic.
  return {
    status: 200,
    content: [
      `**Conversation \`${chosen.ref}\`** (${String(chosen.messageCount)} message(s)) — reprise activée.`,
      '',
      'Le prochain message REPREND ce fil côté CLI (`freebuff --continue`).',
      '',
      '<details>',
      `<summary>Voir les ${String(chosen.messageCount)} message(s)</summary>`,
      '',
      rendered.markdown,
      '',
      '</details>',
      '',
      '_Historique lu depuis Freebuff : aucun tour consommé._',
    ].join('\n'),
  }
}

/** `/recover` ou `/recover <ref>` : une commande du pont, jamais une consigne CLI. */
function isRecoverCommand(prompt: string): boolean {
  return /^\/recover(?:\s|$)/i.test(prompt.trim())
}

/** Borne l'affichage : un message OWUI de plusieurs mégaoctets n'aide personne. */
const RECOVER_MAX_CHARS = 30_000

/**
 * `/recover` dans un chat lié : relire la dernière sortie de l'agent pour la
 * conversation CLI du projet — quand le tour n'a pas livré sa réponse et que
 * la session est déjà fermée, le transcript sur disque est la seule source.
 * Aucune CLI lancée, aucun tour consommé, aucune écriture.
 */
function recoverInChat(input: {
  bindings: Bindings
  chatId: string
  profileDir: string
  projectPath: string
  prompt: string
}): { content: string } {
  const argument = input.prompt.trim().replace(/^\/recover\b/i, '').trim()

  /** mtime du transcript, pour dater ce qui est montré. */
  const messageMtime = (dir: string): number | null => {
    try {
      return fs.statSync(path.join(dir, 'chat-messages.json')).mtimeMs
    } catch {
      return null
    }
  }

  let picked: { ref: string; output: AgentOutput; updatedAt: number | null } | null = null

  if (argument === '') {
    // D'abord les conversations que CE chat a réellement utilisées : deux chats
    // peuvent partager un projet, et la plus récente peut être un dossier vide
    // (relance coupée) ou un simple marqueur d'interruption.
    for (const candidate of input.bindings.chatRefs(input.chatId)) {
      const dir = conversationDir(input.profileDir, input.projectPath, candidate)
      if (dir === null) continue
      const found = lastAgentOutput(dir)
      if (!hasAgentContent(found)) continue
      picked = { ref: candidate, output: found, updatedAt: messageMtime(dir) }
      break
    }
    if (picked === null) {
      const latest = latestAgentOutput(input.profileDir, input.projectPath)
      if (latest === null) {
        return {
          content:
            `Aucune conversation Freebuff enregistrée pour \`${input.projectPath}\` : ` +
            'il n\'y a rien à récupérer.',
        }
      }
      picked = {
        ref: latest.conversation.ref,
        output: latest.output,
        updatedAt: latest.conversation.updatedAt,
      }
    }
  } else {
    if (!isConversationRef(argument)) {
      return { content: `Référence de conversation invalide : « ${argument} ».` }
    }
    const dir = conversationDir(input.profileDir, input.projectPath, argument)
    const found = dir === null ? null : lastAgentOutput(dir)
    if (found === null || !hasAgentContent(found)) {
      const detail = found?.error == null ? '' : ` (tour coupé : ${found.error})`
      return {
        content: `Aucun texte d'agent dans la conversation \`${argument}\`${detail} : rien à récupérer.`,
      }
    }
    picked = { ref: argument, output: found, updatedAt: messageMtime(dir as string) }
  }

  const when =
    picked.updatedAt === null ? '' : ` — écrite le ${new Date(picked.updatedAt).toLocaleString('fr-FR')}`
  const cut = picked.output.error === null ? '' : `\n\n> Tour coupé : ${picked.output.error}`
  const rendered = renderAgentOutput(picked.output, RECOVER_MAX_CHARS)

  return {
    content: [
      `**Récupéré depuis Freebuff** — conversation \`${picked.ref}\`${when}.${cut}`,
      '',
      rendered.markdown,
      '',
      '---',
      '_Lu sur le disque par le pont : aucun tour consommé, aucune CLI lancée. ' +
        '`/recover <ref>` lit une autre conversation du projet._',
    ].join('\n'),
  }
}

function errorBody(message: string, code: string): Record<string, unknown> {
  return { error: { message, type: 'invalid_request_error', code } }
}

/**
 * Un tour réel. La session est préparée AVANT les en-têtes SSE : un refus de
 * quota doit arriver comme une erreur HTTP propre, pas comme un flux vide.
 */
/** Réponse de texte simple : confirmation de binding, sans toucher à la CLI. */
function textCompletion(
  reply: FastifyReply,
  input: { model: string; stream: boolean; content: string; reasoning?: string },
): unknown {
  const message = {
    role: 'assistant',
    content: input.content,
    ...(input.reasoning ? { reasoning_content: input.reasoning } : {}),
  }
  const id = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)

  if (!input.stream) {
    return reply.send({
      id,
      object: 'chat.completion',
      created,
      model: input.model,
      choices: [{ index: 0, message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }

  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })

  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: input.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })

  reply.raw.write(`data: ${JSON.stringify(chunk(message))}\n\n`)
  reply.raw.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`)
  reply.raw.write('data: [DONE]\n\n')
  reply.raw.end()
  return reply
}

/**
 * Projet d'un chat neuf créé DANS un dossier OWUI.
 *
 * OWUI enregistre `folder_id` avant d'envoyer le premier message. Le pont ne
 * devine pas à partir du nom : seuls les dossiers créés par l'import
 * (`projectFolders`) comptent, et le dossier du projet doit exister sous l'un
 * des points de départ (`projectsRoot`). Tout échec rend `null` : l'appelant
 * garde le refus explicite « chat non lié », jamais un 500 pour un OWUI
 * injoignable.
 */
async function projectFromOwuiFolder(chatId: string): Promise<string | null> {
  const apiKey = resolveOwuiKey(config.dataDir)
  if (apiKey === null) return null
  try {
    const folder = await createOwuiClient({
      baseUrl: config.owuiBaseUrl,
      apiKey,
    }).chatFolder(chatId)
    if (folder === null) return null

    const store = readStore(path.join(config.dataDir, 'imports.json'))
    const name = Object.entries(store.projectFolders).find(([, id]) => id === folder.id)?.[0]
    if (name === undefined || name === '.' || name === '..' || /[\\/]/.test(name)) return null

    const candidates = [
      ...new Set(
        config.projectsRoot
          .map(root => normalizeProjectPath(path.join(root, name)))
          .filter((verdict): verdict is { ok: true; path: string } => verdict.ok)
          .map(verdict => verdict.path),
      ),
    ]
    return candidates.length === 1 ? candidates[0]! : null
  } catch {
    return null
  }
}

/**
 * Le premier message d'un chat décide de son projet.
 *
 * Modèle `freebuff-new` : le message EST un chemin. On le valide, on le range,
 * et on répond sans lancer la CLI — lier ne doit pas coûter un tour.
 * Tout autre modèle sur un chat non lié est refusé, sauf quand OWUI dit dans
 * quel dossier de projet importé il a été créé (`folder_id`).
 */
/**
 * Mémoire de conversation, par chat, sur disque.
 *
 * Une CLI neuve ne connaît pas le fil : on lui rejoue ce fichier. Il survit au
 * redémarrage du pont, à une bascule de compte et à une modification du pont.
 */
const chatArchive = new ChatArchive(path.join(config.dataDir, 'chat-context'))

async function chatThroughBinding(
  host: SessionHost,
  bindings: Bindings,
  journal: Journal,
  turns: TurnCache,
  turnLog: TurnLog,
  notifier: Notifier,
  profileDir: string,
  input: {
    model: string
    stream: boolean
    prompt: string
    messages: ChatMessage[]
    chatId: string | null
    /** Compte du chat : la session naît sur ce compte, pas sur le global. */
    account: string
    /**
     * Rotation automatique sur `quota_exhausted`, ou `null`.
     *
     * Rend le compte de repli, et le retient pour ce chat. Jamais pour un chat
     * OpenWebUI sans compte par chat.
     */
    rotation: ((from: string) => string | null) | null
    /** Le client sait dessiner la carte `ask_user` (OpenWebUI récent). */
    askTool: boolean
    /** Réponse à la carte précédente, livrée en message `tool`. */
    toolAnswer: string | null
    /** Appel interne d'OpenWebUI : hors conversation (voir `isTaskCall`). */
    taskCall: boolean
  },
  reply: FastifyReply,
): Promise<unknown> {
  // Un `npm run import:owui` peut avoir lié ce chat depuis le démarrage.
  bindings.refresh()

  if (input.chatId === null) {
    return reply
      .code(400)
      .send(
        errorBody(
          "en-tête x-openwebui-chat-id absent : impossible de lier ce chat à un projet. " +
            'Active ENABLE_FORWARD_USER_INFO_HEADERS=true dans OpenWebUI.',
          'no_chat_id',
        ),
      )
  }

  let bound = bindings.get(input.chatId)
  if (bound === null) {
    // Conversation encore vide au moment du choix du dossier : OpenWebUI ne
    // crée l'id du chat qu'au premier message. Ce message consomme le dossier
    // retenu, pas un autre — la sélection ne s'applique qu'une fois.
    try {
      bound = bindings.takePending(input.chatId)
    } catch (error) {
      return reply
        .code(503)
        .send(errorBody(error instanceof Error ? error.message : String(error), 'bindings_unreadable'))
    }
    if (bound !== null) {
      console.log(`[binding] chat=${input.chatId} projet=${bound} (dossier retenu)`)
      journal.write('binding', { chatId: input.chatId, projectPath: bound, source: 'pending' })
    }
  }

  // Conversation neuve créée dans un dossier de projet OWUI : le dossier est
  // la seule indication du projet, et il est déjà écrit côté OWUI.
  if (bound === null) {
    const fromFolder = await projectFromOwuiFolder(input.chatId)
    if (fromFolder !== null) {
      try {
        bindings.set(input.chatId, fromFolder)
      } catch (error) {
        return reply
          .code(503)
          .send(errorBody(error instanceof Error ? error.message : String(error), 'bindings_unreadable'))
      }
      bound = fromFolder
      console.log(`[binding] chat=${input.chatId} projet=${fromFolder} (dossier OWUI)`)
      journal.write('binding', { chatId: input.chatId, projectPath: fromFolder, source: 'owui_folder' })
    }
  }

  if (bound !== null) {
    // `/import` est une commande du pont : elle liste ou affiche une
    // conversation déjà faite, sans lancer la CLI et sans consommer de tour.
    if (isImportCommand(input.prompt)) {
      const answer = importInChat({
        bindings,
        profileDir,
        chatId: input.chatId,
        projectPath: bound,
        prompt: input.prompt,
      })
      journal.write('import_command', { chatId: input.chatId, projectPath: bound })
      return textCompletion(reply, {
        model: input.model,
        stream: input.stream,
        content: answer.content,
      })
    }

    // `/recover` relit la dernière sortie de l'agent sur le disque : utile
    // quand le tour n'a pas livré sa réponse et que la session est fermée.
    if (isRecoverCommand(input.prompt)) {
      const answer = recoverInChat({
        bindings,
        chatId: input.chatId,
        profileDir,
        projectPath: bound,
        prompt: input.prompt,
      })
      journal.write('recover_command', { chatId: input.chatId, projectPath: bound })
      return textCompletion(reply, {
        model: input.model,
        stream: input.stream,
        content: answer.content,
      })
    }

    // Réponse à une carte de question : ce n'est pas un nouveau tour, c'est la
    // suite du tour en attente. Aucune comparaison de signatures ici — la liste
    // est identique à celle du tour stoppé sur la question.
    if (input.toolAnswer !== null) {
      // « Autres options… » : on renvoie la carte suivante, sans rien presser
      // dans la TUI — le panneau attend toujours la vraie réponse.
      const panel = turns.panels.get(input.chatId) ?? null
      const stage = turns.stages.get(input.chatId) ?? 0
      if (input.toolAnswer === MORE_OPTIONS_LABEL && panel !== null) {
        const next = panelArguments(panel, stage + 1)
        if (next !== null) {
          turns.stages.set(input.chatId, stage + 1)
          return cardReply(reply, { model: input.model, stream: input.stream, args: next })
        }
      }

      turns.panels.delete(input.chatId)
      turns.stages.delete(input.chatId)

      return agentCompletion(
        host,
        bindings,
        journal,
        turns,
        turnLog,
        notifier,
        {
          model: input.model,
          stream: input.stream,
          prompt: input.toolAnswer,
          chatId: input.chatId,
          projectPath: bound,
          choice: resolveModelChoice(input.model, profileDir),
          account: profileDir,
          // Une réponse à une question poursuit le tour : aucune rotation.
          rotation: null,
          resolveChoice: account => resolveModelChoice(input.model, account),
          signatures: threadSignatures(input.messages),
          askTool: input.askTool,
          // Une réponse à une question poursuit le tour en cours : elle ne
          // reprend pas une autre conversation par-dessus.
          resumeRef: null,
          messages: input.messages,
          taskCall: input.taskCall,
        },
        reply,
      )
    }

    // Une réponse de l'agent n'est pas une consigne : rien à lancer.
    if (waitsForInstruction(input.messages)) {
      return textCompletion(reply, {
        model: input.model,
        stream: input.stream,
        content:
          '**En attente de consigne.** Le dernier message de ce fil est une réponse de ' +
          "l'agent : écris un nouveau message pour lancer un tour. Aucun tour n'a été lancé.",
      })
    }

    const choice = resolveModelChoice(input.model, profileDir)
    if (choice === null && !isNewProjectModel(input.model)) {
      return reply
        .code(400)
        .send(
          errorBody(
            `modèle inconnu : « ${input.model} » n'est ni « freebuff-new » ni un modèle de ` +
              'data/models.json. Ajoute-le à ce fichier ou choisis un modèle existant.',
            'unknown_model',
          ),
        )
    }

    const signatures = threadSignatures(input.messages)

    // La MÊME liste renvoyée (rechargement de page, « Régénérer ») n'est pas
    // une nouvelle consigne : si ce tour est encore en vol, on attend CE tour ;
    // s'il est fini, on rend sa réponse. Sinon OpenWebUI relance à chaque
    // rafraîchissement et le fil reste bloqué sur une réponse inachevée.
    const replay = await replayTurn(turns, input.chatId, signatures)
    if (replay !== null) {
      return textCompletion(reply, {
        model: input.model,
        stream: input.stream,
        content: replay.text,
        reasoning: replay.reasoning,
      })
    }

    const verdict = compareThread(bindings.signatures(input.chatId), signatures)
    if (verdict === 'regeneration') {
      // Le cache du pont ne survit pas à un redémarrage : on relit alors la
      // réponse dans le transcript de la CLI, re-rendue par le code courant
      // (c'est ce qui fait apparaître les liens de suggestions sur un tour
      // d'avant la mise à jour). Aucun tour lancé, aucun quota consommé.
      const projectPath = input.chatId === null ? null : bindings.get(input.chatId)
      const chatId = input.chatId
      const replayed =
        projectPath === null || chatId === null
          ? null
          : transcriptAnswer({
              profileDir,
              projectPath,
              prompt: input.prompt,
              followupUrl: chatId.startsWith('orca-pi-')
                ? null
                : prompt => followupLink(chatId, Date.now(), prompt),
            })
      if (replayed !== null) {
        // Pas de mise en cache : relire le transcript à chaque régénération
        // remet des jetons frais aux liens de suggestions (ils durent 10 min).
        journal.write('turn_replayed', { chatId: input.chatId })
        return textCompletion(reply, {
          model: input.model,
          stream: input.stream,
          content: replayed,
        })
      }
      return reply.code(409).send(
        errorBody(
          'régénération refusée : la réponse vient d’une session Freebuff déjà lancée, que le pont ' +
            "ne rejoue pas. Aucun tour n'a été lancé ; écris un nouveau message. Un simple " +
            'changement de modèle prend effet au prochain lancement de la CLI (redémarre le pont).',
          'regeneration_refused',
        ),
      )
    }
    return agentCompletion(
      host,
      bindings,
      journal,
      turns,
      turnLog,
      notifier,
      {
        model: input.model,
        stream: input.stream,
        prompt: input.prompt,
        chatId: input.chatId,
        projectPath: bound,
        choice,
        signatures,
        account: profileDir,
        rotation: input.rotation,
        resolveChoice: account => resolveModelChoice(input.model, account),
        askTool: input.askTool,
        resumeRef: bindings.resumeRef(input.chatId),
        messages: input.messages,
        taskCall: input.taskCall,
      },
      reply,
    )
  }

  if (isNewProjectModel(input.model)) {
    if (!input.prompt.trim()) {
      return reply.code(400).send(errorBody('envoie un chemin absolu vers un dossier.', 'empty_message'))
    }

    const verdict = normalizeProjectPath(input.prompt)
    if (!verdict.ok) {
      return reply.code(400).send({
        ...errorBody(verdict.reason, 'invalid_project_path'),
        recent: bindings.recent(),
      })
    }

    try {
      bindings.set(input.chatId, verdict.path)
    } catch (error) {
      return reply
        .code(503)
        .send(errorBody(error instanceof Error ? error.message : String(error), 'bindings_unreadable'))
    }

    console.log(`[binding] chat=${input.chatId} projet=${verdict.path}`)
    journal.write('binding', { chatId: input.chatId, projectPath: verdict.path })
    return textCompletion(reply, {
      model: input.model,
      stream: input.stream,
      content:
        `Projet lié : \`${verdict.path}\`.\n\n` +
        "Envoie ton message : l'agent travaillera dans ce dossier, dans une session Freebuff " +
        'gardée ouverte pour ce chat. Chaque projet a la sienne, et plusieurs chats sur des ' +
        'projets différents peuvent tourner en parallèle. Lier un chat ne consomme aucun tour.\n\n' +
        '**`/import`** liste les conversations déjà faites sur ce projet ; `/import 2` en affiche ' +
        'une et le message suivant la reprend côté Freebuff (aucun tour pour l\'affichage).',
    })
  }

  return reply.code(400).send({
    ...errorBody(
      "ce chat n'est lié à aucun projet. Choisis le modèle « Freebuff · Nouveau projet » " +
        'puis envoie un chemin absolu, par exemple D:/code/mon-projet.',
      'chat_unbound',
    ),
    recent: bindings.recent(),
  })
}

async function agentCompletion(
  host: SessionHost,
  bindings: Bindings,
  journal: Journal,
  turns: TurnCache,
  turnLog: TurnLog,
  notifier: Notifier,
  input: {
    model: string
    stream: boolean
    prompt: string
    chatId: string
    projectPath: string
    /** Sélection à écrire avant le lancement, ou `null` pour ne rien changer. */
    choice: ModelChoice | null
    /** Compte de la session (profil CLI), jamais le global figé. */
    account: string
    /** Rotation automatique sur `quota_exhausted`, ou `null`. */
    rotation: ((from: string) => string | null) | null
    /** Relit le modèle chez un autre compte (rotation), s'il est fourni. */
    resolveChoice?: (account: string) => ModelChoice | null
    /** Signature du fil envoyé : enregistrée seulement si le tour aboutit. */
    signatures: string[]
    /** Répondre par la carte native plutôt que par du texte numéroté. */
    askTool: boolean
    /** Conversation à reprendre avant ce tour (`/import`), ou `null`. */
    resumeRef: string | null
    /** Fil OpenWebUI complet : sert à rejouer le contexte dans une CLI neuve. */
    messages: ChatMessage[]
    /** Appel interne d'OpenWebUI : hors conversation (voir `isTaskCall`). */
    taskCall: boolean
  },
  reply: FastifyReply,
): Promise<unknown> {
  if (!input.prompt.trim()) {
    return reply.code(400).send(errorBody('message utilisateur vide', 'empty_message'))
  }

  let model = input.choice ?? undefined
  const continueRef = input.resumeRef ?? undefined
  let account = input.account
  /** La session de CETTE conversation : le dossier seul ne l'identifie plus. */
  const ref = sessionRef(input.chatId, input.projectPath)

  /**
   * Ce qui sera réellement écrit dans la CLI.
   *
   * Une CLI NEUVE n'a pas le fil : il vivait dans la précédente. On le rejoue
   * pour la première consigne d'une session fraîche (bascule de compte,
   * redémarrage du pont, session morte relancée), sauf si la session REPREND
   * une conversation de la CLI (`--continue`), qui porte déjà son contexte.
   */
  let prompt = input.prompt
  /** Images écrites pour CE tour : leur chemin part aussi dans la mémoire. */
  let savedImages: SavedImage[] = []

  // Les images voyagent hors de la TUI (elle n'expose aucune API pour ça) :
  // on les écrit dans le projet et on nomme les fichiers dans la consigne.
  // L'outil `read` de la CLI affiche les images, donc l'agent les voit.
  if (!input.taskCall) {
    const images = trailingUserImages(input.messages)
    if (images.length > 0) {
      try {
        savedImages = saveImages(input.projectPath, input.chatId, images)
        prompt = promptWithImages(prompt, savedImages)
        journal.write('images_attached', { chatId: input.chatId, count: savedImages.length })
      } catch (error) {
        journal.write('images_failed', {
          chatId: input.chatId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /**
   * Lien d'une suggestion de suite (`suggest_followups`) : cliquer envoie à
   * la CLI le prompt qu'elle a préparé, sans le recopier.
   *
   * L'horodatage du jeton est figé au PREMIER rendu du tour : le flux et le
   * rendu final doivent produire exactement la même URL, sinon le texte final
   * ne prolongerait plus ce qui est déjà parti. Il démarre donc quand les
   * liens apparaissent, pas au début d'un tour qui peut durer une heure.
   */
  let followupAt: number | null = null
  // Un chat Pi/Orca n'a pas de page de chat : un lien y ouvrirait le
  // navigateur au lieu d'envoyer la suite, donc ses suites partent en clair.
  const followupUrl: FollowupUrl | null = input.chatId.startsWith('orca-pi-')
    ? null
    : (prompt: string): string => {
        followupAt ??= Date.now()
        return followupLink(input.chatId, followupAt, prompt)
      }

  /**
   * Lance le tour et le rend visible à `replayTurn` : un rechargement pendant le
   * tour attend CE tour au lieu d'en lancer un second (une TUI n'a qu'une zone
   * de saisie, et un second prompt consommerait un tour de plus).
   */
  const runTurn = (
    onDelta: (text: string) => void,
    onThought?: (text: string) => void,
  ): Promise<TurnResult> => {
    const run = host.use(
      ref,
      session => session.send(prompt, onDelta, onThought, { followupUrl }),
      model,
      continueRef,
      account,
      // `ready()` a déjà rouvert une session morte ; si une autre CLI du même
      // compte l'a tuée entre-temps, une consigne utilisateur la rouvre encore
      // au lieu de rendre « session terminée » sans lancer de tour.
      !input.taskCall,
    )
    // Le fil n'entre dans la CLI qu'une fois ce tour ACCEPTÉ : un appel interne
    // d'OpenWebUI ne doit pas consommer la reprise du message suivant.
    if (!input.taskCall) run.then(() => host.markThreadFed(ref), () => undefined)
    turns.inFlight.set(input.chatId, { signatures: input.signatures, result: run })
    const clear = (): void => {
      if (turns.inFlight.get(input.chatId)?.result === run) turns.inFlight.delete(input.chatId)
    }
    run.then(clear, clear)
    return run
  }

  // Un refus ne doit pas enregistrer la signature : l'utilisateur doit pouvoir
  // réessayer la même consigne après avoir corrigé la cause.
  const record = (result: TurnResult): void => {
    // `question` compte : le message suivant répond à la question, il prolonge
    // donc bien le fil (sans quoi il serait refusé comme une régénération).
    if (result.finish !== 'ok' && result.finish !== 'timeout' && result.finish !== 'question') return
    if (result.text) {
      turns.answers.set(input.chatId, {
        signatures: input.signatures,
        text: result.text,
        reasoning: result.reasoning,
      })
    }
    try {
      bindings.recordTurn(input.chatId, input.signatures)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[signature] non enregistrée pour ${input.chatId} : ${message}`)
      journal.write('signature_error', { chatId: input.chatId, message })
    }
    // Mémoire du chat : la consigne telle que l'utilisateur l'a écrite (avec
    // le chemin de ses images) et la réponse VISIBLE de l'agent. Elle sera
    // rejouée dans la prochaine CLI neuve.
    if (!input.taskCall) {
      try {
        const userTurn: ArchivedTurn = {
          role: 'user',
          text: input.prompt,
          ...(savedImages.length > 0 ? { images: savedImages.map(image => image.path) } : {}),
        }
        chatArchive.append(
          input.chatId,
          result.text ? [userTurn, { role: 'assistant', text: result.text }] : [userTurn],
        )
      } catch (error) {
        journal.write('archive_failed', {
          chatId: input.chatId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    // La conversation que ce chat vient d'utiliser : `/recover` doit lire la
    // sienne, pas celle d'un autre chat du même projet. Jamais bloquant.
    const usedChatRef =
      host.statuses().find(status => status.key === ref.key)?.chatRef ?? null
    if (usedChatRef !== null) {
      try {
        bindings.recordChatRef(input.chatId, usedChatRef)
      } catch (error) {
        journal.write('chat_ref_error', {
          chatId: input.chatId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /**
   * Fin commune aux deux modes (flux et non-flux) : lien Continuer pour une
   * session terminée, trace dans `turns.jsonl`, indicateur d'onglet.
   *
   * Le lien est ajouté AVANT `record` et avant le filet de fin de flux : le
   * texte streamé doit se prolonger exactement par ce qui est envoyé.
   */
  const finishTurn = (result: TurnResult): TurnResult => {
    if (result.finish === 'session_ended') {
      const token = signActionToken(config.apiKey, input.chatId)
      const url = `http://127.0.0.1:${String(config.port)}/a/continue?t=${encodeURIComponent(token)}`
      result.text = `${result.text}\n\n**[Continuer](${url})** — ou écris \`continue\` dans le chat.`
    }
    const record = recordOf({
      chatId: input.chatId,
      projectPath: input.projectPath,
      outcome: result.finish,
      failure: result.failure ?? null,
    })
    turnLog.append(record)
    turns.attention.set(input.chatId, { at: Date.now(), outcome: result.finish })
    notifier.notify(record, result.failure?.message ?? null)
    return result
  }

  /**
   * Ouvre la session, et bascule UNE fois si le compte choisi est épuisé.
   *
   * La rotation ne s'applique qu'au refus à l'OUVERTURE : aucun tour n'a été
   * lancé, donc réessayer ne duplique rien. Jamais de boucle : un seul essai.
   */
  const readyWithRotation = async () => {
    try {
      return await host.ready(ref, model, continueRef, !input.taskCall, account)
    } catch (error) {
      if (
        !(error instanceof SessionRefused) ||
        error.code !== 'quota_exhausted' ||
        input.rotation === null
      ) {
        throw error
      }
      const fallback = input.rotation(account)
      if (fallback === null) throw error
      account = fallback
      model = input.resolveChoice?.(fallback) ?? undefined
      return await host.ready(ref, model, continueRef, !input.taskCall, account)
    }
  }

  try {
    // Une consigne de l'utilisateur rouvre une CLI morte ; un appel interne
    // d'OpenWebUI (titre, RAG) non : il consommerait une session en silence.
    const status = await readyWithRotation()
    // Ce qui décide d'une reprise, pour ne pas deviner après coup : un journal
    // sans `context_replay` dit lequel des trois a manqué.
    journal.write('session_ready', {
      chatId: input.chatId,
      threadFed: status.threadFed,
      resumeRef: continueRef ?? null,
      taskCall: input.taskCall,
      account,
    })
    // Le fil manque tant que cette CLI n'a reçu aucune consigne de CONVERSATION.
    // `chatRef` ne suffit pas : un appel interne d'OpenWebUI (RAG, titre) ouvre
    // la session et le pose, puis la vraie consigne partait sans aucun contexte.
    if (!input.taskCall && !status.threadFed && continueRef === undefined) {
      // Le fichier du chat est la référence : il survit au redémarrage du
      // pont et à une bascule de compte, là où l'historique du client peut
      // manquer. Les messages de la requête restent le repli.
      const archivedTurns = chatArchive.turns(input.chatId)
      const archived = contextFromArchive(prompt, archivedTurns, MAX_PROMPT_CHARS)
      const replayed = archived ?? promptWithContext(prompt, input.messages, MAX_PROMPT_CHARS)
      if (replayed !== null) {
        prompt = replayed
        // Premier passage après l'arrivée de la mémoire : le fil antérieur du
        // client est semé dans le fichier, pour que le prochain redémarrage
        // n'ait plus besoin de lui et garde tout l'historique.
        if (archived === null) {
          const seeded = priorTurns(input.messages)
          if (seeded.length > 0) {
            try {
              chatArchive.append(input.chatId, seeded)
            } catch (error) {
              journal.write('archive_failed', {
                chatId: input.chatId,
                message: error instanceof Error ? error.message : String(error),
              })
            }
          }
        }
        journal.write('context_replay', {
          chatId: input.chatId,
          messages: archived === null ? input.messages.length : archivedTurns.length,
          source: archived === null ? 'request' : 'archive',
          chars: prompt.length,
        })
      }
    }
  } catch (error) {
    if (error instanceof SettingsUnreadable) {
      return reply.code(400).send(errorBody(error.message, 'settings_unreadable'))
    }
    if (error instanceof SessionStuck) {
      return reply.code(503).send(errorBody(error.message, 'session_stuck'))
    }
    if (error instanceof SessionRefused) {
      return reply
        .code(refusalStatus(error.code))
        .send(errorBody(error.message, error.code))
    }
    if (error instanceof SessionGone) {
      journal.write('session_gone', { chatId: input.chatId, taskCall: input.taskCall })
      return reply.code(503).send(errorBody(error.message, 'session_gone'))
    }
    if (error instanceof TooManySessions) {
      return reply.code(429).send(errorBody(error.message, 'too_many_sessions'))
    }
    throw error
  }

  const id = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)

  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: input.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })

  if (!input.stream) {
    const result = finishTurn(await runTurn(() => {}))
    if (result.finish === 'stopped') {
      return reply
        .code(409)
        .send(errorBody('tour arrêté : la session Freebuff a été fermée.', 'stopped'))
    }
    if (!result.text && result.finish !== 'ok') {
      return reply
        .code(refusalStatus(result.refusal))
        .send(errorBody(`tour non abouti (${result.finish})`, result.finish))
    }
    record(result)

    if (result.finish === 'question' && result.panel !== null && result.panel !== undefined) {
      turns.panels.set(input.chatId, result.panel)
      turns.stages.set(input.chatId, 0)
    }

    const toolCall = input.askTool && result.finish === 'question' ? panelArguments(result.panel) : null
    if (toolCall !== null) {
      return reply.send({
        id,
        object: 'chat.completion',
        created,
        model: input.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              // Le texte écrit avant la question voyage avec la carte : elle ne
              // porte que la question, donc sans lui il était perdu.
              content: result.head ?? '',
              tool_calls: [
                {
                  id: `call_${crypto.randomUUID()}`,
                  type: 'function',
                  function: { name: ASK_TOOL, arguments: JSON.stringify(toolCall) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
    }

    return reply.send({
      id,
      object: 'chat.completion',
      created,
      model: input.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: result.text,
            ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }

  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })

  let closed = false
  let finished = false
  reply.raw.on('close', () => {
    closed = true
    // Page rechargée pendant le tour : on laisse le tour FINIR au lieu de
    // tuer la session. Il est déjà lancé (le quota est consommé) ; le tuer
    // perdait la réponse et laissait OpenWebUI relancer à chaque
    // rafraîchissement. La réponse est gardée et rejouée à la reconnexion.
    if (finished) return
    journal.write('turn_detached', { chatId: input.chatId })
    // Pi (Orca) n'attend plus rien après son Stop : sans interruption la CLI
    // continuerait à travailler et à consommer le quota pour une réponse que
    // personne ne lira. OpenWebUI garde le tour au bout (réponse rejouée).
    if (isPiChatId(input.chatId) && host.interrupt(ref)) {
      journal.write('turn_interrupted', { chatId: input.chatId })
    }
  })

  const send = (payload: Record<string, unknown>): void => {
    if (!closed) reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`)
  }

  send(chunk({ role: 'assistant', content: '' }))

  // Pendant la réflexion, la TUI n'affiche encore aucun texte de réponse : sans
  // cet indicateur, OpenWebUI reste muet. Il part UNE fois, et seulement si
  // aucun texte n'est arrivé avant : sinon il s'insérerait au milieu de la
  // réponse, puisque le flux progressif commence en même temps.
  let contentSeen = false
  const activity = setTimeout(() => {
    if (closed || finished || contentSeen) return
    send(chunk({ content: '_Tour en cours — Freebuff travaille…_\n\n' }))
  }, config.activityAfterMs)
  activity.unref()

  let streamedText = ''
  let streamedReasoning = ''
  try {
    const result = finishTurn(
      await runTurn(
        delta => {
        if (!contentSeen) {
          contentSeen = true
          clearTimeout(activity)
        }
        streamedText += delta
        send(chunk({ content: delta }))
      },
      // La réflexion part dans `reasoning_content` : OpenWebUI l'affiche
      // repliée au-dessus de la réponse, au lieu de la mélanger au texte.
        thought => {
          streamedReasoning += thought
          send(chunk({ reasoning_content: thought }))
        },
      ),
    )
    record(result)

    if (result.finish === 'question' && result.panel !== null && result.panel !== undefined) {
      turns.panels.set(input.chatId, result.panel)
      turns.stages.set(input.chatId, 0)
    }

    // Filet : le tour peut rendre du texte sans l'avoir émis en delta (le
    // transcript est écrit d'un coup, S1). On envoie le reste — jamais en
    // double, et seulement si le texte prolonge exactement ce qui est parti.
    if (result.reasoning.length > streamedReasoning.length && result.reasoning.startsWith(streamedReasoning)) {
      send(chunk({ reasoning_content: result.reasoning.slice(streamedReasoning.length) }))
    }
    const toolCall = input.askTool && result.finish === 'question' ? panelArguments(result.panel) : null
    if (toolCall !== null) {
      // Le préambule (texte écrit avant la question) part comme contenu : la
      // carte ne porte que la question, donc sans lui il était perdu (vu en
      // réel le 23/10). Rien n'est renvoyé s'il est déjà parti en pas-à-pas.
      if (result.head !== undefined && result.head.startsWith(streamedText) && result.head.length > streamedText.length) {
        send(chunk({ content: result.head.slice(streamedText.length) }))
        streamedText = result.head
      }
      // La carte native d'OpenWebUI porte la question, les options et leurs
      // descriptions ; la réponse reviendra en message `tool`.
      send(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: `call_${crypto.randomUUID()}`,
              type: 'function',
              function: { name: ASK_TOOL, arguments: JSON.stringify(toolCall) },
            },
          ],
        }),
      )
    } else if (result.finish === 'question') {
      // La question est écrite par le pont, pas par l'agent : elle n'est jamais
      // dans le flux de l'écran. Le préambule, lui, est déjà parti en pas-à-pas
      // quand il était disponible : on n'ajoute que ce qui manque, jamais deux
      // fois le même texte.
      const missing = result.text.startsWith(streamedText)
        ? result.text.slice(streamedText.length)
        : `\n\n${result.text}`
      send(chunk({ content: missing }))
    } else if (result.text.length > streamedText.length && result.text.startsWith(streamedText)) {
      send(chunk({ content: result.text.slice(streamedText.length) }))
    }
    finished = true

    if (toolCall !== null) {
      send(chunk({}, 'tool_calls'))
    } else if (result.finish === 'stopped') {
      send(chunk({ content: '\n\n_(tour arrêté : la session Freebuff a été fermée)_' }))
      send(chunk({}, 'stop'))
    } else if (result.finish === 'refused' && result.refusal !== null) {
      // Le refus a un code précis (modèle trop cher, sessions, modèles) : son
      // message explique quoi faire. « tour non abouti (refused) » ne dit rien.
      send(errorBody(REFUSAL_MESSAGES[result.refusal], result.refusal))
    } else if (result.finish === 'refused' || result.finish === 'died' || result.finish === 'not_accepted') {
      send(errorBody(`tour non abouti (${result.finish})`, result.finish))
    } else {
      if (result.finish === 'timeout') {
        send(
          chunk({
            content:
              '\n\n_(plus rien reçu de Freebuff : le tour est peut-être bloqué dans la CLI — ' +
              "renvoie un message pour relancer)_",
          }),
        )
      }
      send(chunk({}, 'stop'))
    }
  } catch (error) {
    finished = true
    send(errorBody(error instanceof Error ? error.message : String(error), 'turn_failed'))
  } finally {
    clearTimeout(activity)
  }

  if (!closed) {
    reply.raw.write('data: [DONE]\n\n')
    reply.raw.end()
  }
  return reply
}

export interface BridgeOverrides {
  /** Ouvre la session : remplacé par une session factice dans les tests HTTP. */
  openSession?: (
    projectDir: string,
    continueRef: string | undefined,
    profileDir: string,
  ) => Promise<AgentSession>
  /** Sonde de quota : remplacée dans les tests, qui ne lancent aucune TUI. */
  quotaProbe?: (options: { bin: string; profileDir: string; cwd: string }) => Promise<{
    quota: { found: boolean; remainingHours: number | null; totalHours: number | null; exhausted: boolean }
    refusal: string | null
  } | null>
  bindingsFile?: string
  /** Fichier des comptes par chat (les tests partent d'un état vierge). */
  accountsFile?: string
  /** Fichier des défauts de compte par workspace (comme `accountsFile`). */
  workspaceAccountsFile?: string
  /** Cache de quotas injecté (tests : aucune sonde réelle, horloge pilotée). */
  quotaCache?: ProfileQuotaCache
  /** Intervalle du cycle de mesure (les tests le désactivent avec 0). */
  quotaRefreshMs?: number
  /** Démarre le cycle de mesure au lancement. Faux dans les tests HTTP. */
  autoQuotaRefresh?: boolean
  /** Binaire affiché par le diagnostic (les tests simulent un binaire absent). */
  freebuffBin?: string
  /** Profil affiché par le diagnostic (les tests simulent un profil absent). */
  profileDir?: string
  /** Limite de sessions vivantes (les tests veulent un refus sans ouvrir trois projets). */
  maxSessions?: number
  /** Délai de fermeture d'une session inactive (`0` désactive, tests). */
  sessionIdleMs?: number
  /** Toast de fin de tour : remplacé dans les tests, qui n'envoient rien au bureau. */
  notify?: (toast: Toast) => void
  /** Démarre l'import périodique (PRD US-05). Faux dans les tests HTTP. */
  autoImport?: boolean
  /** Planificateur injecté (tests) : ses cycles sont pilotés par le test. */
  importScheduler?: ImportScheduler
}

/** Code d'erreur lu dans un corps de refus, pour le diagnostic. */
function refusalCodeOf(payload: unknown): string {
  if (typeof payload !== 'string') return 'unknown'
  try {
    const parsed = JSON.parse(payload) as { error?: { code?: unknown } }
    return typeof parsed.error?.code === 'string' ? parsed.error.code : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Intervalle minimal entre deux relectures du quota dans une session.
 *
 * La barre d'OpenWebUI appelle `/api/quota` en boucle : sans ce plancher, le
 * pont taperait `/model` dans la TUI à chaque passage. Une heure de quota ne
 * bouge qu'à la fin d'un tour, donc relire plus souvent n'apprend rien.
 */
const QUOTA_REFRESH_MS = 5 * 60_000

/** Relit la dernière lecture de quota ; un fichier absent ou douteux ne bloque pas. */
function loadQuotaSnapshot(file: string): QuotaSnapshot | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<QuotaSnapshot>
    const hours = (value: unknown): boolean => value === null || typeof value === 'number'
    if (
      !hours(parsed.remainingHours) ||
      !hours(parsed.totalHours) ||
      typeof parsed.exhausted !== 'boolean' ||
      typeof parsed.at !== 'number' ||
      (parsed.source !== 'session' && parsed.source !== 'probe')
    ) {
      return null
    }
    return parsed as QuotaSnapshot
  } catch {
    return null
  }
}

/** Compte explicite d'un chat, ou repli global. */
interface ResolvedAccount {
  path: string
  name: string
  /** Un pin de chat ou un défaut de workspace a tranché. */
  explicit: boolean
  origin: 'chat' | 'workspace' | null
  source: AccountSource | null
}

export function buildServer(overrides: BridgeOverrides = {}): FastifyInstance {
  /**
   * Profil supervisé — MUTABLE depuis la bascule (`POST /api/profile`).
   *
   * Une seule valeur : la CLI ne change pas de compte à chaud, donc une
   * bascule ferme toutes les sessions et les suivantes s'ouvrent ailleurs.
   * Tout ce qui lit un fichier de profil (settings, quota, historique) passe
   * par ici, jamais par `config.profileDir` figé au démarrage.
   */
  let currentProfile = overrides.profileDir ?? config.profileDir
  const settingsFor = (): ModelSettings => new ModelSettings(path.join(currentProfile, 'settings.json'))
  const journal = new Journal({ dir: path.join(config.dataDir, 'logs') })
  const host = new SessionHost(
    overrides.openSession ??
      (async (projectDir, continueRef, profileDir) => {
        const session = await FreebuffSession.start({
          projectDir,
          // Le compte de la session : `SessionHost` passe celui de la CLI qui
          // naît — une session restée sur l'ancien compte ne le suit pas.
          profileDir,
          // Résolu à chaque ouverture : une bascule change de profil, donc de
          // binaire, sans redémarrer le pont.
          bin: resolveFreebuffBin(profileDir),
          continueRef,
        })
        journal.write('cli_spawn', { pid: session.pid, projectDir, profileDir, continueRef: continueRef ?? null })
        return session
      }),
    // Écriture paresseuse : le modèle s'écrit chez le profil de la session qui
    // RELANCE, jamais dans celui d'un autre compte.
    { set: (choice, profileDir) => new ModelSettings(path.join(profileDir, 'settings.json')).set(choice) },
    {
      // Une bascule de modèle ferme puis relance la CLI : c'est une session de
      // quota qui s'arrête, ça doit rester lisible dans le journal.
      onModelSwitch: (from, to, pid) => journal.write('model_switch', { from, to, pid }),
      // Reprendre une conversation la relance aussi, avec `--continue`.
      onResume: (ref, pid) => journal.write('session_resume', { ref, pid }),
      // Le pont rend lui-même le slot d'une CLI sans tour : tracer la fermeture
      // (ou le processus qui a résisté) pour expliquer la limite de sessions.
      onIdleClose: (status, stopped) => {
        journal.write('session_idle_close', {
          chatId: status.chatRef,
          key: status.key,
          pid: status.pid,
          ok: stopped.ok,
          remaining: stopped.remaining,
          account: status.account,
        })
        if (stopped.remaining) {
          console.error(`[idle] le processus ${String(status.pid)} survit à taskkill`)
        }
      },
    },
    // La limite se compte PAR COMPTE : chaque profil garde ses propres slots.
    {
      limit: overrides.maxSessions ?? config.maxSessions,
      account: () => currentProfile,
      idleMs: overrides.sessionIdleMs ?? config.sessionIdleMs,
    },
  )
  const bindings = new Bindings(overrides.bindingsFile ?? path.join(config.dataDir, 'bindings.json'))
  /**
   * Comptes par chat et par workspace.
   *
   * Le compte d'un chat Pi ne vit plus seulement dans `currentProfile` : il est
   * retenu ici, et survit au redémarrage du pont. Le défaut de workspace ne
   * s'applique qu'aux chats Pi (`orca-pi-`), jamais aux chats OpenWebUI.
   */
  const chatAccounts = new AccountStore(
    overrides.accountsFile ?? path.join(config.dataDir, 'chat-accounts.json'),
  )
  const workspaceAccounts = new AccountStore(
    overrides.workspaceAccountsFile ?? path.join(config.dataDir, 'workspace-accounts.json'),
  )
  const bin = (): string => overrides.freebuffBin ?? resolveFreebuffBin(currentProfile)

  /**
   * Import périodique : les nouvelles conversations du disque apparaissent
   * dans OWUI sans commande. Le client est recréé à chaque cycle pour qu'une
   * clé OWUI ajoutée après le démarrage soit prise en compte, et le `bindings`
   * est celui du pont : un chat importé est immédiatement reprenable.
   */
  const importFile = path.join(config.dataDir, 'imports.json')
  const runImportCycle = async (): Promise<void> => {
    const apiKey = resolveOwuiKey(config.dataDir)
    if (apiKey === null) {
      throw new Error('clé API OWUI absente (data/owui-key.txt) : import suspendu')
    }
    const outcome = await runImport({
      dataFile: importFile,
      profiles: profileList(process.env.BRIDGE_IMPORT_PROFILES, os.homedir(), currentProfile),
      client: createOwuiClient({ baseUrl: config.owuiBaseUrl, apiKey }),
      model: process.env.BRIDGE_IMPORT_MODEL?.trim() || DEFAULT_ARCHIVE_MODEL,
      currentProfile,
      bindings,
    })
    journal.write('import_cycle', {
      scanned: outcome.report.scanned,
      created: outcome.report.created,
      updated: outcome.report.updated,
      stale: outcome.report.stale,
      errors: outcome.report.errors.length,
    })
  }
  const importScheduler =
    overrides.importScheduler ??
    new ImportScheduler({
      intervalMs: overrides.autoImport === true ? config.importIntervalMs : 0,
      run: runImportCycle,
      onError: error => {
        journal.write('import_cycle_failed', {
          message: error instanceof Error ? error.message : String(error),
        })
      },
    })
  const importSnapshot = (): ImportHealth => {
    const base = importHealth(importFile)
    return {
      ...base,
      enabled: importScheduler.enabled,
      intervalMs: importScheduler.intervalMs,
      lastRunAt: importScheduler.lastRunAt ?? base.lastRunAt,
      lastError: importScheduler.lastError ?? base.lastError,
    }
  }
  /** Tours du processus : ni réponse rejouée, ni prompt relancé par erreur. */
  const turns: TurnCache = {
    answers: new Map(),
    inFlight: new Map(),
    panels: new Map(),
    stages: new Map(),
    attention: new Map(),
  }
  /** Journal append-only des tours, et jetons d'action déjà consommés. */
  const turnLog = new TurnLog(path.join(config.dataDir, 'turns.jsonl'))
  /** Toast de fin de tour : réel sur Windows, silencieux dans les tests. */
  const notifier = new Notifier(overrides.notify ?? null)
  const usedActionTokens = new Set<string>()

  // Dernier refus depuis le démarrage : assez pour diagnostiquer, sans écrire
  // de fichier supplémentaire.
  let lastRefusal: RefusalRecord | null = null

  /** Identité du modèle réellement lancé, clé prioritaire comme dans la CLI. */
  const activeModel = (): string | null => {
    const written = settingsFor().readChoice()
    return written === null ? null : written.key ?? written.id
  }

  /**
   * Dernier quota LU (jamais estimé) : bandeau d'une session ou sonde.
   *
   * `source` et `at` permettent de juger la fraîcheur : le pont ne relance pas
   * de TUI tout seul, il ne fait que conserver la dernière lecture.
   */
  /**
   * Dernière lecture connue, rechargée au démarrage.
   *
   * Sans ce fichier, la barre de quota d'OpenWebUI perdait son chiffre à chaque
   * relance du pont (la lecture ne vivait qu'en mémoire). `at` et `source`
   * restent dans la réponse : l'interface affiche l'âge de la lecture.
   */
  const quotaFile = path.join(config.dataDir, 'quota.json')
  let quotaReading: QuotaSnapshot | null = loadQuotaSnapshot(quotaFile)
  let quotaProbing = false
  const readQuota = overrides.quotaProbe ?? probeQuota
  const quotaSnapshot = (view: QuotaView, source: 'session' | 'probe'): QuotaSnapshot => ({
    remainingHours: view.remainingHours,
    totalHours: view.totalHours,
    exhausted: view.exhausted,
    at: Date.now(),
    source,
  })
  /** Enregistre la lecture : la barre la retrouve au prochain démarrage. */
  const rememberQuota = (view: QuotaView, source: 'session' | 'probe'): void => {
    quotaReading = quotaSnapshot(view, source)
    try {
      fs.writeFileSync(quotaFile, JSON.stringify(quotaReading), 'utf8')
    } catch {
      // Disque indisponible : la barre marche encore pour cette exécution.
    }
  }

  /**
   * Relit le quota du compte dans une session VIVANTE, en tapant `/model`.
   *
   * Le bandeau d'ouverture d'une session ne bouge plus : elle continuait donc
   * à annoncer les heures du démarrage après plusieurs tours. Le panneau
   * `/model` écrit le bilan courant ; on le lit puis on le referme. Aucun tour
   * consommé, aucun modèle changé, aucune TUI lancée (la session existe déjà),
   * une seule relecture à la fois et pas plus d'une par `QUOTA_REFRESH_MS` :
   * `/api/quota` est appelé en boucle par la barre.
   */
  let quotaRefreshAt = 0
  let quotaRefreshing = false
  const refreshQuotaInSession = (ref: SessionRef): void => {
    if (quotaRefreshing) return
    if (Date.now() - quotaRefreshAt < QUOTA_REFRESH_MS) return
    quotaRefreshAt = Date.now()
    quotaRefreshing = true
    void host
      .useExisting(ref, session => session.refreshQuota?.() ?? Promise.resolve(null))
      .then(view => {
        if (view !== null && view.found) rememberQuota(view, 'session')
      })
      .catch(error => {
        journal.write('quota_refresh_failed', {
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        quotaRefreshing = false
      })
  }

  const healthSnapshot = (): HealthSnapshot => {
    // Un import manuel peut avoir écrit `bindings.json` : le compte affiché
    // doit être celui du disque, pas celui chargé au démarrage.
    bindings.refresh()
    return {
      ok: true,
      stub: config.stub,
      import: importSnapshot(),
      cli: cliStatus(bin()),
      profileDir: { path: currentProfile, exists: fs.existsSync(currentProfile) },
      // La CLI lit `freebuffModelKey` avant `freebuffModel` : c'est la clé qui
      // nomme le modèle réellement lancé.
      model: activeModel(),
      modelCost: modelCost(activeModel()),
      quota: quotaReading,
      models: listExposedModels(currentProfile).length,
      captureDir: config.captureDir,
      capture: config.capture,
      projectsRoot: config.projectsRoot,
      bindings: bindings.count(),
      bindingsError: bindings.readError,
      session: host.status(),
      sessions: host.statuses(),
      lastRefusal,
    }
  }

  /** Mesures déposées par la sonde de lancement, ou `null`. */
  const readProfileReport = (): ProfileReport | null => {
    try {
      return parseProfileReport(fs.readFileSync(profilesFile(config.dataDir), 'utf8'))
    } catch {
      return null
    }
  }

  /**
   * Snapshot de quotas : mesuré au démarrage puis toutes les 30 minutes.
   *
   * Aucune route ne sonde : ouvrir une TUI à chaque `/api/profiles` prendrait
   * 45 s et lancerait des processus pour rien. Le cycle écrit le même
   * `profiles.json` que le lanceur, avec sa date ; les routes le lisent.
   */
  /** Une mesure de profil, sans second essai (le cycle ajoute le sien). */
  const readProfileQuota = async (candidate: string): Promise<ProfileQuota> => {
    const result = await readQuota({
      bin: resolveFreebuffBin(candidate),
      profileDir: candidate,
      cwd: path.join(config.dataDir, 'quota-probe'),
    })
    const found = result?.quota.found === true
    return {
      profile: candidate,
      remainingHours: found ? result.quota.remainingHours : null,
      totalHours: found ? result.quota.totalHours : null,
    }
  }

  const quotaCache =
    overrides.quotaCache ??
    new ProfileQuotaCache({
      intervalMs: overrides.quotaRefreshMs ?? config.quotaRefreshMs,
      discover: () => discoverProfiles(path.dirname(currentProfile)),
      probe: profile =>
        // Même règle que le lanceur : une mesure ambiguë (rien lu, ou 0/0) est
        // redemandée UNE fois ; une mesure lisible n'est jamais redemandée.
        probeProfile(profile, readProfileQuota, 1_500),
      probeOnce: readProfileQuota,
      live: account => {
        if (!host.hasLiveSession(account)) return { alive: false, quota: null }
        const view = host.liveQuota(account)
        return {
          alive: true,
          quota:
            view === null
              ? null
              : {
                  profile: account,
                  remainingHours: view.remainingHours,
                  totalHours: view.totalHours,
                },
        }
      },
      read: readProfileReport,
      write: report => {
        const file = profilesFile(config.dataDir)
        // « Fichier illisible jamais réécrit » : une mesure ne doit pas
        // effacer un rapport qu'un humain pourrait réparer à la main.
        if (readProfileReport() === null) {
          let exists = true
          try {
            fs.statSync(file)
          } catch {
            exists = false
          }
          if (exists) throw new Error(`${path.basename(file)} illisible : réécriture refusée`)
        }
        writeProfileReport(file, report)
      },
      onError: error =>
        journal.write('quota_cycle_failed', {
          message: error instanceof Error ? error.message : String(error),
        }),
    })

  /**
   * Profils que la bascule peut proposer.
   *
   * La détection du LANCEMENT (`scripts/pick-profile.ts` → `profiles.json`)
   * donne les heures sans relancer de TUI. À défaut de rapport, les profils
   * voisins du profil courant sont proposés SANS heures : jamais une valeur
   * inventée. `credentials.json` n'est que testé en existence — son contenu
   * n'est jamais lu (PRD §3.2).
   */
  const knownProfiles = (): ProfileReading[] => {
    const root = path.dirname(currentProfile)
    const candidates: ProfileReading[] = discoverProfiles(root)
      .filter(dir => profileKey(dir) !== profileKey(currentProfile))
      .map(dir => ({ name: path.basename(dir), path: dir, remainingHours: null, totalHours: null }))
    const merged = mergeProfileReport(readProfileReport(), candidates)
    if (!merged.some(reading => profileKey(reading.path) === profileKey(currentProfile))) {
      merged.unshift({
        name: path.basename(currentProfile),
        path: currentProfile,
        remainingHours: null,
        totalHours: null,
      })
    }
    return merged
  }

  /**
   * Compte résolu d'un chat : pin du chat, puis défaut du workspace Pi, puis
   * compte global. Le défaut de workspace ne vaut QUE pour un chat `orca-pi-` :
   * un chat OpenWebUI sur le même dossier garde le compte global.
   */
  const resolveAccount = (chatId: string): ResolvedAccount => {
    chatAccounts.refresh()
    workspaceAccounts.refresh()
    bindings.refresh()

    const pinned = chatAccounts.get(chatId)
    if (pinned !== null && findProfile(pinned.profilePath) !== null) {
      return {
        path: pinned.profilePath,
        name: pinned.profileName,
        explicit: true,
        origin: 'chat',
        source: pinned.source,
      }
    }

    if (isPiChatId(chatId)) {
      const projectPath = bindings.get(chatId)
      if (projectPath !== null) {
        const inherited = workspaceAccounts.get(workspaceKey(projectPath))
        if (inherited !== null && findProfile(inherited.profilePath) !== null) {
          return {
            path: inherited.profilePath,
            name: inherited.profileName,
            explicit: true,
            origin: 'workspace',
            source: inherited.source,
          }
        }
      }
    }

    return {
      path: currentProfile,
      name: path.basename(currentProfile),
      explicit: false,
      origin: null,
      source: null,
    }
  }

  /** Profil d'un nom ou d'un chemin, tel qu'il est proposé à la bascule. */
  const findProfile = (value: string): ProfileReading | null => {
    const wanted = value.trim()
    if (wanted === '') return null
    return (
      knownProfiles().find(reading => profileKey(reading.path) === profileKey(wanted)) ??
      knownProfiles().find(reading => reading.name === wanted) ??
      null
    )
  }

  /** Lecture en cache d'un profil, ou `null` s'il n'a pas été mesuré. */
  const cachedReading = (profilePath: string): ProfileReading | null => {
    const report = quotaCache.snapshot
    if (report === null) return null
    return report.profiles.find(reading => profileKey(reading.path) === profileKey(profilePath)) ?? null
  }

  const app = Fastify({
    logger: false,
    // Un historique OpenWebUI peut être volumineux (messages + fichiers joints).
    bodyLimit: 20 * 1024 * 1024,
  })

  // Fermer le pont ferme TOUTES les sessions : un `freebuff.exe` orphelin
  // garderait un slot occupé et le prochain démarrage se heurterait à la limite.
  app.addHook('onClose', async () => {
    importScheduler.stop()
    quotaCache.stop()
    for (const stopped of host.stop()) {
      if (stopped.ok) continue
      journal.write('stop_failed', { pid: stopped.pid })
      console.error(`[stop] le processus ${stopped.pid} survit à taskkill`)
    }
  })

  // Un seul point d'enregistrement des refus : les routes n'ont pas à savoir
  // que le diagnostic existe.
  app.addHook('onSend', async (_request, reply, payload) => {
    if (reply.statusCode >= 400) {
      lastRefusal = { at: Date.now(), status: reply.statusCode, code: refusalCodeOf(payload) }
      journal.write('refusal', { status: lastRefusal.status, code: lastRefusal.code })
    }
    return payload
  })

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/v1/')) return
    const header = request.headers.authorization
    const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null
    const apiKey = typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'] : null
    if (bearer !== config.apiKey && apiKey !== config.apiKey) {
      return reply.code(401).send({
        error: { message: 'clé API du pont invalide', type: 'invalid_request_error', code: 'invalid_api_key' },
      })
    }
  })

  app.get('/', async () => ({
    service: 'freebuff-owui',
    message: "Ce port est l'API du pont, pas l'interface. Ouvre OpenWebUI sur http://127.0.0.1:8080.",
    endpoints: {
      health: '/health',
      diagnostic: '/diagnostic',
      models: '/v1/models',
      chat: '/v1/chat/completions',
    },
  }))

  app.get('/health', async request => {
    // Une session ouverte porte déjà le bandeau : lecture gratuite, sans
    // relancer la CLI. Sinon `?quota=1` lance une TUI sans consigne (aucune
    // heure consommée) ; sans ce drapeau, `/health` ne lance jamais rien.
    const live = host.quota()
    if (live !== null) quotaReading = quotaSnapshot(live, 'session')

    const wanted = (request.query as { quota?: unknown }).quota
    if (wanted === '1' && live === null && !config.stub && !quotaProbing) {
      quotaProbing = true
      try {
        const probe = await readQuota({
          bin: bin(),
          profileDir: currentProfile,
          cwd: path.join(config.dataDir, 'quota-probe'),
        })
        if (probe?.quota.found === true) rememberQuota(probe.quota, 'probe')
      } finally {
        quotaProbing = false
      }
    }

    return healthSnapshot()
  })

  // Sélecteur de projet injecté dans OpenWebUI : même origine (8080) vers le
  // pont (7799), donc CORS explicite pour ces deux routes seulement.
  const owuiOrigins = new Set(['http://127.0.0.1:8080', 'http://localhost:8080'])
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return
    const origin = request.headers.origin
    if (typeof origin === 'string' && owuiOrigins.has(origin)) {
      reply.header('access-control-allow-origin', origin)
      reply.header('access-control-allow-methods', 'GET, POST, OPTIONS')
      reply.header('access-control-allow-headers', 'content-type')
      reply.header('vary', 'origin')
    }
    if (request.method === 'OPTIONS') return reply.code(204).send()
  })

  /** Dossiers proposés par le sélecteur, à partir de `projectsRoot`. */
  app.get('/api/projects', async (request, reply) => {
    const query = request.query as { path?: unknown }
    const verdict = browseProjects(
      typeof query.path === 'string' && query.path.trim() !== '' ? query.path : undefined,
      config.projectsRoot,
    )
    if (!verdict.ok) {
      return reply.code(400).send({ error: { message: verdict.reason, code: 'invalid_project_path' } })
    }
    return verdict.browse
  })

  /**
   * Quota affiché AU-DESSUS de la saisie dans OpenWebUI.
   *
   * Sans `probe=1`, rien n'est lancé : la valeur vient du pied de la TUI de la
   * session vivante (`left`), et à défaut de la dernière lecture enregistrée
   * (`quota`, bandeau d'une session ou sonde demandée par `/health?quota=1`) —
   * y compris celle d'avant le redémarrage du pont. `chatId` limite la lecture
   * à la session du projet lié à ce chat. Une relecture par `/model` est
   * déclenchée dans la session vivante (au plus une par `QUOTA_REFRESH_MS`),
   * sans attendre : la réponse rend tout de suite la dernière valeur connue.
   * `probe=1` (utilisé par `/quota`, jamais par la barre) attend une mesure
   * fraîche : `/model` sur une session vivante, sinon une CLI sans consigne.
   */
  app.get('/api/quota', async request => {
    const query = request.query as { chatId?: unknown; probe?: unknown }
    const chatId = typeof query.chatId === 'string' && query.chatId.trim() !== '' ? query.chatId : null
    const projectPath = chatId === null ? null : bindings.get(chatId)
    // La barre suit LA conversation ouverte, pas le dossier : deux chats sur le
    // même dossier ont deux sessions, donc deux décomptes.
    const ref = chatId === null || projectPath === null ? null : sessionRef(chatId, projectPath)
    const live = host.quota(ref ?? undefined)
    if (live !== null) rememberQuota(live, 'session')
    // Une session restée sur l'ancien compte ne peint plus la barre du courant.
    if (ref !== null && host.accountOf(ref) === currentProfile) refreshQuotaInSession(ref)

    const left = host.sessionLeft(ref ?? undefined)
    // Le compte du chat, et SA mesure en cache : la barre d'un chat Pi ne
    // peint pas le quota du compte global. Un chat sans compte explicite
    // garde la mesure du compte global.
    const account = chatId === null ? null : resolveAccount(chatId)
    const target = account?.path ?? currentProfile

    // `/quota` demande une valeur FRAÎCHE. `/api/quota` reste en lecture seule :
    // la barre OpenWebUI l'appelle en boucle et ne doit jamais lancer de TUI.
    let fresh: ProfileQuota | null = null
    if (query.probe === '1' && !config.stub) {
      if (host.hasLiveSession(target)) {
        const view = await host.refreshQuotaFor(target)
        if (view !== null && view.found) {
          fresh = {
            profile: target,
            remainingHours: view.remainingHours,
            totalHours: view.totalHours,
          }
          quotaCache.record(fresh)
        }
      } else {
        // Aucune session à relire : on charge la CLI sans consigne, comme le
        // cache, mais pour ce seul compte et avec le résultat attendu. Le cache
        // partage une sonde déjà en vol sur ce profil au lieu d'en lancer une
        // seconde.
        fresh = await quotaCache.measure(target)
      }

      // Relecture impossible (tour en cours, panneau non lu) : au moins le
      // bandeau déjà en mémoire, plutôt que la valeur encore plus ancienne.
      if (fresh === null) {
        const view = host.liveQuota(target)
        if (view !== null && view.found) {
          fresh = {
            profile: target,
            remainingHours: view.remainingHours,
            totalHours: view.totalHours,
          }
          quotaCache.record(fresh)
        }
      }
    }

    const reading = fresh ?? cachedReading(target)
    const report = readProfileReport()
    return {
      at: Date.now(),
      left:
        left === null
          ? null
          : { minutes: left.minutes, totalMinutes: left.totalMinutes, at: left.at },
      quota: quotaReading,
      chatAccount:
        account === null || !account.explicit
          ? null
          : {
              name: account.name,
              path: displayProfilePath(account.path),
              source: account.source,
            },
      cached:
        reading === null
          ? null
          : {
              remainingHours: reading.remainingHours,
              totalHours: reading.totalHours,
              detectedAt: fresh === null ? (report?.at ?? null) : (quotaCache.snapshot?.at ?? Date.now()),
              stale: fresh === null ? quotaCache.isStaleAt(report?.at ?? null) : false,
            },
      attention: chatId === null ? null : (turns.attention.get(chatId) ?? null),
    }
  })

  /**
   * Profils Freebuff proposés à la bascule, avec les heures mesurées au
   * LANCEMENT. Rien n'est sondé ici : quatre TUI prendraient une minute.
   */
  app.get('/api/profiles', async (request, reply) => {
    const query = request.query as { chatId?: unknown }
    const chatId = typeof query.chatId === 'string' && query.chatId.trim() !== '' ? query.chatId : null
    if (chatId !== null && (chatAccounts.readError !== null || workspaceAccounts.readError !== null)) {
      return reply.code(503).send({
        error: {
          message: chatAccounts.readError ?? workspaceAccounts.readError ?? 'comptes illisibles',
          code: 'accounts_unreadable',
        },
      })
    }
    const report = readProfileReport()
    const account = chatId === null ? null : resolveAccount(chatId)
    const selected = account !== null && account.explicit ? profileKey(account.path) : null
    return {
      current: path.basename(currentProfile),
      currentPath: currentProfile,
      detectedAt: report === null ? null : report.at,
      chatId,
      chatAccount:
        account === null || !account.explicit
          ? null
          : {
              name: account.name,
              path: displayProfilePath(account.path),
              source: account.source,
            },
      stale: quotaCache.isStaleAt(report === null ? null : report.at),
      profiles: knownProfiles().map(reading => ({
        ...reading,
        current: profileKey(reading.path) === profileKey(currentProfile),
        selected: selected !== null && profileKey(reading.path) === selected,
      })),
    }
  })

  /**
   * Bascule de profil : les CLI DÉJÀ ouvertes gardent leur compte et
   * continuent de répondre ; les sessions ouvertes ensuite naissent sur le
   * nouveau compte. Aucune CLI n'est fermée, donc un tour en cours va au bout.
   *
   * Le choix ne survit PAS au redémarrage : au prochain lancement, la sonde
   * redécide (PRD §3.2).
   */
  app.post('/api/profile', async (request, reply) => {
    const body = (request.body ?? {}) as { path?: unknown }
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      return reply.code(400).send(errorBody('profil manquant', 'profile_missing'))
    }
    const wantedPath = body.path.trim()
    const wanted = knownProfiles().find(reading => profileKey(reading.path) === profileKey(wantedPath))
    if (wanted === undefined) {
      return reply
        .code(404)
        .send(errorBody('profil inconnu : la bascule ne propose que les profils détectés', 'profile_unknown'))
    }
    if (profileKey(wanted.path) === profileKey(currentProfile)) {
      return { ok: true, changed: false, profile: { ...wanted, current: true }, stopped: 0 }
    }
    const from = currentProfile
    currentProfile = wanted.path
    // Ce qui appartenait à l'ancien compte ne le suit pas : la lecture de
    // quota. Les questions en attente restent, elles, à leur session.
    quotaReading = null
    quotaRefreshAt = 0
    try {
      fs.rmSync(quotaFile, { force: true })
    } catch {
      // Disque indisponible : la valeur n'est plus affichée, c'est tout.
    }
    journal.write('profile_switch', { from, to: currentProfile, kept: host.aliveCount() })
    return { ok: true, changed: true, profile: { ...wanted, current: true }, stopped: 0 }
  })

  /**
   * Compte d'un chat Pi (`/compte`) : pin du chat + défaut du workspace.
   *
   * Le pin est retenu pour ce chat, et le workspace prend le même compte pour
   * les prochains chats du dossier. La session INACTIVE du chat est arrêtée pour
   * que le message suivant naisse sur le nouveau compte ; une session qui tourne
   * n'est jamais fermée, et la bascule est refusée AVANT de fermer quoi que ce
   * soit si ce compte n'a plus d'heures.
   */
  app.post('/api/account', async (request, reply) => {
    const body = (request.body ?? {}) as { chatId?: unknown; profile?: unknown }
    if (typeof body.chatId !== 'string' || body.chatId.trim() === '') {
      return reply.code(400).send(errorBody('chatId manquant', 'no_chat_id'))
    }
    if (typeof body.profile !== 'string' || body.profile.trim() === '') {
      return reply.code(400).send(errorBody('profil manquant', 'profile_missing'))
    }
    if (chatAccounts.readError !== null || workspaceAccounts.readError !== null) {
      return reply.code(503).send({
        error: {
          message: chatAccounts.readError ?? workspaceAccounts.readError ?? 'comptes illisibles',
          code: 'accounts_unreadable',
        },
      })
    }

    const chatId = body.chatId.trim()
    const wanted = findProfile(body.profile)
    if (wanted === null) {
      return reply
        .code(404)
        .send(errorBody('profil inconnu : le choix ne propose que les profils détectés', 'profile_unknown'))
    }

    // Le pin est écrit même sur un compte à 0 h : le choix explicite doit
    // pouvoir être posé avant une rotation, et `/quota` le signalera.
    const cached = cachedReading(wanted.path)
    const record = accountRecord(wanted.path, 'manual')
    let workspaceUpdated = false
    try {
      chatAccounts.set(chatId, record)
      const projectPath = bindings.get(chatId)
      if (projectPath !== null && isPiChatId(chatId)) {
        workspaceAccounts.set(workspaceKey(projectPath), record)
        workspaceUpdated = true
      }
    } catch (error) {
      return reply.code(503).send({
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: 'accounts_unreadable',
        },
      })
    }

    // Une session qui tourne n'est pas fermée : le pin s'appliquera au chat
    // suivant, après la fin du tour.
    let stopped = false
    const projectPath = bindings.get(chatId)
    if (projectPath !== null && !turns.inFlight.has(chatId)) {
      const ref = sessionRef(chatId, projectPath)
      const result = await host.useExisting(ref, async session => {
        const result = session.stop()
        return result.ok && !result.remaining
      })
      stopped = result === true
    }

    journal.write('account_switch', {
      chatId,
      to: wanted.name,
      source: 'manual',
      workspaceUpdated,
      stopped,
    })
    return {
      ok: true,
      chatId,
      account: {
        name: wanted.name,
        path: displayProfilePath(wanted.path),
        remainingHours: cached?.remainingHours ?? null,
        totalHours: cached?.totalHours ?? null,
        stale: quotaCache.isStaleAt(readProfileReport()?.at ?? null),
      },
      workspaceUpdated,
      stopped,
    }
  })

  /**
   * Bouton « Continuer » : lien signé, usage unique, 10 minutes.
   *
   * Il relance la session si elle est morte — c'est une action explicite, donc
   * ce n'est pas le redémarrage silencieux que le PRD interdit — puis envoie
   * `continue`. La réponse du tour n'entre pas dans le fil OpenWebUI (le miroir
   * est la phase 5) ; l'indicateur d'onglet signale qu'il s'est passé quelque
   * chose.
   */
  app.get('/a/continue', async (request, reply) => {
    const query = request.query as { t?: unknown }
    if (typeof query.t !== 'string' || query.t === '') {
      return reply.code(410).send(errorBody('lien sans jeton', 'token_invalid'))
    }
    if (usedActionTokens.has(query.t)) {
      return reply.code(410).send(errorBody('ce lien a déjà servi', 'token_used'))
    }
    const verified = verifyActionToken(config.apiKey, query.t)
    if (verified === null) {
      return reply.code(410).send(errorBody('lien expiré ou invalide', 'token_invalid'))
    }

    const projectPath = bindings.get(verified.chatId)
    if (projectPath === null) {
      return reply.code(404).send(errorBody("ce chat n'est lié à aucun projet", 'chat_unbound'))
    }
    // La session visée est celle de CETTE conversation, pas du dossier.
    const ref = sessionRef(verified.chatId, projectPath)
    if (turns.inFlight.has(verified.chatId)) {
      return reply.code(409).send(errorBody('un tour est déjà en cours dans ce chat', 'turn_running'))
    }

    usedActionTokens.add(query.t)
    if (usedActionTokens.size > 1_000) usedActionTokens.clear()

    try {
      await host.restart(ref)
    } catch (error) {
      if (error instanceof TooManySessions) {
        return reply.code(429).send(errorBody(error.message, 'too_many_sessions'))
      }
      if (error instanceof SessionStuck) {
        return reply.code(503).send(errorBody(error.message, 'session_stuck'))
      }
      if (error instanceof SessionRefused) {
        return reply.code(refusalStatus(error.code)).send(errorBody(error.message, error.code))
      }
      throw error
    }

    const run = host.use(ref, session => session.send('continue', () => {}), undefined, undefined, undefined, true)
    turns.inFlight.set(verified.chatId, { signatures: [], result: run })
    const clear = (): void => {
      if (turns.inFlight.get(verified.chatId)?.result === run) turns.inFlight.delete(verified.chatId)
    }
    run.then(clear, clear)
    void run
      .then(result => {
        const record = recordOf({
          chatId: verified.chatId,
          projectPath,
          outcome: result.finish,
          failure: result.failure ?? null,
        })
        turnLog.append(record)
        turns.attention.set(verified.chatId, { at: Date.now(), outcome: result.finish })
        notifier.notify(record, result.failure?.message ?? null)
      })
      .catch(error => {
        journal.write('continue_failed', {
          chatId: verified.chatId,
          message: error instanceof Error ? error.message : String(error),
        })
      })

    return reply.code(302).redirect(`${config.owuiBaseUrl}/c/${verified.chatId}`)
  })

  /**
   * Suggestion de suite : le `suggest_followups` d'un tour devient un lien
   * qui envoie à la CLI le prompt que l'agent avait préparé, sans recopie.
   *
   * Même preuve que le bouton Continuer (signée, 10 minutes, usage unique) :
   * sans elle, n'importe quel lien ferait taper n'importe quoi dans le terminal
   * de l'agent. Le prompt voyage DANS le jeton, donc le pont ne garde rien entre
   * deux clics. La réponse n'entre pas dans le fil OpenWebUI (miroir F5.5) ;
   * l'indicateur d'onglet signale qu'il s'est passé quelque chose.
   */
  app.get('/a/prompt', async (request, reply) => {
    const query = request.query as { t?: unknown }
    if (typeof query.t !== 'string' || query.t === '') {
      return reply.code(410).send(errorBody('lien sans jeton', 'token_invalid'))
    }
    if (usedActionTokens.has(query.t)) {
      return reply.code(410).send(errorBody('ce lien a déjà servi', 'token_used'))
    }
    const verified = verifyActionToken(config.apiKey, query.t)
    if (verified === null || verified.prompt === undefined) {
      return reply.code(410).send(errorBody('lien expiré ou invalide', 'token_invalid'))
    }
    const prompt = verified.prompt

    const projectPath = bindings.get(verified.chatId)
    if (projectPath === null) {
      return reply.code(404).send(errorBody("ce chat n'est lié à aucun projet", 'chat_unbound'))
    }
    // La session visée est celle de CETTE conversation, pas du dossier.
    const ref = sessionRef(verified.chatId, projectPath)
    if (turns.inFlight.has(verified.chatId)) {
      return reply.code(409).send(errorBody('un tour est déjà en cours dans ce chat', 'turn_running'))
    }

    usedActionTokens.add(query.t)
    if (usedActionTokens.size > 1_000) usedActionTokens.clear()

    try {
      // Sans effet si la session est vivante : la relance n'a lieu qu'après sa
      // mort, et le clic est une action explicite (même règle que Continuer).
      await host.restart(ref)
    } catch (error) {
      if (error instanceof TooManySessions) {
        return reply.code(429).send(errorBody(error.message, 'too_many_sessions'))
      }
      if (error instanceof SessionStuck) {
        return reply.code(503).send(errorBody(error.message, 'session_stuck'))
      }
      if (error instanceof SessionRefused) {
        return reply.code(refusalStatus(error.code)).send(errorBody(error.message, error.code))
      }
      throw error
    }

    const run = host.use(ref, session => session.send(prompt, () => {}), undefined, undefined, undefined, true)
    turns.inFlight.set(verified.chatId, { signatures: [], result: run })
    const clear = (): void => {
      if (turns.inFlight.get(verified.chatId)?.result === run) turns.inFlight.delete(verified.chatId)
    }
    run.then(clear, clear)
    journal.write('followup', { chatId: verified.chatId, chars: prompt.length })
    void run
      .then(result => {
        const record = recordOf({
          chatId: verified.chatId,
          projectPath,
          outcome: result.finish,
          failure: result.failure ?? null,
        })
        turnLog.append(record)
        turns.attention.set(verified.chatId, { at: Date.now(), outcome: result.finish })
        notifier.notify(record, result.failure?.message ?? null)
      })
      .catch(error => {
        journal.write('followup_failed', {
          chatId: verified.chatId,
          message: error instanceof Error ? error.message : String(error),
        })
      })

    return reply.code(302).redirect(`${config.owuiBaseUrl}/c/${verified.chatId}`)
  })

  /** Dossier déjà lié à un chat, pour que le sélecteur parte du bon endroit. */
  app.get('/api/bind', async (request, reply) => {
    const query = request.query as { chatId?: unknown }
    if (typeof query.chatId !== 'string' || query.chatId.trim() === '') {
      return reply.code(400).send({ error: { message: 'chatId manquant', code: 'no_chat_id' } })
    }
    const projectPath = bindings.get(query.chatId)
    if (projectPath === null) {
      return reply
        .code(404)
        .send({ error: { message: 'ce chat n’est lié à aucun projet', code: 'chat_unbound' } })
    }
    return { chatId: query.chatId, projectPath }
  })

  /**
   * Lie un chat créé par le sélecteur AVANT son premier message : le chat
   * apparaît déjà sur le bon projet, et `/import` marche tout de suite.
   * Sert aussi à MODIFIER le dossier d'un chat existant.
   */
  app.post('/api/bind', async (request, reply) => {
    const body = (request.body ?? {}) as { chatId?: unknown; projectPath?: unknown }
    if (typeof body.chatId !== 'string' || body.chatId.trim() === '') {
      return reply.code(400).send({ error: { message: 'chatId manquant', code: 'no_chat_id' } })
    }
    const verdict = normalizeProjectPath(body.projectPath)
    if (!verdict.ok) {
      return reply
        .code(400)
        .send({ error: { message: verdict.reason, code: 'invalid_project_path' }, recent: bindings.recent() })
    }
    try {
      bindings.set(body.chatId, verdict.path)
    } catch (error) {
      return reply.code(503).send({
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: 'bindings_unreadable',
        },
      })
    }
    journal.write('binding', { chatId: body.chatId, projectPath: verdict.path, source: 'picker' })
    return { ok: true, chatId: body.chatId, projectPath: verdict.path }
  })

  /**
   * Retient le dossier d'une conversation qui n'a pas encore d'id (page
   * d'accueil d'OpenWebUI). Le premier message d'un chat non lié le consomme :
   * il n'y a pas d'id à lier avant.
   */
  app.post('/api/bind/pending', async (request, reply) => {
    const body = (request.body ?? {}) as { projectPath?: unknown }
    const verdict = normalizeProjectPath(body.projectPath)
    if (!verdict.ok) {
      return reply
        .code(400)
        .send({ error: { message: verdict.reason, code: 'invalid_project_path' }, recent: bindings.recent() })
    }
    try {
      bindings.setPending(verdict.path)
    } catch (error) {
      return reply.code(503).send({
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: 'bindings_unreadable',
        },
      })
    }
    journal.write('binding_pending', { projectPath: verdict.path })
    return { ok: true, projectPath: verdict.path }
  })

  /**
   * Suites du dernier tour, pour le panneau Orca.
   *
   * Lu dans l'archive du chat (le texte rendu), donc disponible même après un
   * redémarrage du pont. `chatId` désigne un chat ; `project` le chat le plus
   * récent de ce dossier, puisque le panneau connaît le workspace, pas le chat.
   */
  app.get('/api/followups', async request => {
    const query = request.query as { chatId?: unknown; project?: unknown }
    const chatId =
      typeof query.chatId === 'string' && query.chatId.trim() !== ''
        ? query.chatId.trim()
        : typeof query.project === 'string' && query.project.trim() !== ''
          ? bindings.latestForProject(query.project.trim())
          : null
    if (chatId === null) return { chatId: null, items: [] }
    const turns = chatArchive.turns(chatId)
    const answer = [...turns].reverse().find(turn => turn.role === 'assistant')
    return {
      chatId,
      items: answer === undefined ? [] : followupsFromMarkdown(answer.text),
    }
  })

  app.get('/diagnostic', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderDiagnosticPage(healthSnapshot())))

  /**
   * Scripts d'interface injectés dans OpenWebUI.
   *
   * Servis par le pont, PAS copiés dans `open_webui/static` : OWUI vide ce
   * dossier à chaque démarrage (`config.py`), ce qui faisait disparaître la
   * barre de quota et le sélecteur dont `index.html` gardait les balises.
   */
  for (const script of ['fb-picker.js', 'fb-quota.js', 'fb-bubbles.js']) {
    app.get(`/${script}`, async (_request, reply) => {
      try {
        const body = fs.readFileSync(path.join(config.projectRoot, 'scripts', 'owui', script), 'utf8')
        return reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(body)
      } catch {
        return reply.code(404).send(errorBody(`script introuvable : ${script}`, 'missing_ui_script'))
      }
    })
  }

  app.get('/v1/models', async () => ({
    object: 'list',
    data: listExposedModels(currentProfile).map(m => ({
      id: m.id,
      object: 'model',
      created: 0,
      owned_by: 'freebuff-owui',
      name: m.name,
    })),
  }))

  app.post('/v1/chat/completions', async (request, reply) => {
    const body = (request.body ?? {}) as ChatBody
    const messages = Array.isArray(body.messages) ? body.messages : []
    const model = typeof body.model === 'string' ? body.model : ''
    const stream = body.stream !== false
    const chatId = typeof request.headers['x-openwebui-chat-id'] === 'string'
      ? request.headers['x-openwebui-chat-id']
      : null

    capture({
      at: new Date().toISOString(),
      method: request.method,
      url: request.url,
      headers: redactHeaders(request.headers as Record<string, unknown>),
      body,
    })

    // Aucun prompt dans le journal : il sert à dater, pas à relire le travail.
    console.log(
      `[s0] chat=${chatId ?? 'ABSENT'} modèle=${model || '?'} messages=${messages.length} ` +
        `stream=${stream}`,
    )
    journal.write('request', { chatId, model, messages: messages.length, stream })

    if (!config.stub) {
      // Compte du CHAT : pin de chat, défaut du workspace Pi, ou compte global.
      const account = chatId === null ? null : resolveAccount(chatId)
      // Une session DÉJÀ vivante garde son compte : un chat OpenWebUI n'est
      // jamais déplacé par une bascule globale. Sans session, la naissance
      // suit le compte résolu (le global pour OWUI).
      const projectPath = chatId === null ? null : bindings.get(chatId)
      const liveAccount =
        chatId !== null && projectPath !== null
          ? (host
              .statuses()
              .find(status => status.key === sessionRef(chatId, projectPath).key && status.alive)
              ?.account ?? null)
          : null
      const accountProfile =
        account !== null && account.explicit ? account.path : (liveAccount ?? currentProfile)
      /**
       * Rotation automatique : réservée à un chat Pi à compte explicite.
       *
       * La bascule est retenue pour ce chat (et son workspace), puis le tour
       * réessayé une seule fois. Un chat OpenWebUI sans compte par chat n'est
       * jamais rotaté : son comportement reste celui d'avant.
       */
      const rotation =
        chatId !== null && isPiChatId(chatId) && account !== null && account.explicit
          ? (from: string): string | null => {
              const fallback = quotaCache.best(from)
              if (fallback === null) return null
              const record = accountRecord(fallback.path, 'auto')
              try {
                chatAccounts.set(chatId, record)
                const projectPath = bindings.get(chatId)
                if (projectPath !== null && isPiChatId(chatId)) {
                  workspaceAccounts.set(workspaceKey(projectPath), record)
                }
              } catch (error) {
                journal.write('quota_rotation_failed', {
                  chatId,
                  from: path.basename(from),
                  message: error instanceof Error ? error.message : String(error),
                })
                return null
              }
              journal.write('quota_rotation', {
                chatId,
                from: path.basename(from),
                to: fallback.name,
                detectedAt: quotaCache.snapshot?.at ?? null,
              })
              return fallback.path
            }
          : null
      return chatThroughBinding(
        host,
        bindings,
        journal,
        turns,
        turnLog,
        notifier,
        // Lu à chaque requête : une bascule de compte doit valoir pour le
        // message suivant, pas seulement pour les sessions.
        accountProfile,
        {
          model,
          stream,
          prompt: lastUserText(messages),
          messages,
          chatId,
          account: accountProfile,
          rotation,
          askTool: hasAskTool(body.tools) && config.askCard,
          toolAnswer: lastToolAnswer(messages),
          taskCall: isTaskCall(body.metadata),
        },
        reply,
      )
    }

    const content = diagnosticText({
      chatId,
      model,
      messages,
      stream,
      metadataPresent: body.metadata !== undefined,
    })
    const id = `chatcmpl-${crypto.randomUUID()}`
    const created = Math.floor(Date.now() / 1000)

    if (!stream) {
      return reply.send({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
    }

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })

    let closed = false
    reply.raw.on('close', () => {
      closed = true
    })

    const send = (chunk: Record<string, unknown>): void => {
      if (!closed) reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }

    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })

    send(chunk({ role: 'assistant', content: '' }))

    // Découpage volontairement grossier : on teste le rendu, pas la vitesse.
    for (let i = 0; i < content.length && !closed; i += 80) {
      send(chunk({ content: content.slice(i, i + 80) }))
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    send(chunk({}, 'stop'))
    if (!closed) {
      reply.raw.write('data: [DONE]\n\n')
      reply.raw.end()
    }
  })

  app.setNotFoundHandler(async (_request, reply) => {
    return reply.code(404).send({ error: { message: 'route inconnue', type: 'invalid_request_error' } })
  })

  if (overrides.autoImport === true) importScheduler.start()
  // Snapshot de quotas : Démarrage puis toutes les 30 min. Faux par défaut
  // dans les tests, pour qu'une suite ne lance aucune TUI réelle.
  if (overrides.autoQuotaRefresh === true && !config.stub) quotaCache.start()

  return app
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  const app = buildServer({
    notify: windowsToastSender() ?? undefined,
    autoImport: true,
    // Mesure des quotas au démarrage puis toutes les 30 min : `/compte`
    // affiche des heures mesurées, jamais une valeur inventée. Le mode stub
    // ne lance aucune TUI, donc pas de cycle non plus.
    autoQuotaRefresh: !config.stub,
  })
  await app.listen({ host: config.host, port: config.port })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void app.close().then(() => process.exit(0))
    })
  }

  console.log('')
  console.log(
    config.stub
      ? '  Freebuff OWUI — mode stub (aucune CLI pilotée)'
      : `  Freebuff OWUI — une session Freebuff par conversation, ${String(config.maxSessions)} par compte`,
  )
  console.log(`  Sessions      : ${String(config.maxSessions)} max par compte (BRIDGE_MAX_SESSIONS)`)
  console.log(
    config.sessionIdleMs > 0
      ? `  Inactivité    : CLI fermée après ${String(Math.round(config.sessionIdleMs / 60_000))} min (BRIDGE_SESSION_IDLE_MS)`
      : '  Inactivité    : fermeture désactivée (BRIDGE_SESSION_IDLE_MS=0)',
  )
  console.log(`  URL OpenWebUI : http://${config.host}:${config.port}/v1`)
  console.log(`  Clé API       : ${config.apiKey}`)
  console.log(`  Départ sélecteur : ${config.projectsRoot.join(', ') || 'dossier utilisateur'}`)
  console.log(`  Profil        : ${config.profileDir}`)
  console.log(`  Modèles       : ${listExposedModels().length} (dont freebuff-new)`)
  console.log(
    config.importIntervalMs > 0
      ? `  Import OWUI   : toutes les ${String(Math.round(config.importIntervalMs / 60_000))} min`
      : '  Import OWUI   : désactivé (BRIDGE_IMPORT_INTERVAL_MS=0)',
  )
  console.log('')
}
