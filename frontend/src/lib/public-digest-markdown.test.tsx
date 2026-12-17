import { describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import type { Plugin } from "unified"
import { publicDigestMarkdown } from "./public-digest-markdown"

describe("public digest Markdown", () => {
    const parsed = vi.fn()
    const countParses: Plugin = function () {
        const parse = this.parser!
        this.parser = (text, file) => {
            parsed()
            return parse(text, file)
        }
    }
    function render(text: string, id: string, locale: "en" | "zh" = "en") {
        return renderToStaticMarkup(
            <ReactMarkdown remarkPlugins={[remarkGfm, countParses, publicDigestMarkdown(id, locale)]}>
                {text}
            </ReactMarkdown>
        )
    }

    it("reuses unchanged content only for the same task and locale, preserving GFM and safe links", () => {
        parsed.mockClear()
        const text = "### Test\n\n- ~~old~~ [link](javascript:alert)\n- **你好**"
        const baseline = renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>)
        expect(render(text, "task")).toBe(baseline)
        expect(render(text, "task")).toBe(baseline)
        expect(parsed).toHaveBeenCalledTimes(1)
        render(text, "task", "zh")
        render(text, "different")
        expect(parsed).toHaveBeenCalledTimes(3)
        expect(render("## Revised", "task")).toBe("<h2>Revised</h2>")
        expect(parsed).toHaveBeenCalledTimes(4)
    })

    it("bounds per-instance retention and bypasses large documents", () => {
        const large = "x".repeat(20_000)
        render(large, "large")
        for (let i = 0; i < 35; i++) render("text", String(i))
        parsed.mockClear()
        render("text", "0")
        render(large, "large")
        render(large, "large")
        expect(parsed).toHaveBeenCalledTimes(3)
    })
})
