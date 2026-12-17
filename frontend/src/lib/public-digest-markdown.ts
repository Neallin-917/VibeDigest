import type { Parser, Plugin } from "unified"
import type { Locale } from "./i18n"

// Per server instance. Only cache the expensive Markdown parse, never React
// elements (which can retain request state), authorization or rendered pages.
const trees = new Map<string, { source: string; tree: ReturnType<Parser> }>()
const MAX_ENTRIES = 32
const MAX_CHARS = 16_384

export function publicDigestMarkdown(id: string, locale: Locale): Plugin {
    const key = locale + ":" + id
    return function () {
        const parse = this.parser
        if (!parse) return

        this.parser = (source, file) => {
            if (source.length > MAX_CHARS) return parse(source, file)
            const cached = trees.get(key)
            // Compare the live, RLS-authorized content even when timestamps
            // have not changed. Downstream plugins may mutate their input.
            const tree = cached?.source === source ? cached.tree : parse(source, file)
            trees.delete(key)
            trees.set(key, { source, tree })
            if (trees.size > MAX_ENTRIES) trees.delete(trees.keys().next().value!)
            return structuredClone(tree)
        }
    }
}
