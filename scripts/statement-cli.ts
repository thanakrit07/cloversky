// Shared local CLI helpers for `scripts/extract-safe.ts` and `scripts/import-local.ts`.
// Pure Node stdlib only — zero Supabase imports so `extract-safe.ts` stays 100% offline.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { Layout } from '../src/lib/statements/types.ts'

export const RAW_DIR = 'statements/raw'
export const RAW_PDF_DIR = join(RAW_DIR, 'statements')
export const STAGING_DIR = 'statements/staging'
export const ALIASES_CSV = join(RAW_DIR, 'people_aliases.csv')
export const FILE_INSTRUMENTS_JSON = join(RAW_DIR, 'file_instruments.json')
export const INSTRUMENT_MAP_JSON = join(RAW_DIR, 'instrument_map.json')
export const OWNER_NAME_TXT = join(RAW_DIR, 'owner_name.txt')
export const MASK_TERMS_TXT = join(RAW_DIR, 'mask_terms.txt')
export const SAFE_SUMMARY_JSON = join(STAGING_DIR, 'safe_summary.json')
export const SAFE_PREVIEW_TXT = join(STAGING_DIR, 'safe_preview.txt')
export const MERCHANT_CATEGORIES_JSON = join(STAGING_DIR, 'merchant_categories.json')

// Generic bank/card defaults only — personal aliases are stored locally in
// `statements/raw/instrument_map.json` (gitignored), never hardcoded in source.
export const LAYOUT_DEFAULTS: Record<Layout, { kind: 'account' | 'card'; suggestions: string[] }> = {
  cardx: { kind: 'card', suggestions: ['CardX', 'SpeedyCash'] },
  ktc: { kind: 'card', suggestions: ['KTC'] },
  uob: { kind: 'card', suggestions: ['UOB Premier', 'UOB Cash Plus'] },
  kbank: { kind: 'account', suggestions: ['KBank'] },
  kept: { kind: 'account', suggestions: ['Kept'] },
}

export function todayBangkok(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' })
}

export function dmy(iso: string): string {
  return iso.split('-').reverse().join('/')
}

export function monthsBetween(first: string, last: string): string[] {
  const out: string[] = []
  let [y, m] = first.split('-').map(Number)
  const [ly, lm] = last.split('-').map(Number)
  while (y < ly || (y === ly && m <= lm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`)
    if (++m > 12) {
      m = 1
      y++
    }
  }
  return out
}

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

export function readLines(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
}

/** Reads `.git/sensitive-terms` (shared with `scripts/hooks/sensitive.py`) if present. */
export function readGitSensitiveTerms(): string[] {
  let gitDir = '.git'
  try {
    gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || '.git'
  } catch {
    // fall back to .git
  }
  return readLines(join(gitDir, 'sensitive-terms')).filter((t) => t.length >= 3)
}

/** Reads a password without echoing on TTY; restores raw mode on Ctrl+C and resolves on EOF. */
export function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write(prompt)
    let value = ''
    const stdin = process.stdin
    const isTty = Boolean(stdin.isTTY && typeof stdin.setRawMode === 'function')
    if (isTty) stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')

    const finish = (out: string) => {
      if (isTty) stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('close', onEnd)
      process.stderr.write('\n')
      resolve(out)
    }

    const onEnd = () => finish(value)
    const onData = (chunk: string) => {
      // Strip bracketed-paste markers (\x1b[200~ / \x1b[201~) and ANSI escape sequences (e.g. arrow keys).
      const cleaned = chunk.replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '')
      for (const c of cleaned) {
        if (c === '\r' || c === '\n') return finish(value)
        if (c === '\u0003') {
          if (isTty) stdin.setRawMode(false)
          process.stderr.write('\n')
          process.exit(130)
        }
        if (c === '\u0004') return finish(value)
        if (c === '\u007f' || c === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1)
            if (isTty) process.stderr.write('\b \b')
          }
        } else if (c >= ' ') {
          value += c
          if (isTty) process.stderr.write('*')
        }
      }
    }

    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('close', onEnd)
  })
}

export async function askLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return (await rl.question(prompt)).trim()
  } finally {
    rl.close()
  }
}

export async function askYesNo(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const ans = (await askLine(`${prompt} (y/N): `)).toLowerCase()
  return ans === 'y' || ans === 'yes'
}

/**
 * Prompts the user to choose a real account/card alias (showing their saved aliases first)
 * or enter a new custom alias matching the name they configured in Cloversky.
 */
export async function askInstrumentAlias(prompt: string, options: string[]): Promise<string> {
  const unique = [...new Set(options.filter(Boolean))]
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    console.error(`\n${prompt}`)
    unique.forEach((opt, i) => console.error(`  ${i + 1}) ${opt}`))
    console.error(`  ${unique.length + 1}) + พิมพ์ชื่อบัญชี/บัตรอื่น (ตามชื่อที่ตั้งในแอป)`)
    while (true) {
      const ans = (await rl.question(`เลือกหมายเลข (1-${unique.length + 1}): `)).trim()
      const idx = Number(ans) - 1
      if (Number.isInteger(idx) && idx >= 0 && idx < unique.length) return unique[idx]
      if (idx === unique.length) {
        const custom = (await rl.question('พิมพ์ชื่อบัญชี/บัตรจริง (ตามชื่อใน Cloversky): ')).trim()
        if (custom) return custom
        console.error('ชื่อต้องไม่ว่าง')
        continue
      }
      console.error('กรุณาใส่หมายเลขที่ถูกต้อง')
    }
  } finally {
    rl.close()
  }
}
