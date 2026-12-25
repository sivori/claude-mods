import { expect, mock, test } from 'claude-code/testing'

import { advance, barCount, bmpPixels, clockText, estimate, fit, newBars, parsePoll, pickPalette, pictureSvg, playerCells, seedOf, targetLevel } from './register'

const SEP = '\u001f'

test('parses the poll, with comma decimals; anything else is nothing playing', () => {
  const out = ['playing', '6032', 'For the First Time', 'Mac DeMarco', 'This Old Dog', '182,5', '60.25'].join(SEP) + '\n'
  expect(parsePoll(out, 1000)).toEqual({
    state: 'playing', id: '6032', name: 'For the First Time', artist: 'Mac DeMarco', album: 'This Old Dog',
    duration: 182.5, position: 60.25, polledAt: 1000,
  })
  expect(parsePoll('off', 1)).toBeNull()
  expect(parsePoll('stopped', 1)).toBeNull()
  expect(parsePoll(['playing', 'x', 'n', 'a', 'b', 'NaN?', '1'].join(SEP), 1)).toBeNull()
})

test('position estimate runs while playing and holds while paused', () => {
  expect(estimate({ state: 'playing', position: 10, polledAt: 0 }, 2500)).toBe(12.5)
  expect(estimate({ state: 'paused', position: 10, polledAt: 0 }, 2500)).toBe(10)
})

test('palette: two distinct vivid hues, a neutral one for greyscale', () => {
  const dark: [number, number, number] = [20, 20, 20]
  const p = pickPalette([dark, [250, 40, 40], [240, 60, 50], [40, 180, 220]])
  expect(p).toEqual({ low: 0xfa2828, high: 0x28b4dc })
  expect(pickPalette([[128, 128, 128]]).low).toBe(0x787882)
  expect(pickPalette([[85, 0, 0], [0, 0, 60]]).low).toBe(0xaa0000)
})

test('reads a bottom-up 24-bit BMP with row padding', () => {
  // 2×1 image: blue, red; stride 8 (6 bytes padded to 8).
  const b = new Uint8Array(54 + 8)
  const v = new DataView(b.buffer)
  b[0] = 0x42
  b[1] = 0x4d
  v.setUint32(10, 54, true)
  v.setInt32(18, 2, true)
  v.setInt32(22, 1, true)
  v.setUint16(28, 24, true)
  b.set([255, 0, 0, 0, 0, 255], 54)
  expect(bmpPixels(b)).toEqual([[0, 0, 255], [255, 0, 0]])
  expect(bmpPixels(new Uint8Array(10))).toEqual([])
})

const NOW = 1_800_000_000_000
const PLAYER = {
  state: 'playing' as const,
  id: '6032',
  name: 'For the First Time',
  artist: 'Mac DeMarco',
  album: 'This Old Dog',
  duration: 182,
  position: 60,
  polledAt: NOW - 17_000,
  cover: { file: '/tmp/cover.png', width: 600, height: 600 },
  palette: { low: 0xc8a030, high: 0xf0e070 },
}
const PANE = {
  plugin: 'now-playing',
  component: 'Pane',
  requestId: 'now-playing',
  props: { title: 'Now playing', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { top: 0, bodyRows: 40, rows: 0 }, view: {} },
  viewport: { columns: 180, rows: 50 },
}
const OK = { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }

test('bars stay in range, differ per track, and sink when paused', () => {
  const a = seedOf('6032')
  expect(seedOf('6036')).not.toEqual(a)
  for (let t = 0; t < 10; t += 0.37) {
    const level = targetLevel(a, 3, 20, t)
    expect(level >= 0.05 && level <= 1).toBe(true)
  }
  const bars = newBars('6032')
  for (let k = 0; k < 30; k++) advance(bars, 1 / 12, true, 16)
  expect(bars.levels.reduce((n, l) => n + l, 0) / 16 > 0.2).toBe(true)
  for (let k = 0; k < 60; k++) advance(bars, 1 / 12, false, 16)
  expect(bars.levels.every(l => l < 0.02)).toBe(true)
})

test('player cells: progress from the estimated position over a floor of bars', () => {
  const columns = 30
  const bars = newBars(PLAYER.id)
  advance(bars, 0, false, barCount(columns))
  const words = playerCells(PLAYER, bars, columns, NOW)
  const row = (r: number) => Array.from({ length: columns }, (_, c) => String.fromCodePoint(words[(r * columns + c) * 3]!)).join('')
  expect(row(0).startsWith('► 1:17 ━')).toBe(true)
  expect(row(0).endsWith('─ 3:02')).toBe(true)
  expect(row(3).trim()).toBe('▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁')
  expect(clockText(3725)).toBe('1:02:05')
  expect(fit(600, 600, 40, 40)).toEqual({ columns: 40, rows: 20 })
  expect(pictureSvg({ jpeg: 'AAA', width: 3, height: 2 })).toContain('href="data:image/jpeg;base64,AAA"')
})

test('the pane: full cover, bars and buttons in the terminal; a picture on desktop', async ($, on) => {
  const ran: string[] = []
  const state: Record<string, unknown> = {
    'now-playing.now': PLAYER,
    'now-playing.preview': { file: '/tmp/cover.png', jpeg: '/9j/2Q==', width: 360, height: 360 },
  }
  on('state.get', (_$, e) => {
    const key = `${(e as { plugin: string }).plugin}.${(e as { key: string }).key}`
    return { value: { value: state[key], version: 1 } } as never
  })
  on('clock.now', () => ({ value: NOW }) as never)
  on('process.run', (_$, e) => {
    const { argv } = e as { argv: string[] }
    ran.push(argv.slice(0, 3).join(' '))
    const stdout = ['playing', PLAYER.id, PLAYER.name, PLAYER.artist, PLAYER.album, '182', '77'].join(SEP)
    return { value: { ...OK.value, stdout } } as never
  })

  const term = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect(await term.find({ type: 'Image', key: 'cover' })).toBeDefined()
  expect(await term.find({ type: 'Raster', key: 'player' })).toBeDefined()
  expect(await term.find({ type: 'Text', text: /Mac DeMarco · This Old Dog/ })).toBeDefined()
  await term.press({ key: 'pause' })
  await term.press({ key: 'skip' })
  await term.unmount()
  expect(ran.filter(r => r.startsWith('osascript -e'))).toEqual([
    'osascript -e tell application "/System/Applications/Music.app" to pause',
    'osascript -e tell application "/System/Applications/Music.app" to next track',
  ])

  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect(await desk.find({ type: 'Svg' })).toBeDefined()
  expect(await desk.find({ type: 'Text', text: /1:17 \/ 3:02/ })).toBeDefined()
  await desk.unmount()
})

test('with nothing playing the pane says so', async ($, on) => {
  on('state.get', () => ({ value: { value: null, version: 1 } }) as never)
  on('clock.now', () => ({ value: NOW }) as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /Nothing playing in Music/ })).toBeDefined()
  await ui.unmount()
})

test('a hidden session stays idle and a visible follower reads only the shared snapshot', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/test' })
  const calls: string[] = []
  let docked = false
  on('session.start', () => ({ cwd: '/' }))
  on('command.register', () => ({ value: { command: 'player' } }) as never)
  on('ui.panes', () => ({ value: [] }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('state.get', (_$, e) => ({
    value: { value: String(e.key) === 'docked' ? docked : PLAYER, version: 1 },
  }) as never)
  on('process.run', () => { calls.push('run'); return OK as never })
  on('process.open', () => { calls.push('open'); throw new Error('unexpected reader') })
  on('fs.read', (_$, e) => {
    calls.push(e.path)
    return { value: JSON.stringify({ at: NOW, value: PLAYER }) } as never
  })

  await $.session.start({ cwd: '/' } as never)
  await clock.settle()
  expect(calls).toEqual([])
  docked = true
  await clock.advance(2500)
  expect(calls).toEqual(['/home/test/.cache/now-playing/shared-v1/snapshot.json'])
  docked = false
  await clock.advance(2500)
  expect(calls.length).toBe(1)
})

test('the frame timer runs only while the bars move', async ($, on) => {
  let ticks = 0
  // Sees every firing. Before mock.clock, whose own hook passes nothing on.
  on('clock.every', { ms: 83 }, (_$, e, next) => { ticks += 1; return next(e) })
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/test' })
  let isShown = false
  let player = PLAYER as typeof PLAYER & { state: 'playing' | 'paused' }
  let blits = 0
  on('session.start', () => ({ cwd: '/' }))
  on('command.register', () => ({ value: { command: 'player' } }) as never)
  on('ui.panes', () => ({ value: [{ id: 'now-playing', isPlaced: isShown, isShown }] }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('state.get', (_$, e) => ({
    value: { value: String(e.key) === 'docked' ? false : player, version: 1 },
  }) as never)
  on('fs.read', () => ({ value: JSON.stringify({ at: NOW + 1e9, value: null }) }) as never)
  on('process.open', () => { throw new Error('no reader in this test') })
  on('ui.blit', () => { blits += 1; return { value: {} } as never })

  await $.session.start({ cwd: '/' } as never)
  await clock.advance(5000)
  expect(ticks).toBe(0)

  isShown = true
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  await clock.advance(2500)
  await clock.advance(1000)
  expect(ticks >= 10).toBe(true)
  expect(blits >= 10).toBe(true)

  // Paused: the bars sink, then the timer is cancelled.
  player = { ...PLAYER, state: 'paused' } as never
  await pane.unmount()
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  await clock.advance(10_000)
  const settled = blits
  const quiet = ticks
  await clock.advance(1000)
  expect(blits).toBe(settled)
  expect(ticks).toBe(quiet)

  // Playing again starts it anew.
  player = PLAYER as never
  await again.unmount()
  const last = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  await clock.advance(1000)
  expect(blits > settled + 5).toBe(true)
  await last.unmount()
})
