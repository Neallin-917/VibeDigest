"use client"

import { useI18n } from "@/components/i18n/I18nProvider"

export function FeaturesSection() {
    const { t } = useI18n()

    const examples = {
        Read: (
            <>
                <p className="text-xs font-semibold text-primary-strong">{t("landing.outputSummary")}</p>
                <p className="mt-2 text-base font-medium leading-6">{t("landing.featureNote")}</p>
            </>
        ),
        Verify: (
            <div className="border-s-2 border-primary ps-4">
                <p className="font-medium">{t("landing.featureEvidence")}</p>
                <p className="mt-2 text-xs text-foreground-soft">{t("landing.previewSourceName")} · Peter Steinberger</p>
            </div>
        ),
        Ask: (
            <>
                <p className="ms-auto w-fit rounded-xl rounded-br-sm bg-primary-strong px-4 py-2 text-primary-foreground">
                    {t("landing.featureQuestion")}
                </p>
                <p className="mt-4">{t("landing.featureAnswer")}</p>
            </>
        ),
    }

    return (
        <section id="features" aria-labelledby="features-heading" className="scroll-mt-6 px-5 pt-12 sm:px-6 md:pt-24">
            <div className="mx-auto max-w-[1184px]">
                <h2 id="features-heading" className="mb-8 text-2xl font-semibold leading-tight tracking-[-0.035em] text-foreground sm:text-[32px]">
                    {t("landing.featuresTitlePrefix")}
                </h2>
                <div className="landing-features-grid grid gap-8 md:grid-cols-3 md:gap-6">
                    {(["Read", "Verify", "Ask"] as const).map((feature) => (
                        <div key={feature} className="grid min-w-0 md:row-span-2 md:grid-rows-subgrid md:gap-4">
                            <div aria-hidden="true" className="flex min-h-40 overflow-hidden rounded-2xl bg-surface-subtle px-4 pt-6 lg:px-6">
                                <div className="w-full rounded-t-xl bg-surface-raised p-4 text-sm leading-5 text-foreground shadow-sm lg:p-6">
                                    {examples[feature]}
                                </div>
                            </div>
                            <div className="mt-4 md:mt-0">
                                <h3 className="text-lg font-semibold leading-6 text-foreground">
                                    {t(`landing.feature${feature}Title`)}
                                </h3>
                                <p className="mt-2 text-sm leading-6 text-foreground-soft">
                                    {t(`landing.feature${feature}Description`)}
                                </p>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </section>
    )
}
