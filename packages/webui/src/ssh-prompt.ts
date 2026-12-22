/** What the sign-in card needs to know about one OpenSSH terminal. */
export interface SshOutput {
  /** Readable terminal text: control sequences removed, line endings normalised. */
  readonly text: string
  /** The question the host is asking now, without OpenSSH's `(user@host)` prefix. The text keeps it. */
  readonly prompt?: string
  /** Lines the user should read: menus, banners, host key questions, errors. */
  readonly notable: number
  /** The host repeated a question that was already answered. */
  readonly repeated: boolean
}

// eslint-disable-next-line no-control-regex -- terminal output contains real control bytes
const CONTROL = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])|[\u0000-\u0008\u000B\u000C\u000E-\u001A\u001C-\u001F\u007F]/gu
const SIMPLE = /^(?:\([^()]*\) ?)?(?:\S+'s )?(?:password(?: for \S+)?|verification code|one[- ]time (?:code|password)|otp|enter passphrase for key '[^']*') ?: *$/iu
/** OpenSSH's own three-line note about its key exchange. It asks for nothing. */
const CLIENT_NOTE = new Set([
  '** WARNING: connection is not using a post-quantum key exchange algorithm.',
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
  '** The server may need to be upgraded. See https://openssh.com/pq.html',
])

function readable(raw: string): string {
  return raw.replace(CONTROL, '').replace(/\r+\n/gu, '\n').replace(/\r/gu, '\n').replace(/^\n+/u, '').replace(/\n{3,}/gu, '\n\n')
}

/**
 * Read one terminal. Anything that is not a plain password or code question
 * counts as notable, so an unknown message is shown and never hidden.
 * @param all - everything the terminal printed.
 * @param sinceAnswer - only what it printed after the last answer.
 */
export function readSshOutput(all: string, sinceAnswer: string): SshOutput {
  const text = readable(all)
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line !== '')
  const recent = readable(sinceAnswer)
  const last = recent.split('\n').map(line => line.trimEnd()).filter(line => line !== '' && !CLIENT_NOTE.has(line)).at(-1)
  // A question normally leaves the cursor on its own line. Accept one that ends its line too.
  const prompt = last !== undefined && (!recent.endsWith('\n') || /[:?]$/u.test(last)) ? last : undefined
  return {
    text,
    ...(prompt === undefined ? {} : { prompt: prompt.replace(/^\([^()\s]+@[^()\s]+\) (?=\S)/u, '') }),
    notable: lines.filter(line => !SIMPLE.test(line) && !CLIENT_NOTE.has(line)).length,
    repeated: prompt !== undefined && lines.filter(line => line === prompt).length > 1,
  }
}
