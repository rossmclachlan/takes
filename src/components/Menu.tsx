import { useEffect, useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { BYTES_PER_SECOND, cacheStats, cancelBulk, clearCache, downloadAll, freeSpace, isPersisted, useBulk, useCachedIds } from '../lib/audioCache'
import { bySortedDesc, counts } from '../lib/library'
import { signOut } from '../lib/pb'
import { forgetLocal, library, setQuickSort, signedOut, sync, updateTake, useStore } from '../lib/store'
import type { Kind, Take } from '../lib/types'
import { BottomSheet } from './BottomSheet'
import { TakeRow } from './Library'

export function Menu({ isOpen, onClose, onOpen }: { isOpen: boolean; onClose: () => void; onOpen: (id: string) => void }) {
  const email = useStore((s) => s.email)
  const queue = useStore((s) => s.queue.length)
  const syncing = useStore((s) => s.syncing)
  const reachable = useStore((s) => s.reachable)
  const lastError = useStore((s) => s.lastError)
  const quickSort = useStore((s) => s.quickSort)
  const lib = useStore((s) => library(s))
  const c = counts(lib)
  const [stats, setStats] = useState<{ count: number; bytes: number } | null>(null)
  const [showBinned, setShowBinned] = useState(false)
  const [confirmSignOut, setConfirmSignOut] = useState(false)

  const cached = useCachedIds()
  useEffect(() => {
    if (isOpen) void cacheStats().then(setStats)
  }, [isOpen, cached])

  const binned = Object.values(lib.takes).filter((t) => t.kind === 'binned').sort(bySortedDesc)

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title={showBinned ? 'Binned' : 'Takes'}>
      {showBinned ? (
        <div className="flex flex-col gap-3">
          <button type="button" className="btn-outlined self-start" onClick={() => setShowBinned(false)}>
            Back
          </button>
          {binned.length === 0 && <p className="text-ink-variant">Nothing in the bin.</p>}
          <ul className="card divide-y-[1.5px] divide-outline overflow-hidden">
            {binned.map((t) => (
              <li key={t.id} className="flex items-center">
                <div className="min-w-0 flex-1">
                  <TakeRow take={t} onOpen={() => { onClose(); onOpen(t.id) }} />
                </div>
                <button type="button" className="mr-3 shrink-0 text-sm font-bold text-accent" onClick={() => updateTake(t.id, { kind: 'inbox' })}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="card flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex flex-col">
                <span className="font-semibold">{!reachable ? 'Offline' : syncing ? 'Syncing…' : queue ? 'Changes waiting' : 'Up to date'}</span>
                <span className="text-sm text-ink-variant">
                  {queue ? `${queue} change${queue > 1 ? 's' : ''} saved on this phone, sent when the NAS is reachable.` : 'Everything is saved on the NAS.'}
                </span>
              </div>
              <button type="button" className="btn-icon" aria-label="Sync now" onClick={() => void sync({ full: true })}>
                <RefreshCw size={17} className={syncing ? 'animate-spin' : ''} />
              </button>
            </div>
            {!reachable && lastError && <p className="text-xs break-all text-ink-variant">{lastError}</p>}
            <p className="text-sm text-ink-variant tabular-nums">
              {c.inbox} in the inbox · {c.songs} songs ({c.song} takes) · {c.idea} ideas
            </p>
          </div>

          <label className="flex items-start justify-between gap-4">
            <span className="flex flex-col">
              <span className="font-semibold">Quick sort</span>
              <span className="text-sm text-ink-variant">Skip the name, status and notes sheet after each swipe.</span>
            </span>
            <input id="quick-sort" type="checkbox" className="mt-1 h-5 w-5 accent-accent" checked={quickSort} onChange={(e) => setQuickSort(e.target.checked)} />
          </label>

          <button type="button" className="flex items-center justify-between text-left" onClick={() => setShowBinned(true)}>
            <span className="flex flex-col">
              <span className="font-semibold">Binned takes</span>
              <span className="text-sm text-ink-variant">Hidden, not deleted. The originals stay on the NAS.</span>
            </span>
            <span className="count-badge">{c.binned}</span>
          </button>

          <OfflineListening takes={Object.values(lib.takes)} isOpen={isOpen} />

          <div className="flex items-start justify-between gap-4">
            <span className="flex flex-col">
              <span className="font-semibold">Downloaded audio</span>
              <span className="text-sm text-ink-variant">
                {stats ? `${stats.count} takes kept on this phone for offline listening${stats.bytes >= 1e6 ? `, about ${mb(stats.bytes)}` : ''}.` : '…'}
              </span>
            </span>
            <button type="button" className="btn-outlined shrink-0 px-4 py-2" onClick={() => void clearCache().then(() => cacheStats().then(setStats))}>
              Clear
            </button>
          </div>

          <div className="flex flex-col gap-2 border-t-[1.5px] border-outline pt-4">
            <span className="text-sm text-ink-variant">Signed in as {email}</span>
            {confirmSignOut ? (
              <div className="flex flex-col gap-2 rounded-2xl bg-error-container p-3 text-sm text-on-error-container">
                <span>{queue ? `${queue} change${queue > 1 ? 's' : ''} haven’t reached the NAS yet and will be lost. ` : ''}Signing out also removes the takes saved on this phone.</span>
                <div className="flex gap-2">
                  <button type="button" className="btn-danger bg-surface" onClick={async () => { signOut(); await forgetLocal(); await clearCache(); signedOut(); onClose() }}>
                    Sign out
                  </button>
                  <button type="button" className="btn-outlined" onClick={() => setConfirmSignOut(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="btn-outlined self-start" onClick={() => setConfirmSignOut(true)}>
                Sign out
              </button>
            )}
          </div>
        </div>
      )}
    </BottomSheet>
  )
}

function mb(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`
}

const SCOPES: { kind: Kind; label: string }[] = [
  { kind: 'song', label: 'Songs' },
  { kind: 'idea', label: 'Ideas' },
  { kind: 'inbox', label: 'Inbox' },
]

/** Downloads whole groups of takes so they play with no signal, e.g. on a flight. */
function OfflineListening({ takes, isOpen }: { takes: Take[]; isOpen: boolean }) {
  const cached = useCachedIds()
  const bulk = useBulk()
  const [scope, setScope] = useState<Kind[]>(['song', 'idea'])
  const [persisted, setPersisted] = useState<boolean | null>(null)
  const [free, setFree] = useState<number | null>(null)

  useEffect(() => {
    if (!isOpen) return
    void isPersisted().then(setPersisted)
    void freeSpace().then(setFree)
  }, [isOpen, bulk.running])

  const inScope = takes.filter((t) => scope.includes(t.kind))
  const missing = inScope.filter((t) => !cached.has(t.id))
  const bytes = missing.reduce((n, t) => n + (t.duration || 0) * BYTES_PER_SECOND, 0)
  const tooBig = free !== null && bytes > free
  const toggle = (k: Kind) => setScope((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k]))
  const count = (k: Kind) => takes.filter((t) => t.kind === k).length

  return (
    <div className="card flex flex-col gap-3 p-4">
      <div className="flex flex-col">
        <span className="font-semibold">Listen offline</span>
        <span className="text-sm text-ink-variant">Download takes before a flight so they play with no signal. Notes, markers and sorting already work offline.</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {SCOPES.map(({ kind, label }) => (
          <button key={kind} type="button" aria-pressed={scope.includes(kind)} className={`chip ${scope.includes(kind) ? 'chip-on' : ''}`} onClick={() => toggle(kind)} disabled={bulk.running}>
            {label}
            <span className="tabular-nums opacity-70">{count(kind)}</span>
          </button>
        ))}
      </div>

      {bulk.running ? (
        <div className="flex flex-col gap-2">
          <div className="h-2 overflow-hidden rounded-full bg-surface-variant" role="progressbar" aria-valuemin={0} aria-valuemax={bulk.total} aria-valuenow={bulk.done}>
            <div className="h-full bg-accent transition-[width]" style={{ width: `${bulk.total ? (bulk.done / bulk.total) * 100 : 0}%` }} />
          </div>
          <div className="flex items-center justify-between gap-3 text-sm text-ink-variant tabular-nums">
            <span>
              Downloading {bulk.done} of {bulk.total}
              {bulk.failed ? ` · ${bulk.failed} failed` : ''}. Keep Takes open.
            </span>
            <button type="button" className="btn-outlined shrink-0 px-4 py-2" onClick={cancelBulk}>
              Stop
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-ink-variant tabular-nums">
            {!inScope.length
              ? 'Pick what to download.'
              : !missing.length
                ? `All ${inScope.length} are on this phone. Ready for the flight.`
                : `${inScope.length - missing.length} of ${inScope.length} on this phone. ${missing.length} to download, about ${mb(bytes)}${free !== null ? ` (${mb(free)} free)` : ''}.`}
          </p>
          {tooBig && <p className="text-sm text-error">That’s more than the space this phone allows Takes. Pick fewer groups.</p>}
          {bulk.message && <p className="text-sm text-ink-variant">{bulk.message}</p>}
          {missing.length > 0 && (
            <button type="button" className="btn-tonal self-start" onClick={() => void downloadAll(missing)}>
              <Download size={16} /> Download {missing.length}
            </button>
          )}
        </div>
      )}

      {persisted === false && (
        <p className="text-xs text-ink-variant">
          Open Takes from its home-screen icon to download. The phone may clear downloads if it runs low on space, so check here that everything is still downloaded before you board.
        </p>
      )}
    </div>
  )
}
