import { useSyncExternalStore } from 'react'
import { pb } from './pb'
import type { Take } from './types'

// Audio is a protected PocketBase file: its URL needs a short-lived file token,
// so it can't be cached by URL. Downloads are kept in Cache Storage under a
// stable key per take instead, which also makes them playable offline.
// v1 could hold the app's own HTML under a take's key (see remoteUrl), so it's dropped.
const CACHE = 'takes-audio-v2'
if (typeof caches !== 'undefined') void caches.delete('takes-audio-v1').catch(() => {})

const hasCaches = typeof caches !== 'undefined'

function key(t: Take): string {
  return new URL(`${import.meta.env.BASE_URL}__audio/${t.id}/${t.audio}`, location.origin).href
}

// ---- which takes are on this phone, for the downloaded marks -----------------

let cachedIds: ReadonlySet<string> = new Set()
const cacheListeners = new Set<() => void>()

function setCachedIds(next: ReadonlySet<string>) {
  cachedIds = next
  cacheListeners.forEach((l) => l())
}

function idFromKey(url: string): string {
  const m = /__audio\/([^/]+)\//.exec(url)
  return m ? m[1] : ''
}

/** Reads the cache's keys once, so rows can show what's downloaded. */
export async function loadCachedIds(): Promise<void> {
  if (!hasCaches) return
  try {
    const keys = await (await caches.open(CACHE)).keys()
    setCachedIds(new Set(keys.map((r) => idFromKey(r.url)).filter(Boolean)))
  } catch {
    // leave as is
  }
}
void loadCachedIds()

/** The ids of takes whose audio is on this phone. Same object until something changes. */
export function useCachedIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    (l) => {
      cacheListeners.add(l)
      return () => cacheListeners.delete(l)
    },
    () => cachedIds,
  )
}

let token: { value: string; at: number } | null = null

async function fileToken(): Promise<string> {
  // Tokens last a few minutes; refresh well before that.
  if (token && Date.now() - token.at < 60_000) return token.value
  token = { value: await pb.files.getToken(), at: Date.now() }
  return token.value
}

/** Makes the next URL use a fresh token, after one was refused. */
export function forgetToken() {
  token = null
}

export async function remoteUrl(t: Take): Promise<string> {
  // Takes are stored slimmed, without collectionName, and getUrl returns '' without it.
  return pb.files.getUrl({ id: t.id, collectionName: 'demo_takes' }, t.audio, { token: await fileToken() })
}

export async function cachedBlob(t: Take): Promise<Blob | null> {
  if (!hasCaches) return null
  try {
    const hit = await (await caches.open(CACHE)).match(key(t))
    return hit ? await hit.blob() : null
  } catch {
    return null
  }
}

export async function isCached(t: Take): Promise<boolean> {
  if (!hasCaches) return false
  try {
    return !!(await (await caches.open(CACHE)).match(key(t)))
  } catch {
    return false
  }
}

const inFlight = new Map<string, Promise<boolean>>()

/** Downloads a take's audio into the cache. Resolves false if it couldn't. */
export function download(t: Take): Promise<boolean> {
  if (!hasCaches) return Promise.resolve(false)
  const k = key(t)
  const existing = inFlight.get(k)
  if (existing) return existing
  const p = (async () => {
    try {
      const cache = await caches.open(CACHE)
      if (await cache.match(k)) {
        if (!cachedIds.has(t.id)) setCachedIds(new Set(cachedIds).add(t.id))
        return true
      }
      const resp = await fetch(await remoteUrl(t))
      if (!resp.ok || !resp.headers.get('content-type')?.startsWith('audio/')) return false
      await cache.put(k, new Response(await resp.blob(), { headers: { 'content-type': 'audio/mp4' } }))
      setCachedIds(new Set(cachedIds).add(t.id))
      return true
    } catch {
      return false
    } finally {
      inFlight.delete(k)
    }
  })()
  inFlight.set(k, p)
  return p
}

/** Downloads the next few takes in order, one at a time, stopping at the first failure. */
export async function prefetch(takes: Take[]): Promise<void> {
  for (const t of takes) {
    if (!navigator.onLine) return
    if (!(await download(t))) return
  }
}

export async function cacheStats(): Promise<{ count: number; bytes: number }> {
  if (!hasCaches) return { count: 0, bytes: 0 }
  const cache = await caches.open(CACHE)
  const keys = await cache.keys()
  let bytes = 0
  if (navigator.storage?.estimate) bytes = (await navigator.storage.estimate()).usage ?? 0
  return { count: keys.length, bytes }
}

export async function clearCache(): Promise<void> {
  cancelBulk()
  if (hasCaches) await caches.delete(CACHE)
  setCachedIds(new Set())
}

// ---- download everything before a flight -------------------------------------

/** Converted takes are AAC at about 128 kbps. */
export const BYTES_PER_SECOND = 16_000

export interface BulkState {
  running: boolean
  done: number
  total: number
  failed: number
  /** Set when the run ended early or with failures. */
  message: string
}

let bulk: BulkState = { running: false, done: 0, total: 0, failed: 0, message: '' }
let bulkRun = 0
const bulkListeners = new Set<() => void>()

function setBulk(patch: Partial<BulkState>) {
  bulk = { ...bulk, ...patch }
  bulkListeners.forEach((l) => l())
}

export function useBulk(): BulkState {
  return useSyncExternalStore(
    (l) => {
      bulkListeners.add(l)
      return () => bulkListeners.delete(l)
    },
    () => bulk,
  )
}

export function cancelBulk() {
  if (!bulk.running) return
  bulkRun++
  setBulk({ running: false, message: 'Stopped. What finished is kept.' })
}

/**
 * Asks the browser not to clear downloads when the phone is short of space.
 * Resolves true when storage is (or already was) persistent.
 */
export async function persistStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false
    if (await navigator.storage.persisted()) return true
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

export async function isPersisted(): Promise<boolean> {
  try {
    return (await navigator.storage?.persisted?.()) ?? false
  } catch {
    return false
  }
}

/** Free space the browser will let the app use, in bytes, or null if it won't say. */
export async function freeSpace(): Promise<number | null> {
  try {
    const e = await navigator.storage?.estimate?.()
    return e?.quota !== undefined ? e.quota - (e.usage ?? 0) : null
  } catch {
    return null
  }
}

/** Downloads every take not on the phone yet, two at a time. Keeps going past single failures. */
export async function downloadAll(takes: Take[]): Promise<void> {
  if (bulk.running) return
  const todo = takes.filter((t) => !cachedIds.has(t.id))
  const run = ++bulkRun
  setBulk({ running: true, done: 0, total: todo.length, failed: 0, message: '' })
  void persistStorage()
  let next = 0
  let failedInARow = 0
  const worker = async () => {
    while (run === bulkRun && next < todo.length) {
      if (!navigator.onLine) return
      const t = todo[next++]
      const ok = await download(t)
      if (run !== bulkRun) return
      failedInARow = ok ? 0 : failedInARow + 1
      setBulk(ok ? { done: bulk.done + 1 } : { failed: bulk.failed + 1 })
      // The NAS or the connection has gone: stop rather than fail every take.
      if (failedInARow >= 5) return
    }
  }
  await Promise.all([worker(), worker()])
  if (run !== bulkRun) return
  const left = bulk.total - bulk.done
  setBulk({
    running: false,
    message: !left
      ? ''
      : !navigator.onLine || failedInARow >= 5
        ? `${left} not downloaded: the connection or the NAS dropped. Try again on Wi-Fi.`
        : `${left} couldn’t be downloaded. Try again to retry them.`,
  })
}
