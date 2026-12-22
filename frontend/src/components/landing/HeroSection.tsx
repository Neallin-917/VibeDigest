"use client"

import { useI18n } from "@/components/i18n/I18nProvider"
import { ChatInput } from "@/components/chat/ChatInput"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { v4 as uuidv4 } from "uuid"
import { getSupportedUrlDetails } from "@/lib/urls"
import { trackGrowthEvent } from "@/lib/growth-events"
import { useCurrentUserQuery } from "@/hooks/useAccountQueries"
import { DigestPreview } from "./DigestPreview"
import { savePendingHandoff } from "@/lib/pending-handoff"

export function HeroSection() {
    const { t, locale } = useI18n()
    const router = useRouter()
    const [hasUrlError, setHasUrlError] = useState(false)
    const {
        data: currentUser,
        isPending: isAccountPending,
        refetch: refetchCurrentUser,
    } = useCurrentUserQuery()

    const handleHeroSubmit = async (text: string) => {
        const source = getSupportedUrlDetails(text)
        if (!source) {
            setHasUrlError(true)
            return false
        }
        setHasUrlError(false)

        const threadId = uuidv4()
        const chatPath = `/${locale}/chat?threadId=${threadId}`
        savePendingHandoff(text, { path: chatPath, scope: 'workspace', threadId })

        let user = currentUser
        if (isAccountPending) {
            const result = await refetchCurrentUser()
            user = result.data ?? null
        }

        const destination = user ? "chat" : "login"

        trackGrowthEvent("landing_agent_intent", {
            locale,
            destination,
            source: source.source,
        })

        if (user) {
            // Logged in -> Go to chat
            router.push(chatPath)
        } else {
            // Preserve the intended chat destination through every auth method.
            router.push(`/${locale}/login?next=${encodeURIComponent(chatPath)}`)
        }
    }

    return (
        <section id="hero" className="px-5 pt-8 sm:px-6 md:pt-14">
            <div className="mx-auto w-full max-w-[1184px]">
                <div className="text-center">
                    <h1 className="landing-title" lang={locale}>
                        <span>{t("landing.titlePrefix")}</span>{" "}
                        <span className="text-primary-strong">{t("landing.titleEmphasis")}</span>
                    </h1>
                    <p className="mx-auto mt-4 max-w-2xl text-balance text-base leading-6 text-foreground-soft md:text-lg md:leading-7">
                        {t("landing.value")}
                    </p>
                    <div className="mx-auto mt-6 w-full max-w-2xl text-left">
                        <ChatInput
                            variant="landing"
                            onSubmit={handleHeroSubmit}
                            onInputChange={() => setHasUrlError(false)}
                            error={hasUrlError ? t("taskForm.urlHelp.description") : undefined}
                            placeholder={t("taskForm.urlPlaceholder")}
                            inputLabel={t("taskForm.urlInputLabel")}
                            hideDisclaimer={true}
                        />
                    </div>
                </div>
                <div className="mt-8 md:mt-12">
                    <DigestPreview />
                </div>
            </div>
        </section>
    )
}
