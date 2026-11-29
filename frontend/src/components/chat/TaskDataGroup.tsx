'use client'

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RealtimePostgresChangesPayload, REALTIME_SUBSCRIBE_STATES } from '@supabase/supabase-js'

import { DigestRecheckButton, DigestReadRecovery, TaskSummaryVersionStatus } from '@/components/tasks/TaskSummaryVersionStatus'
import { explicitSummaryLocale, missingSummaryVersionStatus } from '@/lib/task-summary-version'
import { ResultEngagement } from '@/components/EngagementTracker'
import { VideoPlayer } from '@/components/tasks/shared/VideoPlayer'
import { supportsVideoEmbed } from '@/components/tasks/VideoEmbed'
import { useI18n } from '@/components/i18n/I18nProvider'
import { KnowledgeUiBlocks } from './KnowledgeUiBlocks'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/supabase'
import { isLocalUiDemo } from '@/lib/local-ui-demo'
import { LANDING_DEMO } from '@/lib/landing-demo'
import type { Locale } from '@/lib/i18n'
import landingDemoSummaries from '@/lib/fixtures/landing-demo-summaries.json'
import {
  type ChatUIDataParts,
  type TaskLifecycleStatus,
} from '@/lib/chat-ui'
import { normalizeTaskStatus, sanitizeErrorMessage, sourceFailureMessageKey } from '@/lib/safe-error'
import { readSubscribedTask, subscribeToTask, transientReadFailure, type TaskPreferenceCheck, type TaskReadCheck } from '@/lib/task-live'
import { getTaskDisplayTitle, isUsableTaskTitle } from '@/lib/task-display-title'
import { trackGrowthEvent } from '@/lib/growth-events'
import {
  evidenceDirection,
  matchPublicSummaryOutput,
  normalizeSummaryLanguageTag,
  type CurrentSummary,
  type PublicSummaryMatch,
  type SummaryOutputCandidate,
} from '@/lib/summary-contract'

type TaskDataGroupProps = {
  taskStatus?: ChatUIDataParts['task-status']
  live?: boolean
  onRetryTask?: (taskId: string) => Promise<boolean>
}

type TaskSnapshot = {
  taskId: string
  status: TaskLifecycleStatus
  progress?: number
  videoTitle?: string
  thumbnailUrl?: string
  videoUrl?: string
  errorMessage?: string
  updatedAt?: string
  preferenceChecked?: TaskPreferenceCheck
  privateUserSubmission?: boolean
  explicitLocale?: Locale | null
}

type AudioData = {
  audioUrl: string
  coverUrl?: string
}

type ChatOutput = SummaryOutputCandidate & { transcript_language?: string | null }

type EvidenceItem = {
  label: string
  text: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isStandaloneTimestamp = (value: string) => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value)

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

function mapTaskRow(row: Record<string, unknown>, fallbackTaskId: string): TaskSnapshot {
  return {
    taskId: typeof row.id === 'string' ? row.id : fallbackTaskId,
    status: normalizeTaskStatus(row.status),
    progress: typeof row.progress === 'number' ? row.progress : 0,
    videoTitle: asString(row.video_title),
    thumbnailUrl: asString(row.thumbnail_url),
    videoUrl: asString(row.video_url),
    errorMessage: asString(row.error_message),
    updatedAt: asString(row.updated_at),
    // Task RLS exposes a non-demo private row only to its authenticated owner.
    privateUserSubmission: row.is_demo === false && row.workload_kind === 'user_submission'
      && row.guest_id === null && row.is_deleted !== true,
    explicitLocale: explicitSummaryLocale(row.output_intent),
  }
}

function resolveTaskSnapshot(
  seed: ChatUIDataParts['task-status'] | undefined,
  liveSnapshot: TaskSnapshot | null
): TaskSnapshot | null | undefined {
  if (!seed) return liveSnapshot
  if (!liveSnapshot) return seed
  if (liveSnapshot.taskId !== seed.taskId) return seed

  return {
    ...seed,
    ...liveSnapshot,
    videoTitle: liveSnapshot.videoTitle ?? seed.videoTitle,
    thumbnailUrl: liveSnapshot.thumbnailUrl ?? seed.thumbnailUrl,
    videoUrl: liveSnapshot.videoUrl ?? seed.videoUrl,
    errorMessage: liveSnapshot.errorMessage ?? seed.errorMessage,
  }
}

function useLiveTaskSnapshot(seed?: ChatUIDataParts['task-status'], live = false) {
  const [liveSnapshot, setLiveSnapshot] = useState<TaskSnapshot | null>(null)

  const [lastCheck, setLastCheck] = useState<{ taskId: string; check: TaskReadCheck } | null>(null)

  useEffect(() => {
    if (!live || !seed?.taskId) return

    return subscribeToTask(seed.taskId, (row, preferenceChecked) => {
      setLiveSnapshot({ ...mapTaskRow(row, seed.taskId), preferenceChecked })
    }, check => setLastCheck(check ? { taskId: seed.taskId, check } : null))
  }, [live, seed?.taskId])

  return { snapshot: resolveTaskSnapshot(seed, liveSnapshot), check: lastCheck?.taskId === seed?.taskId ? lastCheck?.check : undefined }
}

function parseAudioContent(content: string | undefined): AudioData | null {
  if (!content) return null

  try {
    const parsed = JSON.parse(content) as { audioUrl?: unknown; coverUrl?: unknown }
    if (typeof parsed.audioUrl !== 'string') return null
    return {
      audioUrl: parsed.audioUrl,
      coverUrl: typeof parsed.coverUrl === 'string' ? parsed.coverUrl : undefined,
    }
  } catch {
    return content.startsWith('http') ? { audioUrl: content } : null
  }
}

type OutputCheck = 'current' | 'checking' | 'failed' | 'rechecking'

type OutputSnapshot = {
  taskId: string
  rows: ChatOutput[] | null
  check: OutputCheck
  accessStatus?: 401 | 403
}

function useTaskOutputs(taskId: string | undefined, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<OutputSnapshot | null>(null)
  const supabase = useMemo(() => (enabled ? createClient() : null), [enabled])
  const refreshRef = useRef<(retryOnly?: boolean, metadataFirst?: boolean) => void>(undefined)
  const refreshOutputs = useCallback(() => refreshRef.current?.(), [])
  const recheckOutputs = useCallback((metadataFirst = false) => refreshRef.current?.(true, metadataFirst), [])

  useEffect(() => {
    if (!taskId || !supabase) return

    let revision = 0
    let appliedRevision = 0
    const requests = new AbortController()
    let latestCheck: OutputCheck = 'checking'
    const updateCheck = (check: OutputCheck) => {
      latestCheck = check
      setSnapshot(previous => {
        if (previous?.taskId === taskId) return previous.check === check ? previous : { ...previous, check }
        return check === 'failed' ? { taskId, rows: null, check } : previous
      })
    }
    const refresh = async (retryOnly = false, metadataFirst = false) => {
      if (requests.signal.aborted || (retryOnly && latestCheck !== 'failed')) return
      const requestRevision = ++revision
      updateCheck(latestCheck === 'failed' || latestCheck === 'rechecking' ? 'rechecking' : 'checking')
      if (metadataFirst) {
        const status = await readSubscribedTask(taskId)
        if (requests.signal.aborted || requestRevision !== revision) return
        if (status !== 200) {
          if (transientReadFailure(status)) updateCheck('failed')
          else {
            appliedRevision = requestRevision
            latestCheck = 'current'
            setSnapshot(status === 401 || status === 403 ? { taskId, rows: null, check: 'current', accessStatus: status } : null)
          }
          return
        }
      }
      const { data, status } = await supabase
        .from('task_outputs')
        .select('kind, content, status, locale, created_at, transcript_language:provenance->>transcript_language')
        .eq('task_id', taskId)
        .in('kind', ['summary', 'audio'])
        .order('created_at', { ascending: false })
        .abortSignal(requests.signal)

      // A pending catch-up can fail. Keep the newest successful read, including
      // an empty result, and never let a late response replace it.
      if (requests.signal.aborted || requestRevision <= appliedRevision) return
      if (data) {
        appliedRevision = requestRevision
        if (requestRevision === revision) latestCheck = 'current'
        setSnapshot({ taskId, rows: data, check: latestCheck })
      } else if (status === 401 || status === 403) {
        appliedRevision = requestRevision
        if (requestRevision === revision) latestCheck = 'current'
        setSnapshot({ taskId, rows: null, check: latestCheck, accessStatus: status })
      } else if (requestRevision === revision && transientReadFailure(status)) {
        updateCheck('failed')
      } else if (requestRevision === revision && latestCheck === 'rechecking') {
        appliedRevision = requestRevision
        latestCheck = 'current'
        setSnapshot(null)
      }
    }
    refreshRef.current = refresh
    void refresh()

    const channel = supabase
      .channel(`inline_task_outputs_${taskId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'task_outputs', filter: `task_id=eq.${taskId}` },
        (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => {
          const kind = isRecord(payload.new) ? payload.new.kind : undefined
          if (payload.eventType === 'DELETE' || kind === 'summary' || kind === 'audio') void refresh()
        }
      )
      .subscribe((status: `${REALTIME_SUBSCRIBE_STATES}`) => {
        if (status === 'SUBSCRIBED') void refresh()
      })

    return () => {
      requests.abort()
      refreshRef.current = undefined
      void supabase.removeChannel(channel)
    }
  }, [supabase, taskId])

  const current = snapshot?.taskId === taskId ? snapshot : null
  return { outputs: current?.rows ?? null, outputCheck: current?.check, accessStatus: current?.accessStatus, refreshOutputs, recheckOutputs }
}

function createDemoSummary(locale: string): CurrentSummary {
  const isChinese = locale.toLowerCase().startsWith('zh')

  if (isChinese) {
    return {
      version: 4,
      language: 'zh',
      tl_dr: 'AI 的价值不在于增加工具数量，而在于把反馈、判断和行动连成更短的闭环。',
      overview: '本地演示用的固定内容。',
      keypoints: [
        { title: '先获得可用反馈', detail: '把关键结果提前展示，用户不必等待整段任务结束。', evidence: 'fixture' },
        { title: '界面只保留结论', detail: '播放器下方直接呈现一个结论和少量关键洞察。', evidence: 'fixture' },
      ],
      uiBlocks: [
        {
          kind: 'comparison_table',
          id: 'demo-comparison',
          title: '信息呈现方式',
          columns: ['纯文字', '结构化 UI'],
          rows: [
            { label: '对比关系', values: ['分散在段落中', '维度并列展示'], evidence: 'fixture' },
            { label: '来源依据', values: ['难以快速核对', '逐行保留依据'], evidence: 'fixture' },
          ],
        },
        {
          kind: 'bar_chart',
          id: 'demo-chart',
          title: '本地演示的组件覆盖',
          unit: '项',
          values: [
            { label: '洞察', value: 1, evidence: 'fixture' },
            { label: '对比表', value: 2, evidence: 'fixture' },
            { label: '柱状图', value: 3, evidence: 'fixture' },
          ],
        },
      ],
      sections: [],
    }
  }

  return {
    version: 4,
    language: 'en',
    tl_dr: 'AI becomes useful when feedback, judgment, and action form a shorter loop.',
    overview: 'Deterministic content for the local visual demo.',
    keypoints: [
      { title: 'Show useful feedback early', detail: 'Surface the first meaningful result before the whole task is complete.', evidence: 'fixture' },
      { title: 'Keep the interface focused', detail: 'Place one conclusion and only the essential insights under the player.', evidence: 'fixture' },
    ],
    uiBlocks: [
      {
        kind: 'comparison_table',
        id: 'demo-comparison',
        title: 'How information is presented',
        columns: ['Plain text', 'Structured UI'],
        rows: [
          { label: 'Comparison', values: ['Buried in prose', 'Dimensions stay aligned'], evidence: 'fixture' },
          { label: 'Source basis', values: ['Hard to scan', 'Retained per row'], evidence: 'fixture' },
        ],
      },
      {
        kind: 'bar_chart',
        id: 'demo-chart',
        title: 'Local demo component coverage',
        unit: 'blocks',
        values: [
          { label: 'Insight', value: 1, evidence: 'fixture' },
          { label: 'Table', value: 2, evidence: 'fixture' },
          { label: 'Chart', value: 3, evidence: 'fixture' },
        ],
      },
    ],
    sections: [],
  }
}

function useLocalDemoArtifact(
  seed: ChatUIDataParts['task-status'] | undefined,
  locale: string,
  enabled: boolean
) {
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null)
  const [summary, setSummary] = useState<CurrentSummary | null>(null)

  useEffect(() => {
    if (!enabled || !seed?.taskId || !seed.videoUrl) return

    const isChinese = locale.toLowerCase().startsWith('zh')
    const videoTitle = isChinese
      ? '本地演示：AI 如何缩短反馈闭环'
      : 'Local demo: shortening the feedback loop with AI'

    const metadataTimer = window.setTimeout(() => {
      setSnapshot({
        taskId: seed.taskId,
        status: 'processing',
        progress: 35,
        videoTitle,
        videoUrl: seed.videoUrl,
      })
    }, 600)

    const summaryTimer = window.setTimeout(() => {
      setSnapshot({
        taskId: seed.taskId,
        status: 'completed',
        progress: 100,
        videoTitle,
        videoUrl: seed.videoUrl,
      })
      setSummary(createDemoSummary(locale))
    }, 1_700)

    return () => {
      window.clearTimeout(metadataTimer)
      window.clearTimeout(summaryTimer)
    }
  }, [enabled, locale, seed?.taskId, seed?.videoUrl])

  return { snapshot, summary }
}

function getStageLabel(
  t: ReturnType<typeof useI18n>['t'],
  status: TaskLifecycleStatus,
  progress?: number
) {
  if (status === 'failed') return t('chat.tools.status.statusFailed')
  if (status === 'completed') return t('chat.tools.status.statusReady')
  if (status === 'pending') return t('chat.tools.status.statusQueued')
  if ((progress ?? 0) >= 70) return t('chat.tools.status.steps.summarizeLabel')
  if ((progress ?? 0) >= 30) return t('chat.tools.status.steps.transcribeLabel')
  return t('chat.tools.status.steps.ingestLabel')
}

function KnowledgeCard({
  title,
  children,
  tone = 'default',
  meta,
  headingRef,
}: {
  title: string
  children: React.ReactNode
  tone?: 'default' | 'lead'
  meta?: string
  headingRef?: React.Ref<HTMLHeadingElement>
}) {
  return (
    <section
      className={cn(
        'relative overflow-hidden rounded-2xl px-5',
        tone === 'lead'
          ? 'border border-primary/20 bg-primary/[0.045] py-5'
          : 'border border-border/80 bg-surface-raised/80 py-4'
      )}
    >
      {tone === 'lead' ? (
        <span aria-hidden="true" className="absolute inset-y-5 left-0 w-0.5 rounded-r-full bg-primary" />
      ) : null}
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 ref={headingRef} tabIndex={headingRef ? -1 : undefined}
          className={cn(
            'font-semibold',
            tone === 'lead'
              ? 'text-[11px] uppercase tracking-[0.09em] text-primary'
              : 'text-sm text-foreground'
          )}
        >
          {title}
        </h3>
        {meta ? (
          <span aria-hidden="true" className="text-xs font-medium tabular-nums text-muted-foreground/70">
            {meta}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function collectEvidence(summary: CurrentSummary): EvidenceItem[] {
  const items: EvidenceItem[] = []
  const seen = new Set<string>()

  const add = (label: string, evidence: string) => {
    const text = evidence.trim()
    if (!text || isStandaloneTimestamp(text) || seen.has(text)) return
    seen.add(text)
    items.push({ label, text })
  }

  summary.keypoints.forEach((keypoint) => {
    add(keypoint.title, keypoint.evidence)
  })

  summary.uiBlocks?.forEach((block) => {
    if (block.kind === 'comparison_table') {
      block.rows.forEach((row) => add(`${block.title}: ${row.label}`, row.evidence))
      return
    }

    if (block.kind === 'bar_chart') {
      block.values.forEach((value) => add(`${block.title}: ${value.label}`, value.evidence))
      return
    }

    block.steps.forEach((step) => add(`${block.title}: ${step.title}`, step.evidence))
  })

  return items.slice(0, 8)
}

function EvidenceDisclosure({ title, items, sourceLanguage }: { title: string; items: EvidenceItem[]; sourceLanguage?: string | null }) {
  if (items.length === 0) return null
  const language = normalizeSummaryLanguageTag(sourceLanguage)
  const arabicSource = Boolean(language && new Intl.Locale(language).maximize().script === "Arab")

  return (
    <details className="rounded-2xl border border-border/80 bg-surface-raised/80 px-5 py-4">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-foreground marker:content-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2">
        <span>{title}</span>
        <span className="text-xs font-medium tabular-nums text-muted-foreground">{String(items.length).padStart(2, '0')}</span>
      </summary>
      <ol className="mt-4 space-y-3 border-t border-border/70 pt-4">
        {items.map((item, index) => {
          const direction = evidenceDirection(arabicSource, item.text)
          return (
            <li key={`${item.label}-${index}`} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
              <span aria-hidden="true" className="pt-0.5 text-[11px] font-medium tabular-nums text-primary/80">
                {String(index + 1).padStart(2, '0')}
              </span>
              <div>
                <p className="text-xs font-medium text-foreground">{item.label}</p>
                <p dir={direction} lang={direction === "rtl" ? language ?? undefined : undefined} className="mt-1 text-start text-sm leading-6 text-muted-foreground">
                  {item.text}
                </p>
              </div>
            </li>
          )
        })}
      </ol>
    </details>
  )
}

function SummarySections({
  summary,
  title,
}: {
  summary: CurrentSummary
  title: string
}) {
  if (summary.sections.length === 0) return null

  return (
    <KnowledgeCard title={title}>
      <div className="space-y-5">
        {summary.sections.map((section, index) => (
          <section key={`${section.section_type}-${section.title ?? index}`} className="border-t border-border/70 pt-4 first:border-t-0 first:pt-0">
            {section.title ? <h4 className="text-sm font-semibold text-foreground">{section.title}</h4> : null}
            {section.description ? <p className="mt-1 text-sm leading-6 text-muted-foreground">{section.description}</p> : null}
            {section.items.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {section.items.map((item, itemIndex) => (
                  <li key={`${item.content}-${itemIndex}`} className="text-sm leading-6 text-muted-foreground">
                    {item.content}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ))}
      </div>
    </KnowledgeCard>
  )
}

function TaskDataGroupComponent({ taskStatus, live = false, onRetryTask }: TaskDataGroupProps) {
  const { t, locale } = useI18n()
  const [retryAttempt, setRetryAttempt] = useState<{
    taskId: string
    failedUpdatedAt?: string
  } | null>(null)
  const trackedTaskViewsRef = useRef<Set<string>>(new Set())
  const isDemo = isLocalUiDemo()
  const isLandingDemo = isDemo && taskStatus?.taskId === LANDING_DEMO.id
  const needsTaskPreference = taskStatus?.status === 'completed' && taskStatus.taskId !== LANDING_DEMO.id
  const { snapshot: liveSnapshot, check: taskReadCheck } = useLiveTaskSnapshot(taskStatus, !isDemo && (live || needsTaskPreference))
  const demoArtifact = useLocalDemoArtifact(taskStatus, locale, isDemo && !isLandingDemo)
  const snapshot: TaskSnapshot | null | undefined = isDemo ? resolveTaskSnapshot(taskStatus, demoArtifact.snapshot) : liveSnapshot
  const { outputs, outputCheck, accessStatus, refreshOutputs, recheckOutputs } = useTaskOutputs(snapshot?.taskId, !isDemo)
  const languageResolved = snapshot?.taskId === LANDING_DEMO.id || snapshot?.privateUserSubmission !== undefined
  const explicitLocale = snapshot?.privateUserSubmission ? snapshot.explicitLocale ?? null : null
  const targetLocale = explicitLocale ?? locale
  const outputRecheck = outputCheck === 'failed' || outputCheck === 'rechecking' ? outputCheck : undefined
  const metadataOnly = !languageResolved && outputs !== null && !outputRecheck
  const metadataRecheck = taskReadCheck === 'failed' || taskReadCheck === 'rechecking' ? taskReadCheck : undefined
  const metadataFocusScope = `${snapshot?.taskId}:${locale}:metadata`
  const preferenceChecked = snapshot?.preferenceChecked === true || snapshot?.preferenceChecked === targetLocale
  const focusScope = languageResolved && preferenceChecked ? `${snapshot?.taskId}:${targetLocale}` : metadataFocusScope
  const pendingRecoveryFocus = useRef<string | null>(null)
  const digestHeading = useRef<HTMLHeadingElement>(null)
  const languageStatus = useRef<HTMLParagraphElement>(null)
  const rememberFocusedRemoval = useCallback((element: HTMLElement | null) => {
    if (!element) return
    // Capture focus before the browser blurs a control removed by React.
    return () => {
      if (element.ownerDocument.hasFocus() && element.ownerDocument.activeElement === element) {
        pendingRecoveryFocus.current = focusScope
      }
    }
  }, [focusScope])
  const registerLanguageStatus = useCallback((element: HTMLParagraphElement | null) => {
    languageStatus.current = element
    if (!element) return
    const remember = rememberFocusedRemoval(element)
    return () => {
      remember?.()
      languageStatus.current = null
    }
  }, [rememberFocusedRemoval])
  useLayoutEffect(() => {
    const pending = pendingRecoveryFocus.current
    pendingRecoveryFocus.current = null
    if (pending !== focusScope && pending !== metadataFocusScope) return
    if (document.activeElement !== document.body) return
    const destination = digestHeading.current ?? languageStatus.current
    destination?.focus()
  })
  const audioData = useMemo(() => parseAudioContent(asString(outputs?.find(output => output.kind === 'audio')?.content)), [outputs])
  // Local review uses the complete published output snapshot. Production
  // always reads its persisted summary through the existing task output query.
  const matched = useMemo<PublicSummaryMatch<ChatOutput> | null>(() => {
    if (isLandingDemo) return matchPublicSummaryOutput(landingDemoSummaries.outputs, locale)
    if (!isDemo && outputs && languageResolved) return matchPublicSummaryOutput(outputs, targetLocale)
    return null
  }, [isLandingDemo, isDemo, locale, outputs, languageResolved, targetLocale])
  const summary = isDemo && !isLandingDemo ? demoArtifact.summary : matched?.summary
  const versionStatus = snapshot?.privateUserSubmission && outputs && outputCheck === 'current' && !summary
    ? missingSummaryVersionStatus(outputs, targetLocale, explicitLocale) : null
  const needsPreferenceCheck = snapshot?.status === 'completed' && versionStatus === 'request' && !preferenceChecked
  const taskId = snapshot?.taskId
  useEffect(() => {
    if (needsPreferenceCheck && taskId) void readSubscribedTask(taskId, targetLocale)
  }, [needsPreferenceCheck, snapshot?.preferenceChecked, taskId, targetLocale])
  const recheck = needsPreferenceCheck ? (metadataRecheck ?? 'rechecking') : (metadataOnly ? metadataRecheck : outputRecheck)
  const normalizedStatus = snapshot ? normalizeTaskStatus(snapshot.status) : null

  const hasNewFailure = normalizedStatus === 'failed'
    && retryAttempt?.failedUpdatedAt !== undefined
    && snapshot?.updatedAt !== undefined
    && Date.parse(snapshot.updatedAt) > Date.parse(retryAttempt.failedUpdatedAt)
  // A newer failed row also proves a new attempt when intermediate events were missed.
  if (retryAttempt !== null && (
    snapshot?.taskId !== retryAttempt.taskId || normalizedStatus !== 'failed' || hasNewFailure
  )) {
    setRetryAttempt(null)
  }
  const isRetrying = retryAttempt !== null && retryAttempt.taskId === snapshot?.taskId

  useEffect(() => {
    if (isDemo || normalizedStatus !== 'completed' || !summary || !snapshot?.taskId) return
    if (trackedTaskViewsRef.current.has(snapshot.taskId)) return
    trackedTaskViewsRef.current.add(snapshot.taskId)
    trackGrowthEvent('task_result_view', { locale })
  }, [isDemo, locale, normalizedStatus, snapshot?.taskId, summary])

  if (!snapshot || (!snapshot.videoUrl && normalizedStatus !== 'completed')) return null

  const status = normalizeTaskStatus(snapshot.status)
  const title = getTaskDisplayTitle(
    summary?.title || snapshot.videoTitle,
    snapshot.videoUrl,
    t('chat.tools.status.videoTask')
  )
  const hasSourceMetadata = isUsableTaskTitle(snapshot.videoTitle) || Boolean(snapshot.thumbnailUrl)
  const canRenderVideo = Boolean(snapshot.videoUrl && supportsVideoEmbed(snapshot.videoUrl))
  const playerUrl = snapshot.videoUrl || (languageResolved ? audioData?.audioUrl : undefined)
  const mediaType = canRenderVideo ? 'video' : 'audio'
  const canRenderMedia = canRenderVideo || Boolean(audioData?.audioUrl)
  const showPlayer = canRenderMedia && (hasSourceMetadata || status === 'completed')
  const conclusion = summary?.tl_dr || summary?.overview
  const overview = summary?.overview !== conclusion ? summary?.overview : null
  const keypoints = summary?.keypoints ?? []
  const evidenceItems = summary ? collectEvidence(summary) : []
  const stageLabel = getStageLabel(t, status, snapshot.progress)
  const sourceFailure = status === 'failed'
    ? sourceFailureMessageKey(snapshot.errorMessage)
    : null
  const safeError = status === 'failed' && snapshot.errorMessage
    ? sourceFailure
      ? t(sourceFailure)
      : sanitizeErrorMessage(snapshot.errorMessage, t('chat.directSubmit.unavailable'))
    : null
  const canRetry = status === 'failed' && !sourceFailure && Boolean(onRetryTask)
  const failureMessage = safeError ?? (
    status === 'failed' ? t('chat.directSubmit.unavailable') : null
  )

  const handleRetry = async () => {
    if (!onRetryTask || isRetrying || !canRetry) return
    const attempt = { taskId: snapshot.taskId, failedUpdatedAt: snapshot.updatedAt }
    setRetryAttempt(attempt)
    try {
      const accepted = await onRetryTask(snapshot.taskId)
      if (!accepted) setRetryAttempt((current) => current === attempt ? null : current)
    } catch {
      setRetryAttempt((current) => current === attempt ? null : current)
    }
  }

  const detailAccessStatus = taskReadCheck === 401 || taskReadCheck === 403 ? taskReadCheck : undefined
  const denied = detailAccessStatus ?? accessStatus
  const accessPanel = denied ? (
    <div className="flex flex-wrap items-center gap-x-2">
      <p ref={registerLanguageStatus} tabIndex={-1} role="status" className="px-1 text-sm text-muted-foreground">
        {t(denied === 401 ? 'chat.inlineResult.authenticationRequired' : 'chat.inlineResult.accessDenied')}
      </p>
      {!detailAccessStatus && outputRecheck ? (
        <DigestRecheckButton locale={locale} showProgress checking={outputRecheck === 'rechecking'}
          onRecheck={() => recheckOutputs(!languageResolved)} buttonRef={rememberFocusedRemoval} />
      ) : null}
    </div>
  ) : null
  if (detailAccessStatus && status === 'completed') {
    return <article className="w-full space-y-3" data-testid="inline-task-artifact">{accessPanel}</article>
  }

  return (
    <article className="w-full space-y-3" data-testid="inline-task-artifact">
      {showPlayer && playerUrl ? (
        <VideoPlayer
          mediaType={mediaType}
          videoUrl={playerUrl}
          title={title}
          coverUrl={snapshot.thumbnailUrl}
          audioUrl={audioData?.audioUrl}
          audioCoverUrl={audioData?.coverUrl}
          sourceUrl={snapshot.videoUrl}
        />
      ) : snapshot.videoUrl ? (
        <section className="rounded-2xl border border-border bg-surface-raised px-5 py-4">
          <p className="truncate text-sm font-medium text-foreground">{title}</p>
          {!denied ? (
            <p className="mt-1 text-sm text-muted-foreground" role="status" aria-live="polite">
              {stageLabel}
            </p>
          ) : null}
        </section>
      ) : isUsableTaskTitle(summary?.title || snapshot.videoTitle) ? (
        <h3 className="break-words text-sm font-medium text-foreground">{title}</h3>
      ) : null}

      {showPlayer && !summary && status !== 'completed' && !safeError ? (
        <p className="px-1 text-sm text-muted-foreground" role="status" aria-live="polite">
          {stageLabel}
        </p>
      ) : null}

      {failureMessage ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive" role="alert">
          <p>{failureMessage}</p>
          {canRetry ? (
            <button
              type="button"
              onClick={handleRetry}
              disabled={isRetrying}
              className="rounded-lg border border-destructive/30 bg-background/70 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-background disabled:cursor-wait disabled:opacity-60"
            >
              {isRetrying ? t('chat.retryQueued') : t('chat.retry')}
            </button>
          ) : null}
        </div>
      ) : null}

      {status === 'completed' && summary && outputRecheck ? (
        <DigestReadRecovery locale={locale} target="updates" checking={outputRecheck === 'rechecking'}
          onRecheck={() => recheckOutputs()} buttonRef={rememberFocusedRemoval} />
      ) : null}

      <ResultEngagement taskId={snapshot.taskId} enabled={!isDemo && status === 'completed' && Boolean(summary)}>
      {conclusion ? (
        <KnowledgeCard title={t('tasks.summaryStructured.tldrTitle')} tone="lead" headingRef={digestHeading}>
          <p className="text-[17px] font-medium leading-7 text-foreground">{conclusion}</p>
        </KnowledgeCard>
      ) : null}

      {overview ? (
        <KnowledgeCard title={t('tasks.summaryStructured.overviewTitle')}>
          <p className="whitespace-pre-line text-sm leading-7 text-muted-foreground">{overview}</p>
        </KnowledgeCard>
      ) : null}

      {keypoints.length > 0 ? (
        <KnowledgeCard
          title={t('tasks.summaryStructured.keypointsTitle')}
          meta={String(keypoints.length).padStart(2, '0')}
        >
          <ol>
            {keypoints.map((keypoint, index) => (
              <li
                key={`${keypoint.title}-${index}`}
                className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 border-t border-border/70 py-3 first:border-t-0 first:pt-0 last:pb-0"
              >
                <span aria-hidden="true" className="pt-0.5 text-[11px] font-medium tabular-nums text-primary/80">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <div>
                  <p className="text-sm font-semibold leading-5 text-foreground">{keypoint.title}</p>
                  <p className="mt-1 text-sm leading-6 text-muted-foreground">{keypoint.detail}</p>
                  {keypoint.why_it_matters ? (
                    <p className="mt-2 text-sm leading-6 text-foreground">{keypoint.why_it_matters}</p>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </KnowledgeCard>
      ) : null}

      {summary?.uiBlocks?.length ? <KnowledgeUiBlocks blocks={summary.uiBlocks} /> : null}

      {summary ? (
        <SummarySections
          summary={summary}
          title={t('tasks.summaryStructured.sectionsTitle')}
        />
      ) : null}

      <EvidenceDisclosure
        title={t('tasks.summaryStructured.evidenceLabel')}
        items={evidenceItems}
        sourceLanguage={matched?.output?.transcript_language}
      />

      </ResultEngagement>

      {status === 'completed' ? accessPanel : null}

      {status === 'completed' && !denied && !summary && !safeError && (isDemo || (languageResolved && outputs) || recheck) ? (
        !isDemo && (snapshot.privateUserSubmission || recheck) ? (
          <TaskSummaryVersionStatus
            key={`${snapshot.taskId}-${outputs ? targetLocale : 'read'}`}
            taskId={snapshot.taskId}
            locale={locale}
            target={targetLocale}
            status={needsPreferenceCheck ? (taskReadCheck === 'unavailable' ? 'unavailable' : null) : versionStatus}
            recheck={recheck}
            awaitingTask={!languageResolved || needsPreferenceCheck}
            recoveryButtonRef={rememberFocusedRemoval}
            statusRef={registerLanguageStatus}
            onRecheck={() => {
              if (needsPreferenceCheck) void readSubscribedTask(snapshot.taskId, targetLocale)
              else if (metadataOnly) void readSubscribedTask(snapshot.taskId)
              else recheckOutputs(!languageResolved)
            }}
            onCompleted={refreshOutputs}
          />
        ) : isDemo || outputCheck === 'current' ? (
          <p ref={registerLanguageStatus} tabIndex={-1} className="px-1 text-sm text-muted-foreground">{t('chat.inlineResult.noSummary')}</p>
        ) : null
      ) : null}
    </article>
  )
}

export const TaskDataGroup = memo(TaskDataGroupComponent)
