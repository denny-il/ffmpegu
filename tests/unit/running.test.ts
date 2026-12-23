import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Ref,
  Scope,
  Stream
} from "effect"
import {
  Command,
  CommandError,
  ExitError,
  FFmpeg,
  Input,
  Output,
  OutputError,
  type Progress,
  SpawnError
} from "../../src/index.ts"
import {
  type FakeSpawnerOptions,
  makeFakeSpawner,
  platformError
} from "./fake-spawner.ts"

const setup = Effect.fnUntraced(function* (fake?: FakeSpawnerOptions) {
  const spawner = yield* makeFakeSpawner(fake)
  const layer = FFmpeg.layer().pipe(Layer.provide(spawner.layer))
  return { layer, next: spawner.next }
})

/** Runs a scoped program against the layer in a fiber of its own. */
const fork = <A, E>(
  layer: Layer.Layer<FFmpeg>,
  program: Effect.Effect<A, E, FFmpeg | Scope.Scope>
) => Effect.forkChild(Effect.scoped(program).pipe(Effect.provide(layer)))

const bytes = (...values: Array<number>) => new Uint8Array(values)
const flat = (chunks: Iterable<Uint8Array>) =>
  [...chunks].flatMap((chunk) => [...chunk])

/** Reasons of a failed exit, interruptions left out. */
const reasons = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit)
    ? []
    : exit.cause.reasons.filter((reason) => !Cause.isInterruptReason(reason))

const failure = (exit: Exit.Exit<unknown, unknown>) => {
  const all = reasons(exit)
  assert.strictEqual(all.length, 1)
  return all[0]?._tag === "Fail" ? all[0].error : undefined
}

const ogg = Output.toStream({ f: "ogg" })
const mp3 = Output.toStream({ f: "mp3" })
const toFile = Command.make({
  inputs: [Input.fromFile("in.mp4")],
  outputs: [Output.toFile("out.mp4")]
})
const twoReads = Command.make({
  inputs: [Input.fromFile("in.mp4")],
  outputs: [ogg, mp3]
})

describe("FFmpeg.start", () => {
  it.effect("returns once ffmpeg runs; result waits for the exit", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const started = yield* Deferred.make<void>()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(toFile)
          yield* Deferred.succeed(started, undefined)
          return yield* running.result
        })
      )
      const process = yield* next
      yield* Deferred.await(started)
      assert.isFalse(yield* process.released)
      yield* process.emit(2, "done")
      yield* process.exit(0)
      const result = yield* Fiber.join(fiber)
      assert.deepStrictEqual(result.args, [
        "-nostdin",
        "-progress",
        "pipe:3",
        "-nostats",
        "-i",
        "in.mp4",
        "out.mp4"
      ])
      assert.strictEqual(result.stderr, "done")
    })
  )

  it.effect("fails with a spawn failure", () =>
    Effect.gen(function* () {
      const { layer } = yield* setup({ spawnError: platformError("spawn") })
      const exit = yield* Effect.scoped(FFmpeg.start(toFile)).pipe(
        Effect.provide(layer),
        Effect.exit
      )
      assert.instanceOf(failure(exit), SpawnError)
    })
  )

  it.effect("reads caller-read outputs next to function and file outputs", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const consumed = yield* Ref.make<Array<number>>([])
      const command = Command.make({
        inputs: [Input.fromFile("in.mp4")],
        outputs: [
          ogg,
          Output.toStream((stream) =>
            Stream.runForEach(stream, (chunk) =>
              Ref.update(consumed, (all) => [...all, ...chunk])
            )
          ),
          Output.toFile("copy.mp4"),
          mp3
        ]
      })
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(command)
          return yield* Effect.all(
            [
              Stream.runCollect(running.read(ogg)),
              Stream.runCollect(running.read(mp3)),
              running.result
            ],
            { concurrency: "unbounded" }
          )
        })
      )
      const process = yield* next
      assert.deepStrictEqual(process.args.slice(6), [
        "-f",
        "ogg",
        "pipe:4",
        "pipe:5",
        "copy.mp4",
        "-f",
        "mp3",
        "pipe:6"
      ])
      // Interleaved: neither output is read to its end before the other.
      for (let i = 1; i <= 5; i++) {
        yield* process.emit(6, bytes(10 + i))
        yield* process.emit(4, bytes(i))
        yield* process.emit(5, bytes(20 + i))
      }
      yield* process.endOutput(4)
      yield* Effect.yieldNow
      // The end of the descriptor alone does not end the reader.
      assert.isUndefined(fiber.pollUnsafe())
      yield* process.exit(0)

      const [oggChunks, mp3Chunks] = yield* Fiber.join(fiber)
      assert.deepStrictEqual(flat(oggChunks), [1, 2, 3, 4, 5])
      assert.deepStrictEqual(flat(mp3Chunks), [11, 12, 13, 14, 15])
      assert.deepStrictEqual(yield* Ref.get(consumed), [21, 22, 23, 24, 25])
    })
  )

  it.live("result waits for every reader to reach the end", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const resulted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(twoReads)
          yield* Effect.forkChild(
            Effect.andThen(
              running.result,
              Deferred.succeed(resulted, undefined)
            )
          )
          return yield* Effect.all(
            [
              Stream.runDrain(running.read(ogg)),
              Effect.andThen(
                Deferred.await(release),
                Stream.runCollect(running.read(mp3))
              )
            ],
            { concurrency: "unbounded" }
          )
        })
      )
      const process = yield* next
      yield* process.emit(5, bytes(1))
      yield* process.exit(0)
      // ffmpeg is done, but the last chunk of mp3 has not been taken yet.
      yield* Effect.sleep("50 millis")
      assert.isFalse(yield* Deferred.isDone(resulted))

      yield* Deferred.succeed(release, undefined)
      const [, mp3Chunks] = yield* Fiber.join(fiber)
      assert.deepStrictEqual(flat(mp3Chunks), [1])
      assert.isTrue(yield* Deferred.isDone(resulted))
    })
  )

  it.effect("fails every reader and result with the run's failure", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const received = yield* Ref.make<Array<number>>([])
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(twoReads)
          const read = (output: typeof ogg) =>
            running.read(output).pipe(
              Stream.runForEach((chunk) =>
                Ref.update(received, (all) => [...all, ...chunk])
              ),
              Effect.exit
            )
          return yield* Effect.all(
            [read(ogg), read(mp3), Effect.exit(running.result)],
            { concurrency: "unbounded" }
          )
        })
      )
      const process = yield* next
      yield* process.emit(4, bytes(1))
      yield* Ref.get(received).pipe(
        Effect.repeat({ until: (all) => all.length === 1 })
      )
      yield* process.emit(2, "boom")
      yield* process.exit(1)

      // No defect when the scope closed: every failure was delivered.
      const [oggExit, mp3Exit, resultExit] = yield* Fiber.join(fiber)
      const error = failure(resultExit)
      assert.instanceOf(error, ExitError)
      assert.strictEqual(error.stderr, "boom")
      assert.strictEqual(failure(oggExit), error)
      assert.strictEqual(failure(mp3Exit), error)
      assert.deepStrictEqual(yield* Ref.get(received), [1])
    })
  )

  it.effect("a reader stopping early fails the run and terminates ffmpeg", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const finalized = yield* Ref.make(false)
      const command = Command.make({
        inputs: [
          Input.fromStream(
            Stream.never.pipe(Stream.ensuring(Ref.set(finalized, true)))
          )
        ],
        outputs: [ogg, mp3]
      })
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(command)
          return yield* Effect.all(
            [
              Stream.runCollect(Stream.take(running.read(ogg), 1)),
              Effect.exit(Stream.runDrain(running.read(mp3))),
              Effect.exit(running.result)
            ],
            { concurrency: "unbounded" }
          )
        })
      )
      const process = yield* next
      yield* process.emit(5, bytes(1), bytes(2))

      const [taken, mp3Exit, resultExit] = yield* Fiber.join(fiber)
      assert.deepStrictEqual(flat(taken), [1])
      const error = failure(resultExit)
      assert.instanceOf(error, OutputError)
      assert.strictEqual(error.reason._tag, "ReaderStoppedEarly")
      assert.strictEqual(error.reason.fd, 5)
      assert.strictEqual(failure(mp3Exit), error)
      assert.strictEqual((yield* process.kills).length, 1)
      assert.isTrue(yield* Ref.get(finalized))
    })
  )

  it.effect("a reader stopping early, outcome not awaited, is no defect", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const command = Command.make({
        inputs: [Input.fromFile("in.mp4")],
        outputs: [ogg]
      })
      const fiber = yield* fork(
        layer,
        Effect.flatMap(FFmpeg.start(command), (running) =>
          Stream.runCollect(Stream.take(running.read(ogg), 1))
        )
      )
      const process = yield* next
      yield* process.emit(4, bytes(1), bytes(2))
      assert.deepStrictEqual(flat(yield* Fiber.join(fiber)), [1])
      assert.strictEqual((yield* process.kills).length, 1)
    })
  )

  it.live(
    "a reader interrupted while waiting for the outcome fails the run",
    () =>
      Effect.gen(function* () {
        const { layer, next } = yield* setup()
        const drained = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const command = Command.make({
          inputs: [Input.fromFile("in.mp4")],
          outputs: [
            ogg,
            // Keeps the run going after ffmpeg exited and every byte was read.
            Output.toStream((stream) =>
              Stream.runDrain(stream).pipe(
                Effect.andThen(Deferred.succeed(drained, undefined)),
                Effect.andThen(Deferred.await(release))
              )
            )
          ]
        })
        const fiber = yield* fork(
          layer,
          Effect.gen(function* () {
            const running = yield* FFmpeg.start(command)
            const reader = yield* Effect.forkChild(
              Stream.runDrain(running.read(ogg))
            )
            const result = yield* Effect.forkChild(Effect.exit(running.result))
            yield* Deferred.await(drained)
            // The reader has taken its last chunk and waits for the outcome.
            yield* Effect.sleep("50 millis")
            yield* Fiber.interrupt(reader)
            yield* Deferred.succeed(release, undefined)
            return yield* Fiber.join(result)
          })
        )
        const process = yield* next
        yield* process.exit(0)

        const error = failure(yield* Fiber.join(fiber))
        assert.instanceOf(error, OutputError)
        assert.strictEqual(error.reason._tag, "ReaderStoppedEarly")
      })
  )

  it.effect("a consumer failing stops its reader, failing the run", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const consumerError = new Error("upload failed")
      const command = Command.make({
        inputs: [Input.fromFile("in.mp4")],
        outputs: [ogg]
      })
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(command)
          const upload = Stream.runForEach(running.read(ogg), () =>
            Effect.fail(consumerError)
          )
          return yield* Effect.all(
            [Effect.exit(upload), Effect.exit(running.result)],
            { concurrency: "unbounded" }
          )
        })
      )
      const process = yield* next
      yield* process.emit(4, bytes(1))
      const [uploadExit, resultExit] = yield* Fiber.join(fiber)
      assert.strictEqual(failure(uploadExit), consumerError)
      const error = failure(resultExit)
      assert.instanceOf(error, OutputError)
      assert.strictEqual(error.reason._tag, "ReaderStoppedEarly")
    })
  )

  it.effect("rejects a second read and a foreign output", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const command = Command.make({
        inputs: [Input.fromFile("in.mp4")],
        outputs: [ogg]
      })
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(command)
          const first = yield* Effect.forkChild(
            Stream.runCollect(running.read(ogg))
          )
          yield* Effect.yieldNow
          const second = yield* Effect.flip(Stream.runDrain(running.read(ogg)))
          const foreign = yield* Effect.flip(Stream.runDrain(running.read(mp3)))
          return {
            second,
            foreign,
            chunks: yield* Fiber.join(first),
            result: yield* running.result
          }
        })
      )
      const process = yield* next
      yield* process.emit(4, bytes(7))
      yield* process.exit(0)

      // The misuse fails only its own stream.
      const { second, foreign, chunks } = yield* Fiber.join(fiber)
      for (const error of [second, foreign]) {
        assert.instanceOf(error, CommandError)
        assert.strictEqual(error.reason._tag, "StreamOutput")
      }
      assert.deepStrictEqual(flat(chunks), [7])
    })
  )

  it.effect("the scope closing mid-run terminates ffmpeg", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const finalized = yield* Ref.make(false)
      const pulled = yield* Deferred.make<void>()
      const command = Command.make({
        inputs: [
          Input.fromStream(
            Stream.fromEffect(Deferred.succeed(pulled, undefined)).pipe(
              Stream.flatMap(() => Stream.never),
              Stream.ensuring(Ref.set(finalized, true))
            )
          )
        ],
        outputs: [ogg]
      })
      // Leaves the scope once the input runs, reading nothing.
      const fiber = yield* fork(
        layer,
        Effect.andThen(FFmpeg.start(command), Deferred.await(pulled))
      )
      const process = yield* next
      // An interrupted run reports nothing.
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(fiber)))
      assert.strictEqual((yield* process.kills).length, 1)
      assert.isTrue(yield* Ref.get(finalized))
      assert.isTrue(yield* process.released)
    })
  )

  it.effect(
    "a reader used after its scope closed sees the run interrupted",
    () =>
      Effect.gen(function* () {
        const { layer, next } = yield* setup()
        const command = Command.make({
          inputs: [Input.fromFile("in.mp4")],
          outputs: [ogg]
        })
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            Effect.map(FFmpeg.start(command), (running) => running.read(ogg))
          ).pipe(
            Effect.flatMap(Stream.runDrain),
            Effect.provide(layer),
            Effect.exit
          )
        )
        const process = yield* next
        const exit = yield* Fiber.join(fiber)
        assert.isTrue(
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        )
        assert.isTrue(yield* process.released)
      })
  )

  it.effect("a failure nobody observed is a defect when the scope closes", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const fiber = yield* fork(
        layer,
        Effect.flatMap(FFmpeg.start(toFile), (running) =>
          // Waits for the run to end without reading its outcome.
          Stream.runDrain(running.progress)
        )
      )
      const process = yield* next
      yield* process.exit(1)
      const all = reasons(yield* Fiber.await(fiber))
      assert.strictEqual(all.length, 1)
      assert.strictEqual(all[0]?._tag, "Die")
      assert.instanceOf(all[0]?._tag === "Die" && all[0].defect, ExitError)
    })
  )

  it.effect("a success nobody observed reports nothing", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const fiber = yield* fork(
        layer,
        Effect.flatMap(FFmpeg.start(toFile), (running) =>
          Stream.runDrain(running.progress)
        )
      )
      const process = yield* next
      yield* process.exit(0)
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(fiber)))
    })
  )

  it.effect("interrupted while starting stops the process", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup({ spawnGate: Effect.never })
      const scope = yield* Scope.make()
      const starting = yield* FFmpeg.start(toFile).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
        Effect.forkChild
      )
      const process = yield* next
      yield* Fiber.interrupt(starting)
      // The caller's scope is still open.
      assert.isTrue(yield* process.released)
      yield* Scope.close(scope, Exit.void)
    })
  )

  it.effect("leaves the caller's scope once its outcome was observed", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const scope = yield* Scope.make()
      const start = FFmpeg.start(toFile).pipe(
        Scope.provide(scope),
        Effect.provide(layer)
      )
      for (const code of [0, 1]) {
        const running = yield* start
        const process = yield* next
        assert.strictEqual(scope.state._tag, "Open")
        yield* process.exit(code)
        yield* Effect.exit(running.result)
        // Nothing of the run is registered in the scope anymore.
        assert.strictEqual(scope.state._tag, "Empty")
      }
      yield* Scope.close(scope, Exit.void)
    })
  )

  it.effect("result can be awaited several times", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(toFile)
          const first = yield* Effect.flip(running.result)
          const second = yield* Effect.flip(running.result)
          return [first, second] as const
        })
      )
      const process = yield* next
      yield* process.exit(1)
      const [first, second] = yield* Fiber.join(fiber)
      assert.instanceOf(first, ExitError)
      assert.strictEqual(first, second)
    })
  )
})

describe("running.progress", () => {
  const frames = (updates: ReadonlyArray<Progress>) =>
    updates.map((progress) => progress.frame)

  it.effect("ends with the run, on success and on failure", () =>
    Effect.gen(function* () {
      for (const code of [0, 1]) {
        const { layer, next } = yield* setup()
        const seen = yield* Deferred.make<void>()
        const fiber = yield* fork(
          layer,
          Effect.gen(function* () {
            const running = yield* FFmpeg.start(toFile)
            const updates = yield* running.progress.pipe(
              Stream.tap(() => Deferred.succeed(seen, undefined)),
              Stream.runCollect
            )
            yield* Effect.exit(running.result)
            return updates
          })
        )
        const process = yield* next
        yield* process.emit(3, "frame=1\nprogress=continue\n")
        yield* Deferred.await(seen)
        // A failed exit stops reading progress at once; a successful one
        // delivers the rest.
        if (code === 0) yield* process.emit(3, "frame=2\nprogress=end\n")
        yield* process.exit(code)
        const updates = yield* Fiber.join(fiber)
        assert.deepStrictEqual(frames(updates), code === 0 ? [1, 2] : [1])
      }
    })
  )

  it.effect("coalesces updates for a slow reader, keeping the last", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const firstSeen = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(toFile)
          const [updates] = yield* Effect.all(
            [
              running.progress.pipe(
                Stream.tap(() =>
                  Deferred.succeed(firstSeen, undefined).pipe(
                    Effect.andThen(Deferred.await(release))
                  )
                ),
                Stream.runCollect
              ),
              running.result
            ],
            { concurrency: "unbounded" }
          )
          return updates
        })
      )
      const process = yield* next
      yield* process.emit(3, "frame=1\nprogress=continue\n")
      yield* Deferred.await(firstSeen)
      // The reader is blocked; ffmpeg keeps running and finishes.
      for (let frame = 2; frame <= 50; frame++) {
        yield* process.emit(3, `frame=${frame}\nprogress=continue\n`)
      }
      yield* process.emit(3, "frame=51\nprogress=end\n")
      yield* process.exit(0)
      yield* process.released.pipe(Effect.repeat({ until: (done) => done }))

      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(frames(yield* Fiber.join(fiber)), [1, 51])
    })
  )

  it.effect("a reader starting late starts with the latest update", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const published = yield* Deferred.make<void>()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(toFile)
          // An early reader tells when the second update was published.
          yield* Effect.forkChild(
            running.progress.pipe(
              Stream.filter((progress) => progress.frame === 2),
              Stream.runForEach(() => Deferred.succeed(published, undefined))
            )
          )
          yield* Deferred.await(published)
          const [updates] = yield* Effect.all(
            [Stream.runCollect(running.progress), running.result],
            { concurrency: "unbounded" }
          )
          return updates
        })
      )
      const process = yield* next
      yield* process.emit(3, "frame=1\nprogress=continue\n")
      yield* process.emit(3, "frame=2\nprogress=continue\n")
      yield* Deferred.await(published)
      yield* Effect.yieldNow
      yield* process.emit(3, "frame=3\nprogress=end\n")
      yield* process.exit(0)
      assert.deepStrictEqual(frames(yield* Fiber.join(fiber)), [2, 3])
    })
  )

  it.effect("is empty with progress turned off, which keeps the argv", () =>
    Effect.gen(function* () {
      const { layer, next } = yield* setup()
      const fiber = yield* fork(
        layer,
        Effect.gen(function* () {
          const running = yield* FFmpeg.start(toFile, { progress: false })
          const [updates] = yield* Effect.all(
            [Stream.runCollect(running.progress), running.result],
            { concurrency: "unbounded" }
          )
          return updates
        })
      )
      const process = yield* next
      assert.deepStrictEqual(process.args, [
        "-nostdin",
        "-i",
        "in.mp4",
        "out.mp4"
      ])
      assert.deepStrictEqual(process.command.options.additionalFds, {})
      yield* process.exit(0)
      assert.deepStrictEqual(yield* Fiber.join(fiber), [])
    })
  )
})
