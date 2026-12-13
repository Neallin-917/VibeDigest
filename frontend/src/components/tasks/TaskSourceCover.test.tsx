import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { TaskSourceCover } from './TaskSourceCover'

const title = 'A source episode'
const thumbnailUrl = 'https://images.example.com/episode.jpg'

describe('TaskSourceCover', () => {
  it('shows the source thumbnail', () => {
    render(<TaskSourceCover title={title} thumbnailUrl={thumbnailUrl} />)

    expect(screen.getByRole('img', { name: title })).toHaveAttribute('src', thumbnailUrl)
  })

  it('replaces failed images and accepts a new thumbnail URL', () => {
    const { rerender } = render(
      <TaskSourceCover title={title} thumbnailUrl={thumbnailUrl} />
    )

    fireEvent.error(screen.getByRole('img', { name: title }))
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    const replacementUrl = 'https://images.example.com/replacement.jpg'
    rerender(<TaskSourceCover title={title} thumbnailUrl={replacementUrl} />)
    expect(screen.getByRole('img', { name: title })).toHaveAttribute('src', replacementUrl)
  })

  it.each([undefined, null, ''])('renders nothing when the thumbnail is %s', (missingThumbnail) => {
    const { container } = render(
      <TaskSourceCover title={title} thumbnailUrl={missingThumbnail} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})
