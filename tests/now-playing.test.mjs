// node --test tests/now-playing.test.mjs (Node 24+)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { END, POLL, POLL_MS, newReader, readerArgs, stopReader, tick } from '../plugins/now-playing/hooks/reader.ts'

// Model the engine's versioned writes, atomic rename and split child output.
// All readers see one filesystem but have their own in-memory ownership.
function fixture() {
  const files = new Map()
  let time = 10_000
  let version = 0
  const log = []
  const write = (path, text, options) => {
    if (options && options.ifVersion !== (files.get(path)?.version ?? 0)) return { isSet: false }
    files.set(path, { text, mtimeMs: time, version: ++version })
    return { isSet: true }
  }
  const engine = {
    clock: { now: async () => time, after: () => ({ cancel() {} }) },
    fs: {
      read: async path => files.get(path)?.text ?? '',
      stat: async path => files.get(path),
      write: async (...args) => write(...args),
      rename: async (src, dest) => {
        files.set(dest, files.get(src))
        files.delete(src)
      },
    },
    process: {
      open: async () => { log.push('open'); return { token: [] } },
      send: async ({ token, text }) => {
        log.push(text)
        token.push({ stream: 'stderr', text: 'diagnostic' },
          { stream: 'stdout', text: 'play' }, { stream: 'stdout', text: 'ing' + END })
      },
      read: async ({ token }) => token.shift(),
      close: async () => { log.push('close') },
    },
  }
  const poll = reader => tick(engine, reader, '/shared', async ask => ({ at: time, value: await ask('poll') }))
  return { engine, log, poll, advance: ms => { time += ms }, write }
}

test('29 simultaneous sessions share a single interpreter and one poll per interval', async () => {
  const { poll, advance, log, engine } = fixture()
  const sessions = Array.from({ length: 29 }, newReader)
  const cold = await Promise.all(sessions.map(poll))
  assert.equal(cold.filter(Boolean).length, 1)
  const owner = sessions.find(s => s.token)
  const followers = sessions.filter(s => s !== owner)
  for (let i = 0; i < 24; i++) {
    advance(POLL_MS)
    const fresh = await poll(owner)
    assert.equal(fresh.value, 'playing')
    for (const result of await Promise.all(followers.map(poll))) assert.deepEqual(result, fresh)
  }
  assert.deepEqual(log, ['open', ...Array(25).fill('poll')])
  await stopReader(engine, owner)
  assert.equal(log.at(-1), 'close')
  advance(POLL_MS * 3)
  await Promise.all(followers.map(poll))
  assert.deepEqual(log.slice(-3), ['close', 'open', 'poll'])
})

test('an unexpected exit and a broken snapshot cannot cause a restart loop', async () => {
  const { poll, log, engine, advance, write } = fixture()
  const reader = newReader()
  write('/shared/snapshot.json', '{')
  const read = engine.process.read
  engine.process.read = async () => ({ exit: { code: 1 } })
  assert.equal(await poll(reader), undefined)
  assert.deepEqual(log, ['open', 'poll', 'close'])
  engine.process.read = read
  advance(POLL_MS)
  await poll(newReader())
  assert.equal(log.length, 3)
  advance(15_000)
  assert.equal((await poll(newReader())).value, 'playing')
})

test('macOS lock and pipes survive repeated queries and release at EOF', {
  skip: process.platform !== 'darwin', timeout: 15_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'now-playing-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  function launch() {
    const [exe, ...args] = readerArgs(dir)
    // Exercise the real interpreter and framing without contacting Music.
    const i = args.indexOf('-e') + 1
    args[i] = args[i].replace(POLL, 'return "playing" & (character id 31) & "Música"')
    const child = spawn(exe, args, { timeout: 10_000 })
    child.stdout.setEncoding('utf8')
    return child
  }
  async function query(child) {
    child.stdin.write('poll')
    let reply = ''
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      reply += chunk
      if (reply.endsWith(END)) break
    }
    assert.equal(reply, 'playing\x1fMúsica' + END)
  }
  const first = launch()
  await query(first)
  const [status] = await once(launch(), 'exit')
  assert.equal(status, 75)
  await query(first)
  first.stdin.end()
  assert.deepEqual(await once(first, 'exit'), [0, null])
  const second = launch()
  await query(second)
  second.stdin.end()
  assert.deepEqual(await once(second, 'exit'), [0, null])
})
