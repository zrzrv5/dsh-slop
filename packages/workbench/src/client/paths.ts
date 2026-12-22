/** Remote paths always use `/` and start with it. Undecodable bytes are the lone surrogates U+DC80–U+DCFF. */
export function joinPath(directory: string, name: string): string {
  return directory === '/' ? `/${name}` : `${directory}/${name}`
}

export function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || '/'
}

/** One line of text for a name. An undecodable byte shows as `\xNN` and a control character as `\u{…}`. */
export function displayName(name: string): string {
  // With the `u` flag a surrogate matches only when it stands alone.
  return name.replaceAll(/[\udc80-\udcff]|[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, character => {
    const code = character.codePointAt(0)!
    return code >= 0xdc80 && code <= 0xdcff ? `\\x${(code - 0xdc00).toString(16)}` : `\\u{${code.toString(16)}}`
  })
}

/** A path as typed: relative to `base`, with `.`, `..` and repeated slashes resolved. */
export function resolvePath(base: string, typed: string): string {
  const parts: string[] = []
  for (const part of (typed.startsWith('/') ? typed : `${base}/${typed}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

export interface Crumb { readonly path: string; readonly name: string }

export function crumbs(path: string): readonly Crumb[] {
  const result: Crumb[] = [{ path: '/', name: '/' }]
  for (const part of path.split('/').filter(part => part !== '')) result.push({ path: joinPath(result.at(-1)!.path, part), name: displayName(part) })
  return result
}

/** Why a new name cannot be used, before the Machine is asked. */
export function nameProblem(name: string): 'empty' | 'slash' | 'reserved' | undefined {
  if (name.trim() === '') return 'empty'
  if (name.includes('/') || name.includes('\0')) return 'slash'
  return name === '.' || name === '..' ? 'reserved' : undefined
}

/** False when a name holds bytes that are not text, which the clipboard and text fields would change. */
export function isText(path: string): boolean {
  return !/\p{Cs}/u.test(path)
}
