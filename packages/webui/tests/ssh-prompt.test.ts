import { describe, expect, it } from 'vitest'
import { readSshOutput } from '../src/ssh-prompt.ts'

const NOTE = '** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n** This session may be vulnerable to "store now, decrypt later" attacks.\r\n** The server may need to be upgraded. See https://openssh.com/pq.html\r\n'
const read = (text: string) => readSshOutput(text, text)

describe('reading the SSH terminal', () => {
  it.each([
    ['(alice@login.example.edu) Password: ', 'Password:'],
    ["alice@login.example.edu's password: ", "alice@login.example.edu's password:"],
    ['(alice@login.example.edu) Verification code: ', 'Verification code:'],
    ["Enter passphrase for key '/Users/alice/.ssh/id_ed25519': ", "Enter passphrase for key '/Users/alice/.ssh/id_ed25519':"],
    [`${NOTE}(alice@login.example.edu) Password: `, 'Password:'],
    ['\u001B[1m\r\nPassword: \u001B[0m', 'Password:'],
  ])('finds nothing else to read in %j', (text, prompt) => {
    expect(read(text)).toMatchObject({ prompt, notable: 0, repeated: false })
  })

  it.each([
    ['a Duo menu', '(alice@login) Duo two-factor login for alice\r\n\r\n 1. Duo Push to XXX-XXX-0100\r\n\r\nPasscode or option (1-1): ', 'Passcode or option (1-1):'],
    ['a host key question', "The authenticity of host 'atlas (192.0.2.1)' can't be established.\r\nED25519 key fingerprint is SHA256:abc.\r\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ", 'Are you sure you want to continue connecting (yes/no/[fingerprint])?'],
    ['a changed host key', '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\r\nPassword: ', 'Password:'],
    ['a banner', 'Maintenance on Friday.\r\nPassword: ', 'Password:'],
    ['an unknown question', 'Choose a realm: ', 'Choose a realm:'],
    ['an expired password', 'Password expired. Change your password now.\r\nCurrent password: ', 'Current password:'],
  ])('marks %s as something to read', (_name, text, prompt) => {
    const output = read(text)
    expect(output.prompt).toBe(prompt)
    expect(output.notable).toBeGreaterThan(0)
  })

  it('marks an error as something to read when no question follows', () => {
    expect(read('Password: \r\nalice@login: Permission denied (keyboard-interactive).\r\n')).toMatchObject({ notable: 1 })
    expect(read('Connection closed by 192.0.2.1 port 22\r\n').prompt).toBeUndefined()
  })

  it('asks nothing after an answer until the host prints again, then says when the question is the same', () => {
    expect(readSshOutput('Password: ', '').prompt).toBeUndefined()
    expect(readSshOutput('Password: \r\nPassword: ', '\r\nPassword: ')).toMatchObject({ prompt: 'Password:', repeated: true })
    expect(readSshOutput('Password: \r\nVerification code: ', '\r\nVerification code: ')).toMatchObject({ prompt: 'Verification code:', repeated: false })
  })
})
