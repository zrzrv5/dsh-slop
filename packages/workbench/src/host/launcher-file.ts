import { join } from 'node:path'

/** DSH shows this file name as the shell's name. `packages/bundle/cordis.patch.yml` offers the same path to DSH. */
export function launcherPath(dataRoot: string, platform: NodeJS.Platform = process.platform): string {
  return join(dataRoot, 'workbench', platform === 'win32' ? 'Machine terminal.cmd' : 'Machine terminal')
}

const sh = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
/** `%` starts a variable even inside quotes. Windows paths cannot contain `"`. */
const cmd = (value: string): string => value.replaceAll('%', '%%')

export interface LauncherScript {
  readonly node: string
  readonly program: string
  readonly socket: string
  readonly token: string
}

/**
 * The program DSH starts as a shell. DSH runs a path without arguments of ours, so this file names Node and the relay.
 * `ELECTRON_RUN_AS_NODE` makes DSH Desktop's executable behave as Node.
 */
export function launcherScript({ node, program, socket, token }: LauncherScript, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return ['@echo off', 'chcp 65001 >nul', 'set "ELECTRON_RUN_AS_NODE=1"', `set "DSH_SLOP_TERMINAL_SOCKET=${cmd(socket)}"`, `set "DSH_SLOP_TERMINAL_TOKEN=${token}"`, `"${cmd(node)}" "${cmd(program)}"`, 'exit /b %errorlevel%', ''].join('\r\n')
  }
  return ['#!/bin/sh', `export ELECTRON_RUN_AS_NODE=1 DSH_SLOP_TERMINAL_SOCKET=${sh(socket)} DSH_SLOP_TERMINAL_TOKEN=${sh(token)}`, `exec ${sh(node)} ${sh(program)}`, ''].join('\n')
}
