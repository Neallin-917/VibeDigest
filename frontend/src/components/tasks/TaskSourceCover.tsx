'use client'

import { useState } from 'react'
import { Video } from 'lucide-react'

/** Keep the real source image in the first screen without a broken-image fallback. */
export function TaskSourceCover({
  thumbnailUrl,
  title,
}: {
  thumbnailUrl?: string | null
  title: string
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  if (!thumbnailUrl) return null

  return failedUrl === thumbnailUrl ? (
    <span className="flex aspect-video items-center justify-center rounded-xl border border-border/70 bg-surface-raised">
      <Video className="size-8 text-muted-foreground sm:size-12" aria-hidden="true" />
      <span className="sr-only">{title}</span>
    </span>
  ) : (
    // eslint-disable-next-line @next/next/no-img-element -- task thumbnails may be hosted on arbitrary source domains.
    <img
      src={thumbnailUrl}
      alt={title}
      width={640}
      height={360}
      fetchPriority="high"
      decoding="async"
      onError={() => setFailedUrl(thumbnailUrl)}
      className="aspect-video w-full rounded-xl border border-border/70 bg-surface-raised object-cover"
    />
  )
}
