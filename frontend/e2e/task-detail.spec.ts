import { expect, test } from "@playwright/test"

import caseySnapshot from "../src/lib/fixtures/task-detail-casey.json"
import { buildTaskSlug } from "../src/lib/task-path"

import { setupApiMocks } from "./fixtures/mock-api"

const TASK_ID = "local-demo-latent-space"
const TASK_PATH = "/zh/tasks/local-demo-latent-space/From-Prediction-to-Simulation%3A-Teaching-AI-to-Shape-the-Future"
const LANGUAGE_MISMATCH_TASK_ID = "local-demo-zh-only"
const EN_TASK_PATH = "/en/tasks/local-demo-zh-only/From-Prediction-to-Simulation%3A-Teaching-AI-to-Shape-the-Future"

test.describe("Public task detail", () => {
    test.beforeEach(async ({ page }) => {
        await setupApiMocks(page, { isAuthenticated: false })
        await page.setViewportSize({ width: 390, height: 844 })
    })

    test("confines automatic text direction to the evidence passage", async ({ page }) => {
        await page.goto(TASK_PATH)
        const card = page.locator('[data-slot="task-keypoint"]').first()
        const disclosure = card.locator("details")
        const evidence = disclosure.getByText("本地演示数据", { exact: true })
        await expect(evidence).toBeVisible()
        await expect(evidence).toHaveAttribute("lang", "zh")
        await expect(evidence).toHaveAttribute("dir", "auto")
        await expect(evidence).toHaveCSS("direction", "ltr")

        // Probe the browser's auto fallback on the real evidence element.
        // The demo fixture itself contains Chinese evidence.
        await evidence.evaluate(element => { element.textContent = "(2026) العربية OpenAI" })
        const mixedEvidence = disclosure.getByText("(2026) العربية OpenAI", { exact: true })
        await expect(mixedEvidence).toHaveCSS("direction", "rtl")
        await expect(mixedEvidence).toHaveAttribute("lang", "zh")
        await expect(card.getByRole("heading", { level: 3 })).toHaveCSS("direction", "ltr")
        await expect(disclosure.getByText("支撑证据", { exact: true })).toHaveCSS("direction", "ltr")
    })

    test("keeps the reading flow concise and does not expose a transcript", async ({ page }) => {
        const pageErrors: string[] = []
        page.on("pageerror", (error) => pageErrors.push(error.message))

        await page.goto(TASK_PATH)

        await expect(page.getByRole("heading", { name: "内容摘要" })).toBeVisible()
        await expect(page.getByRole("heading", { name: "关键观点" })).toBeVisible()
        await expect(page.getByRole("heading", { name: "来源" })).toBeVisible()
        await expect(page.getByRole("heading", { name: "完整整理", exact: true })).toBeVisible()
        await expect(page.getByRole("heading", { name: "基于本期内容继续追问" })).toBeVisible()
        await expect(page.locator('[data-slot="task-source-media"] img')).toBeVisible()
        const sourceLink = page.locator('[data-slot="task-source-media"]').getByRole("link")
        await expect(sourceLink).toHaveCount(1)
        await expect(sourceLink).toHaveAccessibleName("打开原视频")
        await expect(sourceLink.locator("img")).toBeVisible()
        await expect(sourceLink).toHaveAttribute("target", "_blank")
        await expect(sourceLink).toHaveAttribute("rel", "noopener noreferrer")
        await expect(page.getByRole("button", { name: "复制分享链接" })).toBeVisible()
        await expect(page.locator("article")).not.toHaveAttribute("lang", /.+/)
        await expect(page.locator('[aria-labelledby="task-summary-title"] details [lang="zh"]').first()).toBeVisible()
        const firstKeypoint = page.locator('[data-slot="task-keypoint"]').first().locator("details")
        await expect(page.getByRole("heading", { name: "先读结论，再决定是否深入" })).toBeVisible()
        await expect(firstKeypoint.getByRole("button")).toHaveCount(0)
        await expect(firstKeypoint.getByText("本地演示数据", { exact: true })).toBeVisible()
        await expect(firstKeypoint.getByText("本地演示数据", { exact: true })).toHaveAttribute("lang", "zh")
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /index, follow/)
        const jsonLdPayloads = await page.locator('script[type="application/ld+json"]').allTextContents()
        const articleJsonLd = jsonLdPayloads
            .map((payload) => JSON.parse(payload) as { "@type"?: string; inLanguage?: string })
            .find((payload) => payload["@type"] === "Article")
        expect(articleJsonLd).toMatchObject({ "@type": "Article", inLanguage: "zh" })
        await expect(page.getByText("逐字稿", { exact: true })).toHaveCount(0)
        await expect(page.getByRole("link", { name: /打开原视频/ })).toHaveCount(1)

        const readingOrder = await page.evaluate(() => {
            const top = (selector: string) => {
                const element = document.querySelector(selector)
                return element ? element.getBoundingClientRect().top + window.scrollY : null
            }

            return {
                summary: top("#task-summary-title"),
                keyIdeas: top("#task-key-ideas-title"),
                source: top('[data-slot="task-source-media"]'),
                fullDigest: top("#task-full-summary-title"),
                followUp: top('[aria-labelledby="task-follow-up-title"]'),
            }
        })

        expect(readingOrder.summary!).toBeLessThan(readingOrder.keyIdeas!)
        expect(readingOrder.source!).toBeLessThan(readingOrder.keyIdeas!)
        expect(readingOrder.keyIdeas!).toBeLessThan(readingOrder.followUp!)
        expect(readingOrder.followUp!).toBeLessThan(readingOrder.fullDigest!)

        await page.evaluate(() => window.scrollTo(0, 0))
        const mobileHero = await page.evaluate(() => {
            const title = document.querySelector("h1")?.getBoundingClientRect()
            const source = document.querySelector('[data-slot="task-source-media"]')?.getBoundingClientRect()
            const summary = document.querySelector('[aria-labelledby="task-summary-title"]')?.getBoundingClientRect()
            return {
                titleIsAboveMedia: Boolean(title && source && title.bottom <= source.top),
                sourceIsAboveSummary: Boolean(source && summary && source.bottom <= summary.top),
                mediaIsInFirstViewport: Boolean(source && source.top >= 0 && source.bottom <= window.innerHeight),
            }
        })
        expect(mobileHero.titleIsAboveMedia).toBe(true)
        expect(mobileHero.sourceIsAboveSummary).toBe(true)
        expect(mobileHero.mediaIsInFirstViewport).toBe(true)

        await expect(page.getByRole("heading", { name: "内容概览" })).toBeVisible()
        await expect(page.getByRole("heading", { name: "内容概览" })).not.toHaveAttribute("lang", /.+/)
        await expect(page.locator('[aria-labelledby="task-full-summary-title"] details').locator('p[lang="zh"]').first()).toBeVisible()
        await expect(page.getByRole("heading", { name: "内容摘要" })).toHaveCount(1)
        await expect(page.getByRole("heading", { name: "关键观点" })).toHaveCount(1)

        const widthAudit = await page.evaluate(() => ({
            viewport: window.innerWidth,
            document: document.documentElement.scrollWidth,
        }))
        expect(widthAudit.document).toBe(widthAudit.viewport)

        const transcriptResponse = await page.request.get(`/api/tasks/${TASK_ID}/transcript`)
        expect(transcriptResponse.status()).toBe(404)
        await expect(transcriptResponse.json()).resolves.toEqual({ error: "Not found" })
        expect(pageErrors.filter((message) => message.includes("Hydration failed"))).toEqual([])
    })

    test("shows short key ideas while adapting the summary disclosure to available width", async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 844 })
        await page.goto(TASK_PATH)
        const keypoint = page.locator('[data-slot="task-keypoint"]').first().locator("details")
        const summary = page.locator('[aria-labelledby="task-summary-title"]')
        for (const width of [390, 1280]) {
            await page.setViewportSize({ width, height: 844 })
            await expect(keypoint.getByRole("button")).toHaveCount(0)
            await expect(keypoint.getByText("本地演示数据", { exact: true })).toBeVisible()
            await expect(keypoint.getByText("降低进入长内容后的判断成本。", { exact: true })).toBeVisible()
        }
        await expect(summary.getByRole("button")).toHaveCount(0)
    })

    test("does not fold the 98-character Chinese regression when its preview costs more space", async ({ page }) => {
        await page.goto(TASK_PATH.replace(TASK_ID, "local-demo-disclosure-short"))
        const section = page.locator('[aria-labelledby="task-summary-title"]')
        const details = section.locator("details")
        for (const width of [390, 320, 1280]) {
            await page.setViewportSize({ width, height: 844 })
            await expect(section.getByRole("button")).toHaveCount(0)
            await expect(details).toHaveAttribute("open")
            await expect(details.locator(":scope > div")).toContainText("只让大模型参与非关键的降噪判断。")
        }
    })

    test("folds long content only when the preview and control save at least two lines", async ({ page }) => {
        await page.goto(`/en/tasks/local-demo-casey/${buildTaskSlug(caseySnapshot.title)}`)
        const section = page.locator('[aria-labelledby="task-summary-title"]')
        const toggle = section.getByRole("button", { name: "Read more", exact: true })
        await expect(toggle).toHaveAttribute("aria-expanded", "false")
        const geometry = await section.evaluate((element) => {
            const mirror = element.querySelector('[inert] > div')!
            const paragraph = mirror.querySelector("p")!
            return {
                full: mirror.getBoundingClientRect().height,
                collapsed: element.querySelector("details")!.getBoundingClientRect().height,
                line: Number.parseFloat(getComputedStyle(paragraph).lineHeight),
            }
        })
        expect(geometry.full - geometry.collapsed).toBeGreaterThanOrEqual(geometry.line * 2)
        await toggle.focus()
        await page.keyboard.press("Enter")
        await expect(section.getByRole("button", { name: "Show less", exact: true })).toHaveAttribute("aria-expanded", "true")
        await page.keyboard.press("Space")
        await expect(toggle).toHaveAttribute("aria-expanded", "false")
    })

    test("keeps disclosure server HTML closed and usable without JavaScript", async ({ browser, baseURL }) => {
        const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 320, height: 844 } })
        try {
            const page = await context.newPage()
            // Isolate the real SSR disclosure from Next's streaming shell, which needs
            // its own scripts to reveal suspended route content.
            const response = await page.request.get(`${baseURL}${TASK_PATH}`)
            expect(response.ok()).toBe(true)
            const markup = (await response.text()).match(/<details class="group\/disclosure"[\s\S]*?<\/details>/)?.[0]
            expect(markup).toBeTruthy()
            await page.setContent(markup!)
            const details = page.locator("details")
            const body = details.locator(":scope > div")
            await expect(details).not.toHaveAttribute("open")
            await expect(body).not.toBeVisible()
            await details.locator("summary").click()
            await expect(details).toHaveAttribute("open")
            await expect(body).toBeVisible()
            await details.locator("summary").click()
            await expect(body).not.toBeVisible()
        } finally {
            await context.close()
        }
    })

    test("hides mismatched public digest sections on the english route and links to the supported locale", async ({ page }) => {
        await page.goto(EN_TASK_PATH)

        await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible()
        await expect(page.getByText("This digest is currently available in Chinese.")).toBeVisible()
        const languageSwitch = page.getByRole("link", { name: "Open the Chinese version" })
        await expect(languageSwitch).toHaveAttribute(
            "href",
            `/zh/tasks/${LANGUAGE_MISMATCH_TASK_ID}/From-Prediction-to-Simulation%3A-Teaching-AI-to-Shape-the-Future`
        )
        await expect(page.getByRole("heading", { name: "Key ideas" })).toHaveCount(0)
        await expect(page.getByText("Read the full digest", { exact: true })).toHaveCount(0)
        await expect(page.getByText("本地演示数据")).toHaveCount(0)
        await expect(page.locator('[data-slot="task-keypoint"]')).toHaveCount(0)
        await expect(page.locator('article [lang="zh"]')).toHaveCount(0)
        await expect(page.getByRole("heading", { name: "Source", exact: true })).toBeVisible()
        await expect(page.getByRole("heading", { name: "Ask about this source" })).toBeVisible()
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/)
        const jsonLdPayloads = await page.locator('script[type="application/ld+json"]').allTextContents()
        const articleJsonLd = jsonLdPayloads
            .map((payload) => JSON.parse(payload) as { "@type"?: string })
            .find((payload) => payload["@type"] === "Article")
        expect(articleJsonLd).toBeUndefined()
        await expect(page.getByText("Transcript", { exact: true })).toHaveCount(0)

        const widthAudit = await page.evaluate(() => ({
            viewport: window.innerWidth,
            document: document.documentElement.scrollWidth,
        }))
        expect(widthAudit.document).toBe(widthAudit.viewport)

        await languageSwitch.click()
        await expect(page).toHaveURL(new RegExp(`/zh/tasks/${LANGUAGE_MISMATCH_TASK_ID}/`))
        await expect(page.getByRole("heading", { name: "关键观点" })).toBeVisible()
    })

    test("keeps a reading rail beside the complete desktop digest", async ({ page }) => {
        const pageErrors: string[] = []
        page.on("pageerror", (error) => pageErrors.push(error.message))
        await page.setViewportSize({ width: 1280, height: 800 })

        await page.goto(TASK_PATH)
        await expect(page.getByRole("region", { name: "基于本期内容继续追问" })).toBeVisible()
        const rail = page.locator('[data-slot="rail-toc"]')
        await expect(rail).toBeVisible()

        const layoutAudit = await page.evaluate(() => {
            const title = document.querySelector("h1")
            const summary = document.querySelector("#task-summary-title")
            const keyIdeas = document.querySelector("#task-key-ideas-title")
            const source = document.querySelector('[data-slot="task-source-media"]')
            const followUpRegion = document.querySelector('[aria-labelledby="task-follow-up-title"]')
            const railRect = document.querySelector('[data-slot="rail-toc"]')?.getBoundingClientRect()
            const titleRect = title?.getBoundingClientRect()
            const summaryRect = summary?.getBoundingClientRect()
            const keyIdeasRect = keyIdeas?.getBoundingClientRect()
            const sourceRect = source?.getBoundingClientRect()
            const followUpRect = followUpRegion?.getBoundingClientRect()
            const fullDigestRect = document.querySelector('[aria-labelledby="task-full-summary-title"]')?.getBoundingClientRect()

            return {
                railIsLeftOfContent: Boolean(railRect && titleRect && sourceRect && summaryRect && (
                    railRect.right < Math.min(titleRect.left, sourceRect.left, summaryRect.left)
                )),
                sourceIsBelowTitle: Boolean(sourceRect && titleRect && sourceRect.top >= titleRect.bottom),
                summaryIsBelowTitle: Boolean(summaryRect && titleRect && summaryRect.top >= titleRect.bottom),
                sourceIsInFirstViewport: Boolean(sourceRect && sourceRect.top >= 0 && sourceRect.bottom <= window.innerHeight),
                sourceIsAboveSummary: Boolean(sourceRect && summaryRect && sourceRect.bottom <= summaryRect.top),
                followUpIsBeforeFullDigest: Boolean(followUpRect && fullDigestRect && followUpRect.bottom <= fullDigestRect.top),
                followUpIsAfterKeyIdeas: Boolean(followUpRect && keyIdeasRect && followUpRect.top > keyIdeasRect.bottom),
                mainLandmarks: document.querySelectorAll("main").length,
                viewportWidth: window.innerWidth,
                documentWidth: document.documentElement.scrollWidth,
            }
        })

        expect(layoutAudit.railIsLeftOfContent).toBe(true)
        expect(layoutAudit.sourceIsBelowTitle).toBe(true)
        expect(layoutAudit.summaryIsBelowTitle).toBe(true)
        expect(layoutAudit.sourceIsInFirstViewport).toBe(true)
        expect(layoutAudit.followUpIsBeforeFullDigest).toBe(true)
        expect(layoutAudit.sourceIsAboveSummary).toBe(true)
        expect(layoutAudit.followUpIsAfterKeyIdeas).toBe(true)
        expect(layoutAudit.mainLandmarks).toBe(1)
        expect(layoutAudit.documentWidth).toBe(layoutAudit.viewportWidth)

        const firstIdea = page.locator("#task-idea-0")
        const ideaLabel = await firstIdea.innerText()
        const ideaLink = rail.getByRole("button", { name: ideaLabel, exact: true })
        await ideaLink.click()
        await expect(ideaLink).toHaveAttribute("aria-current", "location")
        await expect(firstIdea).toBeInViewport()
        // The 128 px reading offset keeps the heading clear of the fixed top navigation.
        await expect.poll(async () => {
            const box = await firstIdea.boundingBox()
            return box ? Math.abs(box.y - 128) : Number.POSITIVE_INFINITY
        }).toBeLessThanOrEqual(3)
        await expect(rail.locator('button[aria-current="location"]')).toHaveCount(1)
        expect(pageErrors.filter((message) => message.includes("Hydration failed"))).toEqual([])
    })
})
