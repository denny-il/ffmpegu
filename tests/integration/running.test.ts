// FFmpeg.start against real ffmpeg. Codecs are ffmpeg's built-in ones (FLAC
// in Ogg, PCM in WAV) so that any build can run them.
import { describe, expect, it } from "@effect/vitest"
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  type Scope,
  Stream
} from "effect"
import {
  Command,
  ExitError,
  FFmpeg,
  FFprobe,
  Input,
  Options,
  Output,
  OutputError,
  type Progress
} from "../../src/index.ts"
import { MediaLive } from "../helpers/platform.ts"

const tone = (seconds: number) =>
  Input.fromFile(
    `sine=sample_rate=8000:duration=${seconds}`,
    Options.format("lavfi")
  )
const magic = (chunks: ReadonlyArray<Uint8Array>) =>
  new TextDecoder().decode(chunks[0]?.subarray(0, 4))
const total = (chunks: ReadonlyArray<Uint8Array>) =>
  chunks.reduce((n, chunk) => n + chunk.length, 0)

const live = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FFmpeg
    | FFprobe
    | FileSystem.FileSystem
    | Scope.Scope
    | Layer.Success<typeof MediaLive>
  >
) =>
  Effect.scoped(effect).pipe(
    Effect.provide(MediaLive),
    Effect.timeout("20 seconds")
  )

describe("FFmpeg.start", () => {
  it.live(
    "reads two outputs concurrently next to a function and a file output",
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped()
          const copy = `${dir}/copy.wav`
          const ogg = Output.toStream({ f: "ogg", "c:a": "flac" })
          const wav = Output.toStream({ f: "wav" })
          let consumed = 0
          const command = Command.make({
            inputs: [tone(2)],
            outputs: [
              ogg,
              wav,
              Output.toStream(
                (stream) =>
                  Stream.runForEach(stream, (chunk) =>
                    Effect.sync(() => {
                      consumed += chunk.length
                    })
                  ),
                { f: "s16le" }
              ),
              Output.toFile(copy)
            ]
          })

          const running = yield* FFmpeg.start(command)
          const [oggChunks, wavChunks, progress, result] = yield* Effect.all(
            [
              Stream.runCollect(running.read(ogg)),
              Stream.runCollect(running.read(wav)),
              Stream.runCollect(running.progress),
              running.result
            ],
            { concurrency: "unbounded" }
          )

          expect(magic(oggChunks)).toBe("OggS")
          expect(magic(wavChunks)).toBe("RIFF")
          // 2 s of 8 kHz 16-bit mono PCM, plus the WAV header.
          expect(total(wavChunks)).toBeGreaterThan(32_000)
          expect(consumed).toBe(32_000)
          expect(progress.at(-1)?.progress).toBe("end")
          expect(result.args).toContain("-progress")
          const probed = yield* FFprobe.probe(copy)
          expect(probed.streams[0]?.codec_type).toBe("audio")
        })
      )
  )

  it.live("delivers one failure to every reader and to result", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        const ogg = Output.toStream({ f: "ogg" })
        const wav = Output.toStream({ f: "wav" })
        const running = yield* FFmpeg.start(
          Command.make({
            inputs: [Input.fromFile(`${dir}/missing.wav`)],
            outputs: [ogg, wav]
          })
        )
        // progress ends with the run, whatever its outcome.
        const [oggExit, wavExit, resultExit] = yield* Effect.all(
          [
            Effect.exit(Stream.runDrain(running.read(ogg))),
            Effect.exit(Stream.runDrain(running.read(wav))),
            Effect.exit(running.result),
            Stream.runDrain(running.progress)
          ],
          { concurrency: "unbounded" }
        )
        const error = Exit.isFailure(resultExit)
          ? Cause.squash(resultExit.cause)
          : undefined
        expect(error).toBeInstanceOf(ExitError)
        for (const exit of [oggExit, wavExit]) {
          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error)
        }
      })
    )
  )

  it.live(
    "a reader stopping early fails the run and stops ffmpeg promptly",
    () =>
      live(
        Effect.gen(function* () {
          const pcm = Output.toStream({ f: "s16le" })
          const wav = Output.toStream({ f: "wav" })
          const running = yield* FFmpeg.start(
            Command.make({ inputs: [tone(600)], outputs: [pcm, wav] })
          )
          const started = performance.now()
          const [taken, wavExit, resultExit] = yield* Effect.all(
            [
              Stream.runCollect(Stream.take(running.read(pcm), 3)),
              Effect.exit(Stream.runDrain(running.read(wav))),
              Effect.exit(running.result)
            ],
            { concurrency: "unbounded" }
          )
          // Well below the 5 s SIGKILL escalation.
          expect(performance.now() - started).toBeLessThan(3_000)
          expect(taken.length).toBe(3)
          const error = Exit.isFailure(resultExit)
            ? Cause.squash(resultExit.cause)
            : undefined
          expect(error).toBeInstanceOf(OutputError)
          expect(error instanceof OutputError && error.reason._tag).toBe(
            "ReaderStoppedEarly"
          )
          expect(Exit.isFailure(wavExit) && Cause.squash(wavExit.cause)).toBe(
            error
          )
        })
      )
  )

  it.live("closing the scope mid-run stops ffmpeg promptly, quietly", () =>
    live(
      Effect.gen(function* () {
        const pcm = Output.toStream({ f: "s16le" })
        const started = performance.now()
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const running = yield* FFmpeg.start(
                Command.make({ inputs: [tone(600)], outputs: [pcm] })
              )
              // Reads some of the output, then leaves the scope with the
              // reader and ffmpeg still running.
              yield* Effect.forkScoped(Stream.runDrain(running.read(pcm)))
              yield* Stream.runHead(running.progress)
            })
          )
        )
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(performance.now() - started).toBeLessThan(3_000)
      })
    )
  )

  it.live("progress can be read next to an output, as a stream", () =>
    live(
      Effect.gen(function* () {
        const ogg = Output.toStream({ f: "ogg", "c:a": "flac" })
        const updates: Array<Progress> = []
        const running = yield* FFmpeg.start(
          Command.make({ inputs: [tone(1)], outputs: [ogg] })
        )
        const chunks = yield* Stream.merge(
          running.read(ogg),
          Stream.drain(
            Stream.mapEffect(running.progress, (progress) =>
              Effect.sync(() => updates.push(progress))
            )
          )
        ).pipe(Stream.runCollect)
        expect(magic(chunks)).toBe("OggS")
        expect(updates.at(-1)?.progress).toBe("end")
      })
    )
  )
})
