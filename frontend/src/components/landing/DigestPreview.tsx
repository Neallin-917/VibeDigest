"use client"

import { useState } from "react"
import Image from "next/image"
import Link from "next/link"
import { ArrowUpRight, Video, ArrowRight, MessageCircle, BookOpen } from "lucide-react"
import { useI18n } from "@/components/i18n/I18nProvider"
import { Button } from "@/components/ui/button"
import { LANDING_DEMO } from "@/lib/landing-demo"

export function DigestPreview() {
    const { locale, t } = useI18n()
    const [coverUnavailable, setCoverUnavailable] = useState(false)
    const hasSummary = LANDING_DEMO.summaryLocales.some((summaryLocale) => summaryLocale === locale)

    return (
        <section id="digest-preview-title" aria-labelledby="digest-preview-heading"
            className="landing-digest grid scroll-mt-8 rounded-2xl bg-surface-raised text-foreground md:grid-cols-[32%_1fr] lg:grid-cols-[26%_42%_32%]">
            <h2 id="digest-preview-heading" className="sr-only">{t("landing.exampleDigest")}</h2>
            <aside aria-label={t("landing.previewSourceLabel")} className="p-4 sm:p-6 lg:p-8">
                <a href={LANDING_DEMO.video_url} target="_blank" rel="noopener noreferrer"
                    aria-label={`${t("landing.previewSourceLabel")}: ${t("landing.previewTitle")}`}
                    className="group/source grid grid-cols-[32%_1fr] items-center gap-x-4 gap-y-2 rounded-lg md:block">
                    <div className="relative row-span-2 flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-surface-subtle">
                        {coverUnavailable ? <Video className="size-8 text-primary" aria-hidden="true" /> : (
                            <Image src="/landing-openclaw.jpg" alt="" fill sizes="(min-width: 768px) 248px, 30vw"
                                className="object-cover" onError={() => setCoverUnavailable(true)} />
                        )}
                    </div>
                    <div className="md:mt-4">
                        <p className="text-xs leading-4 text-foreground-subtle">AI Engineer</p>
                        <h3 className="mt-1 text-sm font-semibold leading-snug group-hover/source:text-primary md:text-lg">{t("landing.previewTitle")}</h3>
                    </div>
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-primary-strong md:mt-4">
                        {t("landing.watchOriginal")}<ArrowUpRight className="size-4" aria-hidden="true" />
                    </span>
                </a>
            </aside>
            <div className="border-t border-border/60 px-4 py-6 sm:px-6 md:my-6 md:border-t-0 md:border-l md:py-0 lg:my-8 lg:px-8">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-primary-strong">
                    <BookOpen className="size-4" aria-hidden="true" />{t("landing.outputSummary")}
                </h3>
                <p className="mt-4 text-balance text-2xl font-semibold leading-tight tracking-tight lg:text-[28px]">{t("landing.previewBrief")}</p>
                <h3 className="mt-6 text-sm font-semibold">{t("landing.outputKeyIdeas")}</h3>
                <p className="mt-2 text-base leading-6 text-foreground-soft">
                    <span>{t("landing.previewPointOne")}</span>{" "}
                    <span>{t("landing.previewPointTwo")}</span>{" "}
                    <a href={LANDING_DEMO.video_url} target="_blank" rel="noopener noreferrer"
                        aria-label={`${t("landing.previewSourceLabel")} 1 · Peter Steinberger`}
                        className="mt-2 flex min-h-8 w-fit items-center gap-1 rounded-md bg-surface-subtle px-2 text-xs font-semibold text-primary-strong hover:underline">
                        [1] Peter Steinberger <ArrowUpRight aria-hidden="true" className="size-3" />
                    </a>
                </p>
            </div>
            <div className="m-2 mt-0 flex flex-col gap-4 rounded-xl bg-surface-subtle/70 p-4 sm:p-6 md:col-span-2 lg:col-span-1 lg:mt-2">
                <p className="flex items-center gap-2 text-sm font-semibold text-primary-strong">
                    <MessageCircle className="size-4" aria-hidden="true" />{t("landing.outputFollowUp")}
                </p>
                <dl className="text-sm leading-6">
                    <dt className="ms-auto w-fit rounded-xl rounded-br-sm bg-primary-strong px-4 py-2 font-medium text-primary-foreground">{t("landing.previewQuestion")}</dt>
                    <dd className="mt-4 text-foreground-soft">{t("landing.previewAnswer")}</dd>
                </dl>
                {hasSummary && (
                    <Button asChild variant="outline" className="mt-auto min-h-11 w-full justify-between gap-2 rounded-xl border-transparent bg-surface-raised px-4 text-sm text-primary-strong shadow-sm motion-reduce:transition-none motion-reduce:active:scale-100">
                        <Link href={`/${locale}/chat?task=${LANDING_DEMO.id}`}>
                            {t("landing.previewOpen")}<ArrowRight className="size-4" aria-hidden="true" />
                        </Link>
                    </Button>
                )}
            </div>
        </section>
    )
}
