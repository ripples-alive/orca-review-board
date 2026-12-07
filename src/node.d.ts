// Minimal Node.js declarations so `tsc --noEmit` works cleanly without installing @types/node.
declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    timeout?: number
    maxBuffer?: number
    env?: Record<string, string | undefined>
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
}

declare module 'node:buffer' {
  export interface Buffer {
    toString(encoding: 'base64' | 'utf8'): string
  }
  export const Buffer: {
    byteLength(value: string, encoding: 'utf8'): number
    from(value: string, encoding: 'base64'): Buffer
  }
}

declare module 'node:zlib' {
  import type { Buffer } from 'node:buffer'
  export function gzipSync(value: string): Buffer
  export function gunzipSync(value: Buffer): Buffer
}

declare module 'node:crypto' {
  interface Hash {
    update(value: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  const path: {
    join(...paths: string[]): string
  }
  export default path
}

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  resourcesPath?: string
}
