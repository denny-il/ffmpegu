import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import {
  Command,
  ExitError,
  FFmpeg,
  Input,
  Output,
  PipeError
} from "../../src/index.ts"
import { makeFakeSpawner } from "./fake-spawner.ts"

const setup = Effect.fnUntraced(function* () {
  const spawner = yield* makeFakeSpawner()
  const layer = FFmpeg.layer().pipe(Layer.provide(spawner.layer))
  const ffmpeg = yield* Effect.service(FFmpeg).pipe(Effect.provide(layer))
  return { ffmpeg, next: spawner.next }
})

interface Log {
  bytes: number
  exit: Exit.Exit<unknown, unknown> | undefined
  interrupted: boolean
}
const makeLog = (): Log => ({ bytes: 0, exit: undefined, interrupted: false })

/** A function output recording what it read and how it ended. */
const consumer =
  (log: Log, started?: Deferred.Deferred<void>) =>
  (bytes: Stream.Stream<Uint8Array>) =>
    bytes.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          log.bytes += chunk.length
        }).pipe(
          Effect.andThen(
            started ? Deferred.succeed(started, undefined) : Effect.void
          )
        )
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          log.interrupted = true
        })
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          log.exit = exit
        })
      )
    )
const make = (log: Log, started?: Deferred.Deferred<void>) =>
  Command.make({
    inputs: [Input.fromFile("in.mp4")],
    outputs: [Output.toStream(consumer(log, started), { f: "ogg" })]
  })

describe("function outputs", () => {
  it.effect("are interrupted when their pipe fails, which fails the run", () =>
    Effect.gen(function* () {
      const { ffmpeg, next } = yield* setup()
      const log = makeLog()
      const started = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(ffmpeg.run(make(log, started)))
      const process = yield* next
      yield* process.emit(4, "abc")
      yield* Deferred.await(started)
      yield* process.failOutput(4)

      const exit = yield* Fiber.await(fiber)
      const reasons = Exit.isFailure(exit) ? exit.cause.reasons : []
      assert.strictEqual(reasons.length, 1)
      assert.instanceOf(
        reasons[0]?._tag === "Fail" && reasons[0].error,
        PipeError
      )
      assert.strictEqual(log.bytes, 3)
      assert.isTrue(log.interrupted)
      // Interrupted, never ended: its stream did not see a clean end.
      assert.isTrue(
        log.exit !== undefined &&
          Exit.isFailure(log.exit) &&
          Exit.hasInterrupts(log.exit)
      )
      assert.isFalse(String(log.exit).includes("Done"))
    })
  )

  it.live("see the end of their output only after exit code 0", () =>
    Effect.gen(function* () {
      const { ffmpeg, next } = yield* setup()
      const log = makeLog()
      const fiber = yield* Effect.forkChild(ffmpeg.run(make(log)))
      const process = yield* next
      yield* process.emit(4, "abc")
      yield* process.endOutput(4)
      yield* Effect.sleep("50 millis")
      // The descriptor ended, but the exit code is not known yet.
      assert.isUndefined(log.exit)
      yield* process.exit(0)
      yield* Fiber.join(fiber)
      assert.isTrue(log.exit !== undefined && Exit.isSuccess(log.exit))
      assert.strictEqual(log.bytes, 3)
    })
  )

  it.live("are interrupted when ffmpeg exits with another code", () =>
    Effect.gen(function* () {
      const { ffmpeg, next } = yield* setup()
      const log = makeLog()
      const fiber = yield* Effect.forkChild(ffmpeg.run(make(log)))
      const process = yield* next
      yield* process.emit(4, "abc")
      yield* process.endOutput(4)
      yield* Effect.sleep("50 millis")
      yield* process.exit(1)
      const error = yield* Fiber.join(fiber).pipe(Effect.flip)
      assert.instanceOf(error, ExitError)
      assert.isTrue(log.interrupted)
    })
  )

  it.effect("run next to the output FFmpeg.stream reads", () =>
    Effect.gen(function* () {
      const { ffmpeg, next } = yield* setup()
      const log = makeLog()
      const mp3 = Output.toStream({ f: "mp3" })
      const command = Command.make({
        inputs: [Input.fromFile("in.mp4")],
        outputs: [Output.toStream(consumer(log), { f: "ogg" }), mp3]
      })
      const fiber = yield* Effect.forkChild(
        Stream.runCollect(ffmpeg.stream(command, mp3))
      )
      const process = yield* next
      yield* process.emit(4, "abc")
      yield* process.emit(5, "defgh")
      yield* process.exit(0)
      const chunks = yield* Fiber.join(fiber)
      assert.strictEqual(
        chunks.reduce((n, chunk) => n + chunk.length, 0),
        5
      )
      assert.isTrue(log.exit !== undefined && Exit.isSuccess(log.exit))
      assert.strictEqual(log.bytes, 3)
    })
  )
})
