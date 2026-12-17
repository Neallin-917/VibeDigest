import { getSupportedUrlDetails } from "@/lib/urls"
import { ResultEngagement } from '@/components/EngagementTracker'

import { createClient } from "@/lib/supabase-server"
import type { Metadata } from "next"
import { redirect, permanentRedirect, notFound } from "next/navigation"
import Link from "next/link"
import ReactMarkdown from "react-markdown"
import { publicDigestMarkdown } from "@/lib/public-digest-markdown"
import remarkGfm from "remark-gfm"
import { buildLocalizedPath } from "@/lib/seo"
import {
    buildDetailedSummaryMarkdown,
    buildSummaryMarkdown,
    toPlainText,
    truncateText,
    matchPublicSummaryOutput,
} from "@/lib/summary-contract"
import { Badge } from "@/components/ui/badge"
import { Heading, Text } from "@/components/ui/typography"
import { cn } from "@/lib/utils"
import { normalizeTaskStatus, sourceFailureMessageKey } from "@/lib/safe-error"
import { createTranslator, getLocaleDisplayName, isLocale, type Locale } from "@/lib/i18n"
import { getRawMessages } from "@/lib/i18n-messages"
import { shouldUseDemoFixtures } from "@/lib/local-ui-demo"
import { resolvePodcastSourceId } from "@/lib/podcast-sources"
import { getDemoFixtureTask } from "@/components/templates/demoFixtures"
import { ArrowLeft, ExternalLink } from "lucide-react"
import { KnowledgeUiBlocks } from "@/components/chat/KnowledgeUiBlocks"
import { TaskSourceCover } from "@/components/tasks/TaskSourceCover"
import { cache } from "react"
import { TaskFollowUp } from "@/components/tasks/TaskFollowUp"
import { PublicDigestActions } from "@/components/tasks/PublicDigestActions"
import { TaskContentDisclosure } from "@/components/tasks/TaskContentDisclosure"
import { TaskReadingNav } from "@/components/tasks/TaskReadingNav"
import readingStyles from "@/components/tasks/task-reading.module.css"
import { evidenceDirection } from "@/lib/summary-contract"
import { explicitSummaryLocale, missingSummaryVersionStatus } from "@/lib/task-summary-version"
import { TaskSummaryVersionStatus } from "@/components/tasks/TaskSummaryVersionStatus"
import { TaskDetailRefresh } from "@/components/tasks/TaskDetailRefresh"
import { parseLibraryReturnHref } from "@/lib/library-navigation"
import { buildTaskReturnSuffix, getSingleSearchParam, THREAD_ID_PATTERN, type TaskReturnState } from "@/lib/task-navigation"
import {
    buildPublicTaskJsonLd,
    buildPublicTaskMetadata,
    buildTaskSlug,
    isPublishedPublicTask,
    resolveEvidenceLanguageTag,
    resolveSummaryLanguageTag,
    serializeJsonLd,
} from "@/lib/public-task-seo"

type Props = {
    params: Promise<{
        lang: string
        id: string
        slug: string
    }>
    searchParams: Promise<TaskReturnState>
}

function buildLibraryHref(locale: string, returnState: Awaited<Props["searchParams"]>) {
    const from = parseLibraryReturnHref(returnState.from)
    if (from) return from
    const params = new URLSearchParams()
    const source = getSingleSearchParam(returnState.fromShow)
    const query = getSingleSearchParam(returnState.fromQuery)
    if (/^[a-z0-9-]{1,64}$/.test(source)) params.set("show", source)
    if (query) params.set("q", query.slice(0, 120))
    const search = params.toString()
    return `/${locale}/explore${search ? `?${search}` : ""}`
}


function getSourceLabel(videoUrl: string, author?: string | null) {
    if (author?.trim()) return author.trim()
    try {
        return new URL(videoUrl).hostname.replace(/^www\./, "")
    } catch {
        return videoUrl
    }
}

function getOptionalValue(value: unknown, key: string) {
    if (!value || typeof value !== "object") return undefined
    return key.split(".").reduce<unknown>((current, part) => {
        if (!current || typeof current !== "object") return undefined
        return (current as Record<string, unknown>)[part]
    }, value)
}

function getOptionalString(value: unknown, key: string) {
    const candidate = getOptionalValue(value, key)
    return typeof candidate === "string" ? candidate.trim() : ""
}

function getOptionalNumber(value: unknown, key: string) {
    if (!value || typeof value !== "object") return null
    const candidate = (value as Record<string, unknown>)[key]
    return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null
}

function formatDuration(seconds: number | null, locale: Locale) {
    if (seconds === null || seconds <= 0) return ""
    const totalMinutes = Math.max(1, Math.round(seconds / 60))
    const hours = Math.floor(totalMinutes / 60)
    const minutes = totalMinutes % 60

    if (hours === 0) {
        if (locale === "zh") return `${minutes} 分钟`
        return `${minutes} min`
    }

    if (locale === "zh") return `${hours} 小时${minutes ? ` ${minutes} 分钟` : ""}`
    return `${hours} hr${minutes ? ` ${minutes} min` : ""}`
}

function formatSourceDate(value: string, locale: Locale) {
    if (!value) return ""
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return ""
    const dateLocale = locale === "zh" ? "zh-CN" : "en-US"
    return new Intl.DateTimeFormat(dateLocale, {
        year: "numeric",
        month: "short",
        day: "numeric",
    }).format(date)
}

function formatTimestamp(seconds: number) {
    const totalSeconds = Math.max(0, Math.floor(seconds))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const remainder = totalSeconds % 60
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
        : `${minutes}:${String(remainder).padStart(2, "0")}`
}

function evidenceSourceLink(videoUrl: string | null | undefined, seconds?: number) {
    if (!videoUrl) return null
    try {
        const supportedSource = getSupportedUrlDetails(videoUrl)
        const url = new URL(supportedSource?.href ?? videoUrl)
        if (url.protocol !== "http:" && url.protocol !== "https:") return null
        const [kind, id] = url.pathname.split("/").filter(Boolean)
        const privacyEmbed = (url.hostname === "youtube-nocookie.com" || url.hostname.endsWith(".youtube-nocookie.com"))
            && kind === "embed" && Boolean(id)
        const isYouTubeVideo = supportedSource?.source === "youtube" || privacyEmbed
        if (isYouTubeVideo && typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
            const isShortLink = url.hostname.replace(/^www\./, "") === "youtu.be"
            if (!isShortLink && (kind === "shorts" || kind === "live")) {
                url.searchParams.set("v", id)
                url.pathname = "/watch"
            }
            const embed = !isShortLink && kind === "embed"
            for (const param of ["t", "start", "time_continue"]) url.searchParams.delete(param)
            if (/^#t=/.test(url.hash)) {
                const fragment = new URLSearchParams(url.hash.slice(1))
                fragment.delete("t")
                url.hash = fragment.toString()
            }
            url.searchParams.set(embed ? "start" : "t", embed ? String(Math.floor(seconds)) : `${Math.floor(seconds)}s`)
            return { href: url.href, time: formatTimestamp(seconds), isYouTubeVideo }
        }
        return { href: url.href, time: null, isYouTubeVideo }
    } catch {
        return null
    }
}

type TaskOutput = {
    kind: string
    content: unknown
    status: string | null
    locale?: string | null
    created_at?: string | null
    updated_at?: string | null
    provenance?: unknown
}

const DETAIL_COPY = {
    en: {
        back: "Back to podcast library", source: "Source",
        more: "Read more", less: "Show less",
        morePoint: "Show more", lessPoint: "Show less",
        moreFull: "Expand full summary", lessFull: "Collapse full summary",
        summary: "Summary", keyIdeas: "Key ideas", fullSummary: "Read the full digest", original: "Open Original Video",
        share: "Copy share link", copied: "Copied", copyFailed: "Copy failed",
        evidenceGuide: "Supporting text may be transcribed, translated, or paraphrased.",
        whyItMatters: "Why it matters", evidence: "Supporting evidence", openAt: "Open source at", openSource: "Open original source",
        failed: "This task did not complete. You can retry it below.",
        pending: "Summary not available yet. Check back once processing completes.",
        summaryAvailableIn: (language: string) => `This digest is currently available in ${language}.`,
        switchToLanguage: (language: string) => `Open the ${language} version`,
        processedVideo: "Processed Video",
        followUp: {
            title: "Ask about this source",
            restoring: "Restoring your latest conversation...",
            restoreFailed: "The previous conversation could not be restored. Start a new one below.",
        },
        status: { completed: "Completed", processing: "Processing", pending: "Queued", failed: "Failed" },
    },
    zh: {
        back: "返回播客库", source: "来源",
        more: "展开摘要", less: "收起摘要",
        morePoint: "展开观点", lessPoint: "收起观点",
        moreFull: "展开完整整理", lessFull: "收起完整整理",
        summary: "内容摘要", keyIdeas: "关键观点", fullSummary: "完整整理", original: "打开原视频",
        share: "复制分享链接", copied: "已复制", copyFailed: "复制失败",
        evidenceGuide: "支撑文字可能经过转录、翻译或转述。",
        whyItMatters: "为什么重要", evidence: "支撑证据", openAt: "打开原视频时间点", openSource: "查看原始来源",
        failed: "这项任务未能完成，可以在下方重试。",
        pending: "整理内容尚未生成，请在处理完成后回来查看。",
        summaryAvailableIn: (language: string) => `该整理当前提供${language}版本。`,
        switchToLanguage: (language: string) => `打开${language}版本`,
        processedVideo: "已处理视频",
        followUp: {
            title: "基于本期内容继续追问",
            restoring: "正在恢复最近的对话...",
            restoreFailed: "未能恢复之前的对话，可以在下方开始新对话。",
        },
        status: { completed: "已完成", processing: "处理中", pending: "排队中", failed: "失败" },
    },
} as const

async function loadTaskAndOutputs(id: string, lang: string) {
    if (shouldUseDemoFixtures() && isLocale(lang)) {
        const fixture = getDemoFixtureTask(id, lang)
        if (fixture) {
            return {
                task: fixture,
                outputs: (fixture.task_outputs || []) as TaskOutput[],
            }
        }
    }

    const supabase = await createClient()

    // A left embed preserves accessible tasks that have no summary yet.
    // Both the parent record and its outputs remain subject to the reader's RLS.
    const { data, error } = await supabase
        .from('tasks')
        .select(`id, video_title, video_url, thumbnail_url, author, author_url, duration, upload_date, status, error_message, is_demo, publication_status, podcast_source_slug, published_at, updated_at, public_quality_flags, workload_kind, guest_id, is_deleted, preferred_summary_locale:output_intent->>preferred_summary_locale, locale_source:output_intent->>locale_source, target_locale:output_intent->>target_locale,
            task_outputs(kind, content, status, locale, created_at, updated_at, provenance)`)
        .eq('id', id)
        .eq('task_outputs.kind', 'summary')
        .order('created_at', { referencedTable: 'task_outputs', ascending: false })
        .maybeSingle()

    if (error) throw new Error("Failed to load task details", { cause: error })
    if (!data) return { task: null, outputs: [] }

    const { task_outputs, ...task } = data
    return { task, outputs: task_outputs as TaskOutput[] }
}

// Metadata and the page share one request-scoped read and language match.
const getTaskAndOutputs = cache(async (id: string, lang: string) => {
    const { task, outputs } = await loadTaskAndOutputs(id, lang)
    const locale = isLocale(lang) ? lang : "en"
    const publicSummary = matchPublicSummaryOutput(
        outputs,
        locale,
        getOptionalString(task, "public_quality_flags.language"),
        getOptionalValue(task, "public_quality_flags.available_languages")
    )
    return { task, outputs, publicSummary }
})

export async function generateMetadata(props: Props): Promise<Metadata> {
    const params = await props.params;
    const { id, lang } = params
    const { task, publicSummary } = await getTaskAndOutputs(id, lang)

    if (!task) {
        return {
            title: "Task Not Found",
        }
    }

    const locale = isLocale(lang) ? lang : "en"
    const summaryText = publicSummary.summary ? truncateText(toPlainText(buildSummaryMarkdown(publicSummary.summary, locale)), 160) : ""

    return buildPublicTaskMetadata({
        locale,
        task: { ...task, id },
        summary: summaryText,
        summaryLanguage: publicSummary.summary?.language,
        hasCompletedSummary: publicSummary.routeMatches,
        availableLocales: publicSummary.availableLocales,
        canonicalLocale: publicSummary.routeMatches ? locale : publicSummary.alternativeLocale ?? locale,
    })
}

export default async function TaskDetailPage(props: Props) {
    const [params, returnState] = await Promise.all([props.params, props.searchParams])
    const { id, lang, slug } = params
    const locale = isLocale(lang) ? lang : "en"
    const copy = DETAIL_COPY[locale]
    const { task, outputs, publicSummary } = await getTaskAndOutputs(id, lang)

    if (!task) {
        notFound()
    }

    // SLUG ENFORCEMENT
    const correctSlug = buildTaskSlug(task.video_title)
    if (slug !== correctSlug) {
        const href = `/${lang}/tasks/${id}/${correctSlug}${buildTaskReturnSuffix(returnState, locale)}`
        // Only publicly published, locale-matched digests are permanent aliases.
        // Streaming responses use Next's immediate meta refresh instead of an HTTP 308.
        if (isPublishedPublicTask(task, publicSummary.routeMatches)) permanentRedirect(href)
        redirect(href)
    }

    // RLS only exposes non-demo user submissions to their owner. Public digests
    // always follow the route and the database's published-language projection.
    const ownerTask = !task.is_demo && getOptionalValue(task, "guest_id") == null && getOptionalValue(task, "is_deleted") !== true
        && getOptionalString(task, "workload_kind") === "user_submission"
    const explicitLocale = explicitSummaryLocale(task)
    const preview = getSingleSearchParam(returnState.version)
    // The secondary "open existing version" link is a reading choice, not a generation request.
    const previewExists = ownerTask && isLocale(preview) && (
        outputs.some(output => output.locale === preview) || matchPublicSummaryOutput(outputs, preview).routeMatches
    )
    const previewLocale = previewExists ? preview : null
    const contentLocale = ownerTask ? previewLocale ?? explicitLocale ?? locale : locale
    const digest = ownerTask ? matchPublicSummaryOutput(outputs, contentLocale) : publicSummary
    const summaryOutput = digest.output
    const structuredSummary = digest.summary
    const detailedSummaryMarkdown = structuredSummary ? buildDetailedSummaryMarkdown(structuredSummary, contentLocale) : ""
    const hasSummary = Boolean(structuredSummary)
    const summaryExcerpt = structuredSummary ? truncateText(toPlainText(buildSummaryMarkdown(structuredSummary, contentLocale)), 200) : ""
    const leadSummary = structuredSummary?.tl_dr || structuredSummary?.overview || summaryExcerpt
    const keypoints = structuredSummary?.keypoints ?? []
    const originalSource = evidenceSourceLink(task.video_url)
    const visibleKeypoints = (ownerTask ? keypoints : keypoints.slice(0, 3)).map(point => ({
        ...point,
        sourceLink: point.startSeconds === undefined ? originalSource : evidenceSourceLink(task.video_url, point.startSeconds),
    }))
    const visualBlocks = structuredSummary?.uiBlocks ?? []
    const title = task.video_title || copy.processedVideo
    const displayTitle = ((ownerTask && structuredSummary?.title) || title).replaceAll("—", "-")
    const sourceCover = task.thumbnail_url && (
        <span className="block w-[120px] shrink-0 lg:w-[140px]" aria-hidden={originalSource ? true : undefined}>
            <TaskSourceCover thumbnailUrl={task.thumbnail_url} title={displayTitle} />
        </span>
    )
    const status = normalizeTaskStatus(task.status)
    const sourceFailure = sourceFailureMessageKey(getOptionalString(task, "error_message"))
    const failureCopy = sourceFailure
        ? createTranslator(getRawMessages(locale))(sourceFailure)
        : copy.failed
    const initialThreadId = getSingleSearchParam(returnState.threadId)
    const sourceLabel = task.video_url ? getSourceLabel(task.video_url, task.author) : ""
    const sourceId = resolvePodcastSourceId({
        sourceSlug: getOptionalString(task, "podcast_source_slug"),
        author: getOptionalString(task, "author"),
        videoUrl: getOptionalString(task, "video_url"),
    })
    const sourceAuthorUrl = getOptionalString(task, "author_url")
    const sourceDuration = getOptionalString(task, "durationLabel") || formatDuration(getOptionalNumber(task, "duration"), locale)
    const sourceUploadDate = getOptionalString(task, "upload_date")
    const sourceDateLabel = formatSourceDate(sourceUploadDate, locale)
    const canonicalUrl = buildLocalizedPath(locale, `/tasks/${id}/${correctSlug}`)
    const isPublicDigest = isPublishedPublicTask(task, publicSummary.routeMatches)
    const jsonLd = isPublicDigest
        ? buildPublicTaskJsonLd({
            locale,
            task: { ...task, id },
            canonicalUrl,
            description: summaryExcerpt || leadSummary || title,
            contentLanguage: structuredSummary?.language,
            contentModifiedAt: summaryOutput?.updated_at,
        })
        : null
    const summaryLanguageTag = resolveSummaryLanguageTag(structuredSummary?.language, locale)
    const evidenceLanguageTag = resolveEvidenceLanguageTag(getOptionalString(summaryOutput?.provenance, "transcript_language"))
    const arabicScript = new Intl.Locale(evidenceLanguageTag).maximize().script === "Arab"
    const versionStatus = ownerTask && status === "completed" && !hasSummary
        ? missingSummaryVersionStatus(outputs, contentLocale, explicitLocale) : null
    const languageSwitchLocale = digest.alternativeLocale
    let languageSwitchHref = ""
    if (languageSwitchLocale) {
        if (ownerTask) {
            const params = new URLSearchParams(buildTaskReturnSuffix(returnState, locale))
            params.set("version", languageSwitchLocale)
            languageSwitchHref = `/${locale}/tasks/${id}/${correctSlug}?${params}`
        } else {
            languageSwitchHref = `/${languageSwitchLocale}/tasks/${id}/${correctSlug}${buildTaskReturnSuffix(returnState, locale, languageSwitchLocale)}`
        }
    }
    const languageSwitchLabel = languageSwitchLocale
        ? getLocaleDisplayName(languageSwitchLocale, locale)
        : ""
    const statusVariantMap: Record<string, "success" | "processing" | "secondary" | "destructive"> = {
        completed: "success",
        processing: "processing",
        pending: "secondary",
        failed: "destructive",
    }
    const statusLabel = copy.status[status as keyof typeof copy.status] || copy.status.processing
    const statusVariant = statusVariantMap[status] || "processing"

    const readingItems = [
        { id: "task-summary-title", label: copy.summary },
        ...(hasSummary && visibleKeypoints.length > 0 ? [
            { id: "task-key-ideas-title", label: copy.keyIdeas },
            ...visibleKeypoints.slice(0, 3).map((point, index) => ({ id: `task-idea-${index}`, label: point.title, depth: 1 })),
        ] : []),
        { id: "task-follow-up", label: copy.followUp.title },
        ...(hasSummary && detailedSummaryMarkdown ? [{ id: "task-full-summary-title", label: copy.fullSummary }] : []),
    ]

    return (
        <div className={cn(readingStyles.page, "relative z-10 min-h-0 w-full flex-1 px-5 pb-24 pt-1 sm:px-6 sm:pt-5 md:pb-12")}>
            <TaskDetailRefresh taskId={id} />
            {jsonLd ? (
                <script
                    type="application/ld+json"
                    dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
                />
            ) : null}
            <div className={readingStyles.layout}>
                <TaskReadingNav items={readingItems} title={locale === "zh" ? "本篇内容" : "In this digest"} />
                <div className={readingStyles.content}>
                <ResultEngagement taskId={id} enabled={hasSummary && !task.is_demo && task.status === 'completed'} regions>
                <header>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <Link
                            href={buildLibraryHref(locale, returnState)}
                            className="inline-flex min-h-10 items-center gap-2 rounded-full text-sm font-semibold text-emerald-700 transition-colors hover:text-emerald-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:text-foreground-soft dark:focus-visible:ring-ring dark:hover:text-foreground dark:hover:bg-accent"
                        >
                            <ArrowLeft className="size-4" aria-hidden="true" />
                            {copy.back}
                        </Link>
                        {isPublicDigest ? (
                            <PublicDigestActions
                                locale={locale}
                                source={sourceId}
                                canonicalUrl={canonicalUrl}
                                copy={{
                                    share: copy.share,
                                    copied: copy.copied,
                                    copyFailed: copy.copyFailed,
                                }}
                            />
                        ) : null}
                    </div>
                    {status !== "completed" && (
                        <div className="mt-3">
                            <Badge variant={statusVariant}>{statusLabel}</Badge>
                        </div>
                    )}
                    <div className={readingStyles.introduction}>
                        <div className={readingStyles.titleBlock}>
                            <Heading
                                as="h1"
                                variant="display"
                                className={readingStyles.title}
                            >
                                {displayTitle}
                            </Heading>
                            {(sourceLabel || sourceDuration || sourceDateLabel) && (
                                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                                    {sourceLabel && (sourceAuthorUrl ? (
                                        <a href={sourceAuthorUrl} target="_blank" rel="noopener noreferrer" className="font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{sourceLabel}</a>
                                    ) : <span className="font-medium text-foreground/80">{sourceLabel}</span>)}
                                    {sourceDuration && <span className="border-l border-border pl-3">{sourceDuration}</span>}
                                    {sourceDateLabel && (
                                        <time className="border-l border-border pl-3" dateTime={sourceUploadDate}>
                                            {sourceDateLabel}
                                        </time>
                                    )}
                                </div>
                            )}
                        </div>
                        <div className={readingStyles.summary}>
                            <section className="min-w-0 space-y-2" aria-labelledby="task-summary-title">
                                <Heading as="h2" variant="h2" id="task-summary-title" className="scroll-mt-28 text-xs font-medium text-muted-foreground sm:text-sm">
                                    {copy.summary}
                                </Heading>
                                {hasSummary ? (
                                    <div data-engagement-region>
                                    <TaskContentDisclosure preview={leadSummary} maxLines={6} moreLabel={copy.more} lessLabel={copy.less} className="text-lg font-medium leading-relaxed tracking-tight sm:text-xl">
                                        <p lang={summaryLanguageTag}>{leadSummary}</p>
                                    </TaskContentDisclosure>
                                    </div>
                                ) : languageSwitchHref || versionStatus ? (
                                    <div className="max-w-[46rem] space-y-3">
                                        {versionStatus ? (
                                            <TaskSummaryVersionStatus key={`${id}-${contentLocale}`} taskId={id} locale={locale} target={contentLocale} status={versionStatus} />
                                        ) : (
                                            <Text tone="muted">{copy.summaryAvailableIn(languageSwitchLabel)}</Text>
                                        )}
                                        {languageSwitchHref && <Link
                                            href={languageSwitchHref}
                                            className="inline-flex min-h-10 items-center rounded-full text-sm font-semibold text-emerald-700 transition-colors hover:text-emerald-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:text-foreground-soft dark:focus-visible:ring-ring dark:hover:text-foreground dark:hover:bg-accent"
                                        >
                                            {copy.switchToLanguage(languageSwitchLabel)}
                                        </Link>}
                                    </div>
                                ) : (
                                    <Text tone="muted">
                                        {status === "failed"
                                            ? failureCopy
                                            : copy.pending}
                                    </Text>
                                )}
                            </section>
                        </div>
                        <aside data-slot="task-source-media" className={readingStyles.source} aria-labelledby="task-source-title">
                            <h2 id="task-source-title" className="sr-only">{copy.source}</h2>
                            {originalSource ? (
                                <a href={originalSource.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 min-w-0 items-center gap-5 rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:text-sm">
                                    {sourceCover}
                                    <span className="inline-flex min-w-0 items-center gap-2">
                                        <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                                        {originalSource.isYouTubeVideo ? copy.original : copy.openSource}
                                    </span>
                                </a>
                            ) : sourceCover}
                        </aside>
                    </div>
                </header>
                <div className={readingStyles.sections}>
                    <article data-engagement-region className={cn("grid min-w-0 items-start gap-6 border-t border-border/70 pt-5", visualBlocks.length > 0 && "lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-10")}>
                        {hasSummary && visibleKeypoints.length > 0 && (
                            <section className="min-w-0 space-y-3" aria-labelledby="task-key-ideas-title">
                                <Heading as="h2" variant="h2" id="task-key-ideas-title" className="scroll-mt-28">
                                    {copy.keyIdeas}
                                </Heading>
                                <p className="text-sm leading-6 text-muted-foreground">{copy.evidenceGuide}</p>
                                <ol className="divide-y divide-border/70">
                                    {visibleKeypoints.map((keypoint, index) => (
                                        <li
                                            key={`${keypoint.title}-${index}`}
                                            className="min-w-0"
                                        >
                                            <div data-slot="task-keypoint" className="py-6">
                                                <div className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-3">
                                                    <span className="flex size-7 items-center justify-center rounded-full bg-primary/10 text-xs font-medium tabular-nums text-primary" aria-hidden="true">
                                                        {String(index + 1).padStart(2, "0")}
                                                    </span>
                                                    <h3 id={`task-idea-${index}`} lang={summaryLanguageTag} className="scroll-mt-32 text-base font-semibold leading-7 text-foreground sm:text-lg">{keypoint.title}</h3>
                                                </div>
                                                <div className="ml-10 mt-2">
                                                    <TaskContentDisclosure preview={keypoint.detail} maxLines={14} moreLabel={copy.morePoint} lessLabel={copy.lessPoint}>
                                                        <p lang={summaryLanguageTag} className="text-base leading-8 text-muted-foreground">{keypoint.detail}</p>
                                                        {keypoint.why_it_matters && (
                                                            <p className="mt-3 text-sm leading-6 text-foreground/80">
                                                                <span className="font-semibold">{copy.whyItMatters}: </span>
                                                                <span lang={summaryLanguageTag}>{keypoint.why_it_matters}</span>
                                                            </p>
                                                        )}
                                                        <div className="mt-3 border-l-2 border-primary/30 pl-3">
                                                            <p className="text-xs font-semibold text-primary">{copy.evidence}</p>
                                                            <p
                                                                lang={evidenceLanguageTag}
                                                                dir={evidenceDirection(arabicScript, keypoint.evidence)}
                                                                className="pb-1 pt-2 text-start text-sm leading-6 text-muted-foreground"
                                                            >
                                                                {keypoint.evidence}
                                                            </p>
                                                            {keypoint.sourceLink && (
                                                                <a
                                                                    href={keypoint.sourceLink.href}
                                                                    aria-describedby={`task-idea-${index}`}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="mb-1 inline-flex min-h-8 items-center rounded-full text-xs font-semibold text-emerald-700 hover:text-emerald-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:text-foreground-soft dark:focus-visible:ring-ring dark:hover:text-foreground"
                                                                >
                                                                    {keypoint.sourceLink.time ? `${copy.openAt} ${keypoint.sourceLink.time}` : copy.openSource}
                                                                    <ExternalLink className="ml-1.5 size-3" aria-hidden="true" />
                                                                </a>
                                                            )}
                                                        </div>
                                                    </TaskContentDisclosure>
                                                </div>
                                            </div>
                                        </li>
                                    ))}
                                </ol>
                            </section>
                        )}
                        {visualBlocks.length > 0 && (
                            <div data-slot="task-visuals" lang={summaryLanguageTag} className="min-w-0">
                                <KnowledgeUiBlocks blocks={visualBlocks} />
                            </div>
                        )}
                    </article>
                    <div id="task-follow-up" className={readingStyles.followUp}>
                        <TaskFollowUp
                            taskId={id}
                            taskStatus={status}
                            videoTitle={title}
                            videoUrl={task.video_url}
                            thumbnailUrl={task.thumbnail_url}
                            initialThreadId={THREAD_ID_PATTERN.test(initialThreadId) ? initialThreadId : null}
                            sourceId={sourceId}
                            copy={copy.followUp}
                        />
                    </div>
                    {hasSummary && detailedSummaryMarkdown && (
                        <section data-engagement-region className="min-w-0 border-y border-border/70 py-5" aria-labelledby="task-full-summary-title">
                            <Heading as="h2" variant="h2" id="task-full-summary-title" className="mb-5">{copy.fullSummary}</Heading>
                            <TaskContentDisclosure preview={summaryExcerpt} maxLines={24} moreLabel={copy.moreFull} lessLabel={copy.lessFull}>
                                <div className="prose prose-sm max-w-none prose-slate dark:prose-invert md:prose-base">
                                    <ReactMarkdown
                                        remarkPlugins={isPublicDigest && getOptionalValue(task, "is_deleted") === false
                                            ? [remarkGfm, publicDigestMarkdown(id, locale)]
                                            : [remarkGfm]}
                                        components={{
                                            h3: ({ node, ...props }) => {
                                                void node
                                                return <h3 lang={summaryLanguageTag} {...props} />
                                            },
                                            p: ({ node, ...props }) => {
                                                void node
                                                return <p lang={summaryLanguageTag} {...props} />
                                            },
                                            li: ({ node, ...props }) => {
                                                void node
                                                return <li lang={summaryLanguageTag} {...props} />
                                            },
                                        }}
                                    >
                                        {detailedSummaryMarkdown}
                                    </ReactMarkdown>
                                </div>
                            </TaskContentDisclosure>
                        </section>
                    )}

                </div>
                </ResultEngagement>
                <p className="mt-12 border-t border-border pt-6 text-xs text-muted-foreground">
                    <a href="https://www.rareui.com/" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center hover:text-foreground">Components by Rare UI ↗</a>
                </p>
                </div>
            </div>
        </div>
    )
}
