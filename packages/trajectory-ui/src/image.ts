import type { AtomView } from '@dsh-slop/workbench-contract'

/** Copies the view as PNG. Saves a file instead where the browser offers no image clipboard, such as plain HTTP. */
export async function copyImage(view: AtomView, name: string): Promise<'copied' | 'saved'> {
  view.setStyle({ showAxes: true })
  const png = view.capture({ scale: 2 }).finally(() => { view.setStyle({ showAxes: false }) })
  if (typeof ClipboardItem === 'function' && navigator.clipboard?.write !== undefined) {
    try {
      // Safari only accepts the write while the click is being handled, so it gets the promise, not the result.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      return 'copied'
    } catch { /* Not allowed here: save it. */ }
  }
  const url = URL.createObjectURL(await png), link = document.createElement('a')
  link.href = url
  link.download = `${name.replace(/[^\p{L}\p{N}._-]+/gu, '_')}.png`
  link.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 10_000)
  return 'saved'
}
