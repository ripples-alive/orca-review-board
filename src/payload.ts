import { Buffer } from 'node:buffer'

export const VALUE_BUDGET = 200 * 1024

export function utf8Bytes(json: string): number {
  return Buffer.byteLength(json, 'utf8')
}

// A UTF-16 code unit costs at most six bytes after JSON string escaping (\uXXXX).
// Cutting inside a surrogate pair is safe because readers join the strings before parsing.
export function splitJson(json: string): string[] {
  const length = 32 * 1024
  const parts: string[] = []
  for (let start = 0; start < json.length; start += length) parts.push(json.slice(start, start + length))
  return parts
}
