/** Browsers allow only a few WebGL contexts, so at most one Chat figure holds one. */
export interface LiveFigure {
  /** Resolves once the figure has released its context. */
  readonly stop: () => Promise<void>
  done?: () => void
}

let current: LiveFigure | undefined

/** Stops the figure that is live, then grants the turn. False when yet another figure asked meanwhile. */
export async function claimLiveFigure(next: LiveFigure): Promise<boolean> {
  const previous = current
  current = next
  next.done = () => { if (current === next) current = undefined }
  if (previous !== undefined && previous !== next) await previous.stop()
  return current === next
}
