import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { NowPlaying, Preview } from '../types'

import { POLL, POLL_MS, newReader, stopReader, tick } from './reader'
import type { Ask } from './reader'

// Re-publish the position only when it drifts this far from the estimate
// (a seek): every write redraws the sidebar.
const DRIFT_S = 2
// Covers kept in the cache; older ones are deleted after each export.
const KEEP = 20
const SEP = '\u001f'

const now = atom({ plugin: 'now-playing', key: 'now' } as const, null)
const DOCKED = { plugin: 'sidebar', key: 'docked' } as const

const CONTROL: Record<string, string> = {
  play: 'play',
  pause: 'pause',
  toggle: 'playpause',
  next: 'next track',
  prev: 'back track',
}

/** Parse the poll's answer; `null` for closed, stopped or garbled. */
export function parsePoll(out: string, polledAt: number): Omit<NowPlaying, 'cover' | 'palette'> | null {
  const f = out.trim().split(SEP)
  if (f.length < 7 || (f[0] !== 'playing' && f[0] !== 'paused')) return null
  const num = (s: string) => Number(s.replace(',', '.'))
  const duration = num(f[5]!)
  const position = num(f[6]!)
  if (!Number.isFinite(duration) || !Number.isFinite(position)) return null
  return { state: f[0], id: f[1]!, name: f[2]!, artist: f[3]!, album: f[4]!, duration, position, polledAt }
}

/** Where a playing track should be at `at`, from what the last poll read. */
export function estimate(p: Pick<NowPlaying, 'state' | 'position' | 'polledAt'>, at: number): number {
  return p.state === 'playing' ? p.position + (at - p.polledAt) / 1000 : p.position
}

// ── Palette: the same choice `am now --watch` makes ─────────────────────────

type Rgb = [number, number, number]

function hsv([r, g, b]: Rgb) {
  const [R, G, B] = [r / 255, g / 255, b / 255]
  const max = Math.max(R, G, B)
  const d = max - Math.min(R, G, B)
  let h = 0
  if (d > 0) {
    if (max === R) h = 60 * ((((G - B) / d) % 6) + 6) % 360
    else if (max === G) h = 60 * ((B - R) / d + 2)
    else h = 60 * ((R - G) / d + 4)
  }
  return { h, s: max === 0 ? 0 : d / max, v: max }
}

const vivid = (c: Rgb) => {
  const { s, v } = hsv(c)
  return v < 0.2 ? 0 : s * v
}

function brighten(c: Rgb): Rgb {
  const max = Math.max(...c)
  if (max >= 170 || max === 0) return c
  const k = 170 / max
  return c.map(v => Math.min(255, Math.round(v * k))) as Rgb
}

const pack = ([r, g, b]: Rgb) => (r << 16) | (g << 8) | b

/** Most vivid colour, plus the most vivid at least 45° of hue away (or a tint). */
export function pickPalette(pixels: Rgb[]): { low: number; high: number } {
  const best = (list: Rgb[]) => list.reduce<Rgb | undefined>((a, c) => (a === undefined || vivid(c) > vivid(a) ? c : a), undefined)
  const primary = best(pixels)
  if (primary === undefined) return { low: 0x5a8cff, high: 0xd76eff }
  if (vivid(primary) < 0.12) return { low: 0x787882, high: 0xebebf0 }
  const ph = hsv(primary).h
  const far = pixels.filter(c => {
    const d = Math.abs(hsv(c).h - ph) % 360
    return Math.min(d, 360 - d) >= 45 && vivid(c) >= 0.15
  })
  const secondary = best(far) ?? (primary.map(v => Math.round(v + (255 - v) * 0.45)) as Rgb)
  return { low: pack(brighten(primary)), high: pack(brighten(secondary)) }
}

/** Pixels of an uncompressed 24- or 32-bit BMP, as `sips -s format bmp` writes. */
export function bmpPixels(b: Uint8Array): Rgb[] {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length < 54 || b[0] !== 0x42 || b[1] !== 0x4d) return []
  const offset = view.getUint32(10, true)
  const width = view.getInt32(18, true)
  const height = Math.abs(view.getInt32(22, true))
  const bpp = view.getUint16(28, true)
  if ((bpp !== 24 && bpp !== 32) || width <= 0) return []
  const stride = Math.ceil((width * bpp) / 32) * 4
  const out: Rgb[] = []
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = offset + y * stride + (x * bpp) / 8
      if (i + 2 >= b.length) return out
      out.push([b[i + 2]!, b[i + 1]!, b[i]!])
    }
  }
  return out
}

// ── Engine side ─────────────────────────────────────────────────────────────

// The runtime has Uint8Array.fromBase64; the type library doesn't yet.
const fromBase64 = (b64: string) =>
  (Uint8Array as unknown as { fromBase64(s: string): Uint8Array }).fromBase64(b64)

type Art = Pick<NowPlaying, 'cover' | 'palette'> & { jpeg?: { width: number; height: number } }
type Track = NowPlaying & Art
const reader = newReader()
let directory: string | undefined
let lastArt: { id: string; art: Art; retryAt: number } | undefined
let lastApplied = -1

async function run($: EngineInterface, argv: string[]) {
  return $.process.run(argv, { timeoutMs: 15_000 }).catch(() => undefined)
}

async function cacheDir($: EngineInterface) {
  if (directory) return directory
  const home = await $.env.get('HOME')
  if (!home?.startsWith('/')) throw new Error('Missing home directory')
  // Older versions prune all files directly under now-playing.
  directory = `${home}/.cache/now-playing/shared-v1`
  return directory
}

async function dimensions($: EngineInterface, file: string) {
  const dims = await run($, ['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', file])
  const width = Number(/pixelWidth: (\d+)/.exec(dims?.stdout ?? '')?.[1])
  const height = Number(/pixelHeight: (\d+)/.exec(dims?.stdout ?? '')?.[1])
  return width > 0 && height > 0 ? { width, height } : undefined
}

// Only the lock holder writes artwork. Store the small JPEG separately so
// terminal sessions never read it and desktop sessions read it once per track.
async function exportCover($: EngineInterface, ask: Ask, dir: string, id: string): Promise<Art> {
  if (!/^\d+$/.test(id)) return {}
  const raw = `${dir}/${id}.raw`
  const png = `${dir}/${id}.png`
  const bmp = `${dir}/${id}.bmp`
  const jpg = `${dir}/${id}.jpg`
  try {
    if (await ask(id) !== 'ok') return {}
    const made = await run($, ['sips', '-s', 'format', 'png', '-Z', '600', raw, '--out', png])
    if (made?.exitCode !== 0) return {}
    const size = await dimensions($, png)
    if (!size) return {}
    const art: Art = { cover: { file: png, ...size } }
    await run($, ['sips', '-s', 'format', 'bmp', '-z', '24', '24', png, '--out', bmp])
    const thumb = await $.fs.read(bmp, { as: 'bytes' }).catch(() => undefined)
    if (thumb) art.palette = pickPalette(bmpPixels(fromBase64(thumb.base64)))

    for (const quality of [70, 50, 35]) {
      const made = await run($, ['sips', '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '-Z', String(PREVIEW_PX), png, '--out', jpg])
      if (made?.exitCode !== 0) break
      const info = await $.fs.stat(jpg).catch(() => undefined)
      if (info && Math.ceil(info.size / 3) * 4 <= SVG_CAP) {
        art.jpeg = await dimensions($, jpg)
        break
      }
    }
    await prune($, dir, id)
    return art
  } finally {
    await Promise.all([raw, bmp].map(file => $.fs.remove(file).catch(() => undefined)))
  }
}

async function prune($: EngineInterface, dir: string, keep: string) {
  const entries = (await $.fs.list(dir).catch(() => [])).filter(e =>
    e.kind === 'file' && /^\d+\.png$/.test(e.name) && e.name !== `${keep}.png`)
  const old = entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(KEEP - 1)
  for (const item of old) {
    for (const file of [item.name, item.name.replace(/\.png$/, '.jpg')]) {
      await $.fs.remove(`${dir}/${file}`).catch(() => undefined)
    }
  }
}

async function sample($: EngineInterface, ask: Ask, dir: string) {
  const out = await ask('poll')
  const at = await $.clock.now()
  const track = parsePoll(out, at)
  if (!track) return { at, value: null }
  if (lastArt?.id !== track.id || at >= lastArt.retryAt) {
    const art = await exportCover($, ask, dir, track.id)
    lastArt = { id: track.id, art, retryAt: art.cover ? Infinity : at + 60_000 }
  }
  return { at, value: { ...track, ...lastArt.art } }
}

async function applyTrack($: EngineInterface, next: Track | null, at: number) {
  if (at <= lastApplied) return
  lastApplied = at
  const prev = await read($, now)
  if (at !== lastApplied) return
  if (next === null) {
    if (prev !== null) await update($, now, () => null)
    return
  }
  const { jpeg, ...track } = next
  const sameTrack = prev?.id === track.id
  if (!sameTrack || prev.state !== track.state || prev.name !== track.name ||
    (track.cover && prev.cover?.file !== track.cover.file) ||
    Math.abs(estimate(prev, at) - track.position) > DRIFT_S) {
    await update($, now, old => ({
      ...(old?.id === track.id ? { cover: old.cover, palette: old.palette } : {}),
      ...track,
    }))
  }
  if (!jpeg || !track.cover || (await read($, preview))?.file === track.cover.file) return
  const surfaces = await $.session.surfaces().catch(() => [] as const)
  if (!surfaces.some(surface => surface !== 'terminal')) return
  const file = track.cover.file
  const bytes = await $.fs.read(file.replace(/\.png$/, '.jpg'), { as: 'bytes' }).catch(() => undefined)
  if (bytes && bytes.base64.length <= SVG_CAP && at === lastApplied) {
    await update($, preview, () => ({ file, jpeg: bytes.base64, ...jpeg }))
  }
}

let syncing = false
async function sync($: EngineInterface) {
  if (syncing) return
  syncing = true
  try {
    await sensePane($)
    if (!(await isWatched($))) {
      await stopReader($, reader)
      return
    }
    const dir = await cacheDir($)
    const snapshot = await tick($, reader, dir, ask => sample($, ask, dir))
    if (snapshot) await applyTrack($, snapshot.value, snapshot.at)
  } finally {
    syncing = false
  }
}

// ── Pane ────────────────────────────────────────────────────────────────────

const PANE = 'now-playing'
const PLAYER_KEY = 'player'
const BAR_ROWS = 3
const MAX_BARS = 40
const FRAME_MS = 83
// Caption (2), progress + bars, controls, and a row of slack.
const PLAYER_ROWS = 2 + 1 + BAR_ROWS + 1 + 1
const MIN_ART_ROWS = 4
// Terminal cells are about twice as tall as they are wide.
const CELL_ASPECT = 2
const DEFAULT_PALETTE = { low: 0x5a8cff, high: 0xd76eff }
const DIM = 0x5c6370
const NO_COLOR = 0x01000000
const BLOCKS = [...'▁▂▃▄▅▆▇█']
// Desktop pictures: a JPEG this wide, inside the Svg's 131,072-character cap.
const PREVIEW_PX = 360
const SVG_CAP = 120_000

const preview = atom({ plugin: 'now-playing', key: 'preview' } as const, null)

/** The picture's box: fills the width unless that overflows `rows`. */
export function fit(width: number, height: number, columns: number, rows: number) {
  const tall = Math.round((columns * height) / width / CELL_ASPECT)
  if (tall <= rows) return { columns, rows: Math.max(1, tall) }
  return { columns: Math.max(1, Math.round((rows * CELL_ASPECT * width) / height)), rows }
}

// ── Player ──────────────────────────────────────────────────────────────────
// Decorative bars, not an audio spectrum: layered sines seeded per track, the
// same motion `am now --watch` draws, eased to rise fast and fall slowly.

/** Ten numbers in 0..1 that give a track its own motion. */
export function seedOf(id: string): number[] {
  let h = 2166136261
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return Array.from({ length: 10 }, () => {
    h = (h + 0x6d2b79f5) | 0
    let t = Math.imul(h ^ (h >>> 15), 1 | h)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  })
}

/** Height in 0.05..1 for bar `i` of `n` at `t` seconds of playing time. */
export function targetLevel(seed: number[], i: number, n: number, t: number): number {
  const x = n > 1 ? i / (n - 1) : 0
  const layers = [[0.45, 0.7], [0.3, 1.3], [0.25, 2.1]] as const
  let wave = 0
  layers.forEach(([amp, base], k) => {
    const hz = base * (0.8 + 0.4 * seed[3 * k]!) * (1 + 0.5 * x)
    const phase = 2 * Math.PI * seed[3 * k + 1]! + x * (2 + 3 * seed[3 * k + 2]!)
    wave += amp * (0.5 + 0.5 * Math.sin(2 * Math.PI * hz * t + phase))
  })
  const swell = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.23 * t - x * 3 + 2 * Math.PI * seed[9]!)
  const tilt = 1 - 0.45 * x
  const raw = 0.6 * wave + 0.4 * swell
  return Math.min(1, Math.max(0.05, tilt * 1.25 * raw ** 1.7))
}

export type Bars = { id: string; seed: number[]; clock: number; levels: number[] }

export function newBars(id: string): Bars {
  return { id, seed: seedOf(id), clock: 0, levels: [] }
}

/** Step the bars `dt` seconds; they sink to the floor while paused. */
export function advance(bars: Bars, dt: number, isPlaying: boolean, count: number) {
  const step = Math.min(0.5, Math.max(0, dt))
  if (isPlaying) bars.clock += step
  bars.levels.length = Math.min(bars.levels.length, count)
  while (bars.levels.length < count) bars.levels.push(0)
  bars.levels.forEach((level, i) => {
    const target = isPlaying ? targetLevel(bars.seed, i, count, bars.clock) : 0
    const rate = !isPlaying ? 4 : target > level ? 18 : 7
    bars.levels[i] = level + (target - level) * (1 - Math.exp(-rate * step))
  })
}

export function barCount(columns: number) {
  return Math.min(MAX_BARS, Math.ceil(columns / 2))
}

export function clockText(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const mm = String(Math.floor((s % 3600) / 60))
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}

function mix(a: number, b: number, t: number) {
  const ch = (v: number, shift: number) => (v >> shift) & 0xff
  const one = (shift: number) => Math.round(ch(a, shift) + (ch(b, shift) - ch(a, shift)) * t) << shift
  return one(16) | one(8) | one(0)
}

/** Where the track is at `at` (epoch ms), from the last poll. */
export function positionAt(p: NowPlaying, at: number) {
  const pos = p.state === 'playing' ? p.position + (at - p.polledAt) / 1000 : p.position
  return Math.min(p.duration, Math.max(0, pos))
}

/**
 * The Raster's cells: a progress row (`► 1:17 ━━━━──── 3:45`) over
 * `BAR_ROWS` rows of bars, coloured from the cover. Each cell is three
 * little-endian u32s: code point, foreground, background.
 */
export function playerCells(p: NowPlaying, bars: Bars, columns: number, at: number): Uint32Array {
  const rows = 1 + BAR_ROWS
  const words = new Uint32Array(columns * rows * 3)
  const put = (row: number, col: number, glyph: string, fg: number) => {
    if (col < 0 || col >= columns) return
    const i = (row * columns + col) * 3
    words[i] = glyph.codePointAt(0)!
    words[i + 1] = fg
    words[i + 2] = NO_COLOR
  }
  for (let i = 0; i < columns * rows; i++) put(Math.floor(i / columns), i % columns, ' ', NO_COLOR)

  const { low, high } = p.palette ?? DEFAULT_PALETTE
  const pos = positionAt(p, at)
  const head = `${p.state === 'playing' ? '►' : '‖'} ${clockText(pos)} `
  const tail = ` ${clockText(p.duration)}`
  ;[...head].forEach((ch, i) => put(0, i, ch, high))
  const room = columns - head.length - tail.length
  const filled = p.duration > 0 ? Math.round((room * pos) / p.duration) : 0
  for (let i = 0; i < room; i++) put(0, head.length + i, i < filled ? '━' : '─', i < filled ? low : DIM)
  ;[...tail].forEach((ch, i) => put(0, columns - tail.length + i, ch, DIM))

  for (let r = 0; r < BAR_ROWS; r++) {
    const fromBottom = BAR_ROWS - 1 - r
    const color = mix(low, high, BAR_ROWS > 1 ? fromBottom / (BAR_ROWS - 1) : 0)
    bars.levels.forEach((level, i) => {
      const eighths = Math.min(8, Math.max(0, Math.round(level * BAR_ROWS * 8 - fromBottom * 8)))
      const glyph = eighths > 0 ? BLOCKS[eighths - 1]! : fromBottom === 0 ? BLOCKS[0]! : ' '
      put(1 + r, i * 2, glyph, color)
    })
  }
  return words
}

// The runtime has Uint8Array#toBase64; the type library doesn't yet.
const encode = (words: Uint32Array) =>
  (new Uint8Array(words.buffer) as unknown as { toBase64(): string }).toBase64()

// What the pane last drew, for the animation loop; module state, since a
// reload simply starts the bars over.
let bars: Bars | undefined
let live: { player: NowPlaying; columns: number } | undefined
let lastFrameAt: number | undefined
let isPaneShown = false
// The frame timer exists only while the bars move. Merely firing 12 times a
// second, with nothing to draw, was most of an idle session's CPU.
let frames: { cancel: () => void } | undefined

function isMoving() {
  if (!isPaneShown || live === undefined || bars === undefined) return false
  return live.player.state === 'playing' || bars.levels.some(level => level >= 0.004)
}

function startFrames($: EngineInterface) {
  if (frames !== undefined || !isMoving()) return
  frames = $.clock.every(FRAME_MS, () => void frame($))
}

function stopFrames() {
  frames?.cancel()
  frames = undefined
  lastFrameAt = undefined
}

function barsFor(id: string) {
  if (bars?.id !== id) bars = newBars(id)
  return bars
}

async function frame($: EngineInterface) {
  // Hidden, stopped, or paused and settled: nothing moves, so nothing to send.
  if (!isMoving() || live === undefined || bars === undefined) {
    stopFrames()
    return
  }
  const at = await $.clock.now()
  const dt = lastFrameAt === undefined ? 0 : (at - lastFrameAt) / 1000
  lastFrameAt = at
  const isPlaying = live.player.state === 'playing'
  advance(bars, dt, isPlaying, barCount(live.columns))
  await $.ui
    .blit({ requestId: PANE, key: PLAYER_KEY, cells: encode(playerCells(live.player, bars, live.columns, at)) })
    .catch(() => undefined)
}

/** An Svg that shows a JPEG, for surfaces without `Image`. */
export function pictureSvg(p: Pick<Preview, 'jpeg' | 'width' | 'height'>): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${p.width} ${p.height}" width="${p.width}" height="${p.height}">` +
    `<image href="data:image/jpeg;base64,${p.jpeg}" width="${p.width}" height="${p.height}"/></svg>`
  )
}

async function sensePane($: EngineInterface) {
  const mine = (await $.ui.panes()).find(pane => pane.id === PANE)
  isPaneShown = mine !== undefined && mine.isPlaced && mine.isShown
  startFrames($)
}

/**
 * Whether anything shows the player: this pane, a docked `sidebar` mod that
 * draws it, or any app surface (the desktop app's tabs never count as docked).
 */
async function isWatched($: EngineInterface) {
  if (isPaneShown) return true
  const { value } = (await $.state.get(DOCKED as never)) as { value?: boolean }
  if (value === true) return true
  const surfaces = await $.session.surfaces().catch(() => [] as const)
  return surfaces.some(surface => surface !== 'terminal')
}

/** Run a Music.app command; the buttons call this directly, not `/player`,
 * since a slash command waits while the session is busy. */
async function control($: EngineInterface, verb: string) {
  const action = CONTROL[verb]
  if (action === undefined) return undefined
  // A user action runs once and reports the new state in the same call.
  const done = await run($, ['osascript', '-e', `tell application "/System/Applications/Music.app" to ${action}`, '-e', POLL])
  if (done?.exitCode === 0) {
    const at = await $.clock.now()
    await applyTrack($, parsePoll(done.stdout, at), at)
  }
  return done
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command
      .register({
        name: 'player',
        description: 'Apple Music: show the player pane, or play, pause, toggle, next, prev',
        argumentHint: '[show|toggle|play|pause|next|prev]',
      })
      .catch(() => undefined)
    // Only poll while something shows the player (many sessions can be open
    // at once, most of them showing nothing of it).
    const refresh = () => void sync($).catch(() => undefined)
    $.clock.every(POLL_MS, refresh)
    refresh()
    return started
  })

  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) {
      isPaneShown = false
      live = undefined
    }
    return closed
  })

  on('command.run', { command: 'player' }, async ($, e) => {
    const verb = e.args.trim() || 'toggle'
    if (verb === 'show') {
      const opened = await $.ui.open({ id: PANE, title: 'Now playing' })
      void sync($).catch(() => undefined)
      return { text: opened.isPlaced ? 'Player open.' : 'The player waits for a wider terminal.' }
    }
    if (!Object.hasOwn(CONTROL, verb)) return { text: `Unknown: ${verb}. Use show, toggle, play, pause, next or prev.` }
    const done = await control($, verb)
    if (done?.exitCode !== 0) return { text: `Music didn't respond: ${done?.stderr.trim() || 'no answer'}` }
    const playing = await read($, now)
    return { text: playing ? `${playing.state === 'playing' ? '▶' : '‖'} ${playing.name} · ${playing.artist}` : 'Music is stopped.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const player = await read($, now)
    const at = await $.clock.now()
    const { Box, Button, Text } = $.ui.resolve(e)
    if (player === null) {
      live = undefined
      return <Text dimColor>Nothing playing in Music.</Text>
    }

    const width = e.props.bodyColumns
    const caption = (
      <Box flexDirection="column">
        <Text bold wrap="truncate-end">{player.name}</Text>
        <Text dimColor wrap="truncate-end">{[player.artist, player.album].filter(Boolean).join(' · ')}</Text>
      </Box>
    )
    const controls = (
      <Box>
        <Button key="prev" label="◀◀" onPress={() => control($, 'prev').then(() => undefined)} />
        <Text> </Text>
        {player.state === 'playing' ? (
          <Button key="pause" label="‖" onPress={() => control($, 'pause').then(() => undefined)} />
        ) : (
          <Button key="play" label="▶" variant="primary" onPress={() => control($, 'play').then(() => undefined)} />
        )}
        <Text> </Text>
        <Button key="skip" label="▶▶" onPress={() => control($, 'next').then(() => undefined)} />
      </Box>
    )

    if (e.surface !== 'terminal') {
      live = undefined
      const shown = await read($, preview)
      const { Svg } = $.ui.resolve(e) as unknown as { Svg: (props: { source: string; alt: string }) => JSX.Element }
      return (
        <Box flexDirection="column">
          {shown && shown.file === player.cover?.file ? <Svg source={pictureSvg(shown)} alt={`${player.album} cover`} /> : null}
          {caption}
          <Text dimColor>
            {player.state === 'playing' ? '►' : '‖'} {clockText(positionAt(player, at))} / {clockText(player.duration)}
          </Text>
          {controls}
        </Box>
      )
    }

    const { Image, Raster } = $.ui.resolve(e)
    const room = (e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 30) - PLAYER_ROWS
    const box = player.cover && room >= MIN_ART_ROWS ? fit(player.cover.width, player.cover.height, width, room) : undefined
    live = { player, columns: width }
    const cells = encode(playerCells(player, barsFor(player.id), width, at))
    startFrames($)
    return (
      <Box flexDirection="column">
        {box && player.cover ? (
          <Image key="cover" source={{ file: player.cover.file, format: 'png' }} columns={box.columns} rows={box.rows} alt={`${player.album} cover`} />
        ) : null}
        {caption}
        <Raster key={PLAYER_KEY} columns={width} rows={1 + BAR_ROWS} cells={cells} />
        {controls}
      </Box>
    )
  })
}
