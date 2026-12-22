'use client'

import { useId, useRef, useState } from 'react'
import { ArrowRight, ArrowUp, Link2, Square } from 'lucide-react'
import { cva } from 'class-variance-authority'
import { cn } from '@/lib/utils'
import { useI18n } from '@/components/i18n/I18nProvider'

export type ChatSubmitResult = void | boolean
export type ChatSubmitHandler = (
  text: string
) => ChatSubmitResult | Promise<ChatSubmitResult>

interface ChatInputProps {
  onSubmit: ChatSubmitHandler
  onStop?: () => void
  isLoading?: boolean
  error?: string
  onInputChange?: (text: string) => void
  disabled?: boolean
  /** Override guidance for contexts that only accept a URL. */
  placeholder?: string
  /** Override the accessible label when the input has a narrower purpose. */
  inputLabel?: string
  /** 
   * Layout variant:
   * - "floating": Bottom composer in the chat flex layout (default)
   * - "inline": Normal block element (for welcome screen)
   * - "landing": Labeled URL composer on the public homepage
   * - "embedded": Full reading-column width (for source follow-up)
   */
  variant?: "floating" | "inline" | "embedded" | "landing"
  /** Hide disclaimer text */
  hideDisclaimer?: boolean
}

const inputWidthVariants = cva("w-full", {
  variants: {
    variant: {
      floating: "max-w-3xl",
      inline: "max-w-2xl",
      embedded: "max-w-none",
      landing: "max-w-none",
    },
  },
})

export function ChatInput({ 
  onSubmit, 
  onStop,
  isLoading, 
  error,
  onInputChange,
  disabled, 
  placeholder,
  inputLabel,
  variant = "floating",
  hideDisclaimer = false
}: ChatInputProps) {
  const [input, setInput] = useState('')
  const [isFocused, setIsFocused] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const errorId = useId()
  const { t } = useI18n()

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!input.trim() || isLoading || isSubmitting || disabled) return

    const submittedInput = input
    setIsSubmitting(true)

    try {
      const accepted = await onSubmit(submittedInput)
      if (accepted !== false) {
        setInput(currentInput =>
          currentInput === submittedInput ? '' : currentInput
        )
      } else {
        inputRef.current?.focus()
      }
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const handleStop = (e: React.MouseEvent) => {
    e.preventDefault()
    onStop?.()
  }

  const isLanding = variant === "landing"
  const isFloating = variant === "floating"
  const isStopMode = isLoading && !!onStop
  const isBusy = isLoading || isSubmitting

  return (
    <div className={cn(
      "flex justify-center",
      isFloating 
        ? "relative px-3 pb-3 md:px-6 md:pb-6 z-20"
        : "w-full"
    )}>
      <div className={inputWidthVariants({ variant })}>
        <form
          onSubmit={handleSubmit}
          className={cn(
            "relative p-2 pl-6 flex items-center gap-3 ring-1 motion-safe:transition-all motion-safe:duration-300",
            isLanding ? "rounded-2xl gap-2 pl-4 sm:gap-4 sm:pl-6 shadow-[var(--shadow-soft)] focus-within:ring-2 focus-within:ring-primary" : variant === "embedded" ? "rounded-2xl" : "rounded-[2rem]",
            "bg-card/80 ring-border",
            !isLanding && "shadow-[var(--shadow-soft)]",
            
            // Focus State - Soft Glow
            isFocused && "ring-primary/35 shadow-[var(--shadow-focus)]"
          )}
        >
          {isLanding && <Link2 aria-hidden="true" className="hidden size-5 shrink-0 text-primary sm:block" />}
          <div className="flex-1 min-w-0">
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                onInputChange?.(e.target.value)
              }}
              onFocus={() => setIsFocused(true)}
              onBlur={() => setIsFocused(false)}
              aria-label={inputLabel ?? t('chat.inputLabel')}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              data-testid="chat-input"
              className={cn(
                "w-full border-none bg-transparent text-foreground focus:outline-none focus:ring-0",
                "py-3.5 text-base font-medium tracking-wide",
                "placeholder:text-foreground-subtle",
                isLanding && "h-12 py-0 text-base font-normal tracking-normal"
              )}
              placeholder={placeholder ?? t('chat.inputPlaceholder') ?? "Ask anything or paste a URL..."}
              disabled={disabled}
              inputMode={isLanding ? "url" : undefined}
              autoComplete={isLanding ? "url" : undefined}
            />
          </div>

          <button
            type={isStopMode ? "button" : "submit"}
            onClick={isStopMode ? handleStop : undefined}
            disabled={(!input.trim() && !isStopMode) || (isBusy && !isStopMode) || (disabled && !isStopMode)}
            className={cn(
              "mr-1 flex size-11 shrink-0 items-center justify-center rounded-[1.2rem] p-0 shadow-sm transition-colors duration-200 active:scale-95",
              isLanding && "mr-0 h-12 w-auto gap-2 rounded-xl px-4 text-sm font-semibold sm:px-6 max-[360px]:px-2 motion-reduce:transition-none motion-reduce:active:scale-100",
              isStopMode
                ? "bg-foreground text-primary-foreground hover:bg-foreground-soft"
                : (input.trim() && !isLoading && !disabled
                  ? "bg-primary-strong text-primary-foreground shadow-[var(--shadow-action)] hover:bg-primary"
                  : isLanding ? "cursor-not-allowed bg-primary-strong/90 text-primary-foreground shadow-none" : "cursor-not-allowed bg-muted/70 text-foreground-subtle shadow-none")
            )}
            aria-label={isStopMode ? t('chat.stopGeneration') : isLanding ? t('landing.createDigest') : t('chat.sendMessage')}
            aria-busy={isBusy || undefined}
          >
            {isLanding && !isStopMode && <span>{t('landing.createDigest')}</span>}
            <div aria-hidden="true">
              {isStopMode ? (
                <Square className="w-5 h-5 fill-current" />
              ) : isLanding ? (
                <ArrowRight className="size-4" />
              ) : (
                <ArrowUp className="w-5 h-5" strokeWidth={2.5} />
              )}
            </div>
          </button>
        </form>

        {error && (
          <p id={errorId} role="alert" className="mt-2 px-4 text-sm leading-5 text-destructive">
            {error}
          </p>
        )}

        {/* Disclaimer - hidden on mobile for more space */}
        {!hideDisclaimer && (
          <div className="hidden md:block text-center mt-3">
            <p className="text-[11px] font-medium tracking-wide text-foreground-subtle">
              {t('chat.disclaimer')}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
