import type { Child, EngineInterface } from 'claude-code'

// One request at a time over the held child's pipes. EOF also stops the
// reader if the session disappears without giving us a chance to close it.
export const END = '\u001e'

export const POLL = `
if application "/System/Applications/Music.app" is not running then return "off"
tell application "/System/Applications/Music.app"
  set playerState to player state as text
  if playerState is not "playing" and playerState is not "paused" then return "stopped"
  set theTrack to current track
  set sep to character id 31
  return playerState & sep & (database id of theTrack) & sep & (name of theTrack) & sep & (artist of theTrack) & sep & (album of theTrack) & sep & (duration of theTrack) & sep & player position
end tell`

export const READER = `
use framework "Foundation"
use scripting additions

on queryMusic()
  ${POLL}
end queryMusic

on exportArt(trackId, cachePath)
  if application "/System/Applications/Music.app" is not running then return "none"
  tell application "/System/Applications/Music.app"
    set theTrack to current track
    if (database id of theTrack as text) is not trackId then return "none"
    if (count of artworks of theTrack) is 0 then return "none"
    set coverData to raw data of artwork 1 of theTrack
  end tell
  using terms from application "/System/Library/ScriptingAdditions/StandardAdditions.osax"
    set outFile to open for access POSIX file (cachePath & "/" & trackId & ".raw") with write permission
    try
      set eof outFile to 0
      write coverData to outFile
    on error
      close access outFile
      return "error"
    end try
    close access outFile
  end using terms from
  return "ok"
end exportArt

on run argv
  set inputPipe to current application's NSFileHandle's fileHandleWithStandardInput()
  set outputPipe to current application's NSFileHandle's fileHandleWithStandardOutput()
  repeat
    set packet to inputPipe's availableData()
    if (packet's |length|() as integer) is 0 then exit repeat
    set requestText to (current application's NSString's alloc()'s initWithData:packet encoding:4) as text
    try
      with timeout of 6 seconds
        if requestText is "poll" then
          set answer to my queryMusic()
        else
          set answer to my exportArt(requestText, item 1 of argv)
        end if
      end timeout
    on error
      set answer to "error"
    end try
    set lineText to current application's NSString's stringWithString:(answer & (character id 30))
    outputPipe's writeData:(lineText's dataUsingEncoding:4)
  end repeat
end run`

export const POLL_MS = 2_500
const STALE_MS = POLL_MS * 3
const RETRY_MS = 15_000

export function readerArgs(dir: string) {
  return ['/usr/bin/lockf', '-ks', '-t', '0', dir + '/reader.lock',
    '/usr/bin/osascript', '-e', READER, dir]
}

export type Ask = (request: string) => Promise<string>
export type Snapshot<T> = { at: number; value: T }

/**
 * The first visible session holds a kernel lock for the life of one interpreter.
 * Other sessions only read the snapshot. A stopped owner releases the lock,
 * even on a crash. The timestamp tells followers when to try taking over.
 */
export type Reader = { token?: Child; retryAt: number }
export function newReader(): Reader {
  return { retryAt: 0 }
}

export async function stopReader($: EngineInterface, reader: Reader) {
  const token = reader.token
  reader.token = undefined
  reader.retryAt = 0
  if (token) await $.process.close({ token }).catch(() => undefined)
}

async function request($: EngineInterface, reader: Reader, token: Child, text: string) {
  const timer = $.clock.after(10_000, () => {
    if (reader.token === token) void stopReader($, reader)
  })
  try {
    await $.process.send({ token, text })
    let reply = ''
    while (reply.length < 65_536) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) throw new Error('Reader exited')
      if (piece.stream !== 'stdout' || !('text' in piece)) continue
      reply += piece.text
      if (reply.endsWith(END)) return reply.slice(0, -1)
    }
    throw new Error('Oversized Music reply')
  } finally {
    timer.cancel()
  }
}

export async function tick<T>($: EngineInterface, reader: Reader, dir: string, sample: (ask: Ask) => Promise<Snapshot<T>>) {
  const path = dir + '/snapshot.json'
  try {
    if (!reader.token) {
      const at = await $.clock.now()
      const raw = await $.fs.read(path).catch(() => '')
      if (raw) {
        try {
          const cached = JSON.parse(raw) as Snapshot<T>
          if (cached.at <= at && at - cached.at < STALE_MS) return cached
        } catch { /* Rebuild an unreadable snapshot under the lock. */ }
      }
      // Elect one starter, including on simultaneous cold starts. The lock
      // still governs ownership if a slow reader outlives this backoff.
      if (at < reader.retryAt) return
      const start = dir + '/started'
      const stat = await $.fs.stat(start).catch(() => undefined)
      if (stat && at >= stat.mtimeMs && at - stat.mtimeMs < RETRY_MS) return
      reader.retryAt = at + RETRY_MS
      const claim = await $.fs.write(start, String(at), { ifVersion: stat?.version ?? 0 })
      if (!claim.isSet) return
      reader.token = (await $.process.open({ argv: readerArgs(dir) })).token
    }
    const token = reader.token
    const snapshot = await sample(text => request($, reader, token, text))
    if (token !== reader.token) return
    await $.fs.write(path + '.tmp', JSON.stringify(snapshot))
    await $.fs.rename(path + '.tmp', path)
    return snapshot
  } catch {
    await stopReader($, reader)
    reader.retryAt = (await $.clock.now()) + RETRY_MS
  }
}
