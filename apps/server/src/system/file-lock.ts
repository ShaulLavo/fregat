import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, ftruncateSync, mkdirSync, openSync, writeSync } from 'node:fs'
import path from 'node:path'

const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8

let libc: { flock: (fd: number, operation: number) => number } | undefined

function flock(fd: number, operation: number) {
  libc ??= dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols
  return libc.flock(fd, operation)
}

export type FileLock = { readonly fd: number; unlock: () => boolean; release: () => void }

/**
 * An exclusive flock, or null while another holder has it. Release closes this descriptor.
 * An inherited descriptor keeps the lock alive until its last holder closes or explicitly unlocks.
 */
export function tryFileLock(file: string): FileLock | null {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(file, 'a+', 0o600)
  let retained = false
  try {
    if (flock(fd, LOCK_EX | LOCK_NB) !== 0) return null
    // Diagnostics only: the lock, not this number, decides ownership.
    ftruncateSync(fd)
    writeSync(fd, `${process.pid}\n`, 0)
    retained = true
    return { fd, unlock: () => flock(fd, LOCK_UN) === 0, release: () => closeSync(fd) }
  } finally {
    if (!retained) closeSync(fd)
  }
}
