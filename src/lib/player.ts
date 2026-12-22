import { useSyncExternalStore } from 'react'
import { cachedBlob, forgetToken, prefetch, remoteUrl } from './audioCache'
import type { Take } from './types'

export interface PlayerState {
  takeId: string
  playing: boolean
  time: number
  duration: number
  loading: boolean
  error: string
  /** Takes to play after this one, for "play all" in the library. */
  queue: Take[]
}

const NOT_DOWNLOADED = 'Not downloaded, and the NAS can’t be reached.'

let state: PlayerState = { takeId: '', playing: false, time: 0, duration: 0, loading: false, error: '', queue: [] }
const listeners = new Set<() => void>()
let audio: HTMLAudioElement | null = null
let current: Take | null = null
let loadSeq = 0

// Android only lets Chrome keep playing behind a locked screen while something is
// sounding. A silent gap between takes ends that, and the next take then can't be heard.
// So the next take is readied early, and started just before this one ends.
const OVERLAP = 0.3
const READY_AHEAD = 25
/** Long takes stream rather than being kept on the phone. */
const STREAM_FROM = 600

interface Ready {
  el: HTMLAudioElement
  take: Take
  /** The queue this was picked from; a different one means it's out of date. */
  from: Take[]
  rest: Take[]
}
let ready: Ready | null = null
let readying: Take[] | null = null
/** The take that's finishing while the next one has already started. */
let tail: HTMLAudioElement | null = null
let handoffTimer: ReturnType<typeof setTimeout> | undefined
/** Where the stream last dropped, so one bad spot isn't retried forever. */
let droppedAt = -1

function setState(patch: Partial<PlayerState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

export function usePlayer<T>(select: (s: PlayerState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => select(state),
  )
}

export function playerState() {
  return state
}

function release(a: HTMLAudioElement) {
  a.pause()
  const src = a.src
  a.removeAttribute('src')
  a.load()
  if (src.startsWith('blob:')) URL.revokeObjectURL(src)
}

function dropTail() {
  if (tail) release(tail)
  tail = null
}

function dropReady() {
  if (ready) release(ready.el)
  ready = null
  readying = null
}

function makeAudio(): HTMLAudioElement {
  const a = new Audio()
  a.preload = 'auto'
  // Only the take being listened to drives the screen, not one that's finishing or waiting.
  const on = (type: string, fn: () => void) => a.addEventListener(type, () => { if (a === audio) fn() })
  on('play', () => { setState({ playing: true }); setPlaybackState('playing') })
  on('pause', () => { setState({ playing: false }); setPlaybackState(current ? 'paused' : 'none') })
  on('loadedmetadata', () => { setState({ duration: a.duration || state.duration }); setPosition() })
  on('waiting', () => setState({ loading: true }))
  on('playing', () => { setState({ loading: false }); setPosition() })
  on('seeked', setPosition)
  on('timeupdate', () => {
    setState({ time: a.currentTime })
    lookAhead(a)
  })
  on('ended', () => {
    setState({ playing: false, time: state.duration })
    const [next, ...rest] = state.queue
    if (next) void load(next, { autoplay: true, queue: rest })
  })
  on('error', () => void onError(a))
  a.addEventListener('ended', () => { if (a === tail) dropTail() })
  return a
}

async function onError(a: HTMLAudioElement) {
  if (!a.getAttribute('src')) return
  const streamed = a.src.startsWith('http')
  const offline = !navigator.onLine && streamed
  // A long stream can outlive its file token, or lose the connection: pick it up where it was.
  const at = a.currentTime
  if (streamed && !offline && current && at > 0 && at !== droppedAt) {
    droppedAt = at
    const seq = loadSeq
    const resume = state.playing
    try {
      forgetToken()
      const src = await remoteUrl(current)
      if (seq !== loadSeq || a !== audio) return
      a.src = src
      a.currentTime = at
      if (resume) await play()
      return
    } catch {
      if (seq !== loadSeq || a !== audio) return
    }
  }
  setState({ loading: false, playing: false, error: offline ? NOT_DOWNLOADED : 'This take could not be played.' })
  const [next, ...rest] = state.queue
  if (offline && next) void load(next, { autoplay: true, queue: rest })
}

/** Near the end of a take, readies the next one and times its start. */
function lookAhead(a: HTMLAudioElement) {
  if (!state.queue.length || a.paused || !Number.isFinite(a.duration)) return
  const left = a.duration - a.currentTime
  if (left < READY_AHEAD) void readyNext()
  if (left > 1.5) return
  clearTimeout(handoffTimer)
  handoffTimer = setTimeout(() => {
    // Paused, or moved away from the end, since this was set.
    if (a !== audio || a.paused || a.duration - a.currentTime > OVERLAP + 0.1) return
    if (ready && ready.from === state.queue && ready.el.readyState >= 3) handOff(ready.rest, true)
  }, Math.max(0, left - OVERLAP) * 1000)
}

async function readyNext() {
  const from = state.queue
  if (readying === from) return
  dropReady()
  readying = from
  let remote = navigator.onLine
  for (let i = 0; i < from.length; i++) {
    const take = from[i]
    let src = ''
    const blob = await cachedBlob(take)
    if (blob) src = URL.createObjectURL(blob)
    else if (remote) {
      try {
        src = await remoteUrl(take)
      } catch {
        // The NAS can't be reached: look for one that's on the phone.
        remote = false
      }
    }
    if (readying !== from || state.queue !== from) {
      if (blob) URL.revokeObjectURL(src)
      return
    }
    if (!src) continue
    const next = makeAudio()
    next.src = src
    ready = { el: next, take, from, rest: from.slice(i + 1) }
    return
  }
}

/** Switches to the readied take. With overlap, the old one plays out its last moment. */
function handOff(queue: Take[], overlap: boolean) {
  if (!ready) return
  const { el: next, take } = ready
  ready = null
  readying = null
  loadSeq++
  dropTail()
  const old = audio
  audio = next
  current = take
  droppedAt = -1
  setState({ takeId: take.id, time: 0, duration: next.duration || take.duration || 0, loading: false, error: '', queue })
  setMediaMetadata(take)
  void play()
  if (old && overlap) tail = old
  else if (old) release(old)
  keepForLater(take, queue)
}

/** Keeps short takes for next time, and has the next one on the phone before it's needed. */
function keepForLater(take: Take, queue: Take[]) {
  const short = [take, ...queue.slice(0, 1)].filter((t) => (t.duration || 0) < STREAM_FROM)
  void prefetch(short)
}

function el(): HTMLAudioElement {
  if (audio) return audio
  audio = makeAudio()
  // Smooth progress while playing; timeupdate alone only fires a few times a second.
  const tick = () => {
    if (audio && !audio.paused && Math.abs(audio.currentTime - state.time) > 0.05) setState({ time: audio.currentTime })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  setupMediaSession()
  return audio
}

/** Loads a take, from the phone's cache when it's there, otherwise streamed from the NAS. */
export async function load(take: Take, opts: { autoplay?: boolean; queue?: Take[]; at?: number } = {}) {
  const a = el()
  const seq = ++loadSeq
  dropTail()
  if (current?.id === take.id && a.src) {
    if (opts.queue) setState({ queue: opts.queue })
    if (opts.at !== undefined) a.currentTime = opts.at
    if (opts.autoplay) await play()
    return
  }
  if (opts.autoplay && !opts.at && ready?.take.id === take.id && ready.el.readyState >= 3) {
    handOff(opts.queue ?? [], false)
    return
  }
  dropReady()
  a.pause()
  current = take
  droppedAt = -1
  setState({ takeId: take.id, time: opts.at ?? 0, duration: take.duration || 0, loading: true, error: '', queue: opts.queue ?? [], playing: false })
  setMediaMetadata(take)
  let src: string
  try {
    const blob = await cachedBlob(take)
    src = blob ? URL.createObjectURL(blob) : await remoteUrl(take)
  } catch {
    if (seq !== loadSeq) return
    setState({ loading: false, error: NOT_DOWNLOADED })
    // Playing a list offline: skip past takes that aren't on the phone.
    const [next, ...rest] = opts.queue ?? []
    if (opts.autoplay && next) void load(next, { autoplay: true, queue: rest })
    return
  }
  if (seq !== loadSeq) {
    if (src.startsWith('blob:')) URL.revokeObjectURL(src)
    return
  }
  if (a.src.startsWith('blob:')) URL.revokeObjectURL(a.src)
  a.src = src
  keepForLater(take, opts.autoplay ? state.queue : [])
  if (opts.at) a.currentTime = opts.at
  setState({ loading: false })
  if (opts.autoplay) await play()
}

export async function play() {
  try {
    await el().play()
  } catch {
    // Autoplay can be refused until the person taps; the play button still works.
    setState({ playing: false })
  }
}

export function pause() {
  dropTail()
  audio?.pause()
}

export function toggle() {
  if (!audio || !audio.src) return
  if (audio.paused) void play()
  else pause()
}

export function seek(seconds: number) {
  if (!audio) return
  const d = audio.duration || state.duration
  audio.currentTime = Math.max(0, Math.min(seconds, d ? d - 0.05 : seconds))
  setState({ time: audio.currentTime })
}

export function skipBy(delta: number) {
  if (audio) seek(audio.currentTime + delta)
}

export function stop() {
  loadSeq++
  dropTail()
  dropReady()
  audio?.pause()
  current = null
  setState({ takeId: '', playing: false, time: 0, queue: [] })
  setPlaybackState('none')
}

/** Start of the loudest few seconds, from the waveform peaks. */
export function loudestAt(take: Take, windowSeconds = 8): number {
  const peaks = take.peaks ?? []
  if (!peaks.length || !take.duration) return 0
  const perPeak = take.duration / peaks.length
  const w = Math.max(1, Math.round(windowSeconds / perPeak))
  let best = 0
  let bestSum = -1
  let sum = 0
  for (let i = 0; i < peaks.length; i++) {
    sum += peaks[i]
    if (i >= w) sum -= peaks[i - w]
    if (i >= w - 1 && sum > bestSum) {
      bestSum = sum
      best = i - w + 1
    }
  }
  return best * perPeak
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return
  const ms = navigator.mediaSession
  ms.setActionHandler('play', () => void play())
  ms.setActionHandler('pause', () => pause())
  ms.setActionHandler('seekbackward', () => skipBy(-15))
  ms.setActionHandler('seekforward', () => skipBy(15))
  ms.setActionHandler('seekto', (d) => {
    if (d.seekTime !== undefined) seek(d.seekTime)
  })
  ms.setActionHandler('previoustrack', () => seek(0))
  ms.setActionHandler('nexttrack', () => {
    const [next, ...rest] = state.queue
    if (next) void load(next, { autoplay: true, queue: rest })
  })
}

const ARTWORK = [192, 512].map((n) => ({ src: `${import.meta.env.BASE_URL}icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png' }))

function setMediaMetadata(take: Take) {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return
  navigator.mediaSession.metadata = new MediaMetadata({ title: take.title, artist: 'Takes', artwork: ARTWORK })
}

function setPlaybackState(s: MediaSessionPlaybackState) {
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = s
}

/** Gives the lock screen its progress bar. */
function setPosition() {
  if (!('mediaSession' in navigator) || !audio || !Number.isFinite(audio.duration)) return
  try {
    navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate })
  } catch {
    // Only the progress bar is lost.
  }
}
