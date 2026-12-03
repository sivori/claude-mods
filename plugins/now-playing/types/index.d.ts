export type PlayerState = 'playing' | 'paused'

export type Cover = {
  /** Absolute path of the cached PNG the terminal draws. */
  file: string
  width: number
  height: number
}

export type NowPlaying = {
  state: PlayerState
  /** Music.app's database id: stable per track, changes when the track does. */
  id: string
  name: string
  artist: string
  album: string
  /** Seconds. */
  duration: number
  /** Seconds into the track at `polledAt`; readers add the time since while playing. */
  position: number
  /** Epoch ms of the poll that read `position`. */
  polledAt: number
  /** Absent while the cover is being exported, or when the track has none. */
  cover?: Cover
  /** Two colors from the cover, 0xRRGGBB: the most vivid, and a contrasting one. */
  palette?: { low: number; high: number }
}

/** A small JPEG of the cover (base64), for the desktop app, which has no `Image`. */
export type Preview = { file: string; jpeg: string; width: number; height: number }

declare module 'claude-code' {
  interface PluginState {
    /** `null`: Music is closed or stopped. */
    'now-playing': { now: NowPlaying | null; preview: Preview | null }
  }
}
