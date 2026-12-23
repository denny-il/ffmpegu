import { assert, it } from "@effect/vitest"
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Sink,
  Stream
} from "effect"
import { Command, FFmpeg, Input, Output, PipeError } from "../../src/index.ts"
import { makeFakeSpawner, platformError } from "./fake-spawner.ts"

// Sinks no longer end by themselves when ffmpeg fails, so the run stops the
// inputs and the sinks together.
it.live(
  "settles a failed exit while an input finalizer waits for a sink's release",
  () =>
    Effect.gen(function* () {
      const inputStopping = yield* Deferred.make<void>()
      const outputReleased = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const spawner = yield* makeFakeSpawner()
      const command = Command.make({
        inputs: [
          Input.fromStream(
            Stream.never.pipe(
              Stream.ensuring(
                Deferred.succeed(inputStopping, undefined).pipe(
                  Effect.andThen(Deferred.await(outputReleased))
                )
              )
            )
          )
        ],
        outputs: [
          Output.toSink(
            Sink.forEach(() => Deferred.succeed(started, undefined)).pipe(
              Sink.ensuring(Deferred.succeed(outputReleased, undefined))
            )
          )
        ]
      })
      const runner = yield* Effect.forkChild(
        FFmpeg.run(command).pipe(
          Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
        )
      )
      const process = yield* spawner.next
      yield* process.emit(5, new Uint8Array([1]))
      yield* Deferred.await(started)
      yield* process.exit(1)
      yield* Deferred.await(inputStopping)
      yield* Effect.sleep("50 millis")
      const released = yield* Deferred.isDone(outputReleased)
      // Unblocks the input finalizer should the run not release the sink.
      yield* Deferred.succeed(outputReleased, undefined)
      assert.isTrue(Exit.isFailure(yield* Fiber.await(runner)))
      assert.isTrue(released)
    })
)

it.live("a failing input stops the sink its sibling needs for cleanup", () =>
  Effect.gen(function* () {
    const spawner = yield* makeFakeSpawner()
    const sinkStarted = yield* Deferred.make<void>()
    const sinkReleased = yield* Deferred.make<void>()
    const failure = new Error("source failed")
    const command = Command.make({
      inputs: [
        Input.fromStream(
          Stream.make(new Uint8Array([1])).pipe(
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.await(sinkReleased))
          )
        ),
        Input.fromStream(
          Stream.fromEffect(
            Deferred.await(sinkStarted).pipe(
              Effect.andThen(Effect.fail(failure))
            )
          )
        )
      ],
      outputs: [
        Output.toSink(
          Sink.forEach(() => Deferred.succeed(sinkStarted, undefined)).pipe(
            Sink.ensuring(Deferred.succeed(sinkReleased, undefined))
          )
        )
      ]
    })
    const runner = yield* Effect.forkChild(
      FFmpeg.run(command).pipe(
        Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
      )
    )
    const process = yield* spawner.next
    yield* process.awaitWrite(4)
    yield* process.emit(6, "start")
    // Time out only the observer. Release the blocked finalizer on regression
    // so the test can still tear down the runner.
    const exit = yield* Fiber.await(runner).pipe(
      Effect.timeout("1 second"),
      Effect.onError(() => Deferred.succeed(sinkReleased, undefined))
    )
    assert.strictEqual(Result.getOrThrow(Exit.findError(exit)), failure)
    assert.strictEqual((yield* process.kills).length, 1)
    assert.isTrue(yield* process.released)
  })
)

for (const source of [
  "sink",
  "output function",
  "progress callback"
] as const) {
  it.live(
    `a failing ${source} stops the input another output needs for cleanup`,
    () =>
      Effect.gen(function* () {
        const spawner = yield* makeFakeSpawner()
        const inputReleased = yield* Deferred.make<void>()
        const busy = yield* Deferred.make<void>()
        const failure = new Error(source)
        const waiting = Output.toStream((bytes) =>
          Stream.runForEach(bytes, () =>
            Deferred.succeed(busy, undefined)
          ).pipe(Effect.ensuring(Deferred.await(inputReleased)))
        )
        const fail = () => Effect.fail(failure)
        const command = Command.make({
          inputs: [
            Input.fromStream(
              Stream.make(new Uint8Array([1])).pipe(
                Stream.concat(Stream.never),
                Stream.ensuring(Deferred.succeed(inputReleased, undefined))
              )
            )
          ],
          outputs:
            source === "progress callback"
              ? [waiting]
              : [
                  waiting,
                  source === "sink"
                    ? Output.toSink(Sink.forEach(fail))
                    : Output.toStream((bytes) => Stream.runForEach(bytes, fail))
                ]
        })
        const runner = yield* Effect.forkChild(
          FFmpeg.run(
            command,
            source === "progress callback" ? { onProgress: fail } : {}
          ).pipe(
            Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
          )
        )
        const process = yield* spawner.next
        yield* process.awaitWrite(4)
        yield* process.emit(5, "start")
        yield* Deferred.await(busy)
        if (source === "progress callback")
          yield* process.emit(3, "progress=continue\n")
        else yield* process.emit(6, "fail")
        const exit = yield* Fiber.await(runner).pipe(
          Effect.timeout("1 second"),
          Effect.onError(() => Deferred.succeed(inputReleased, undefined))
        )
        assert.strictEqual(Result.getOrThrow(Exit.findError(exit)), failure)
        assert.strictEqual((yield* process.kills).length, 1)
        assert.isTrue(yield* process.released)
      })
  )
}

it.effect(
  "keeps a sink failure typed alongside another sink's cleanup defect",
  () =>
    Effect.gen(function* () {
      const spawner = yield* makeFakeSpawner()
      const busy = yield* Deferred.make<void>()
      const failure = new Error("write failed")
      const defect = new Error("release failed")
      const command = Command.make({
        outputs: [
          Output.toSink(
            Sink.forEach(() => Deferred.succeed(busy, undefined)).pipe(
              Sink.ensuring(Effect.die(defect))
            )
          ),
          Output.toSink(Sink.forEach(() => Effect.fail(failure)))
        ]
      })
      const runner = yield* Effect.forkChild(
        FFmpeg.run(command).pipe(
          Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
        )
      )
      const process = yield* spawner.next
      yield* process.emit(4, "start")
      yield* Deferred.await(busy)
      yield* process.emit(5, "fail")
      const exit = yield* Fiber.await(runner)
      assert.strictEqual(Result.getOrThrow(Exit.findError(exit)), failure)
      assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect)
    })
)

it.live(
  "keeps supervising outputs while inputs close after exit code zero",
  () =>
    Effect.gen(function* () {
      const spawner = yield* makeFakeSpawner()
      const stopping = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const busy = yield* Deferred.make<void>()
      const failure = new Error("late write failed")
      const command = Command.make({
        inputs: [
          Input.fromStream(
            Stream.never.pipe(
              Stream.ensuring(
                Deferred.succeed(stopping, undefined).pipe(
                  Effect.andThen(Deferred.await(released))
                )
              )
            )
          )
        ],
        outputs: [
          Output.toSink(
            Sink.forEach(() =>
              Deferred.succeed(busy, undefined).pipe(
                Effect.andThen(Effect.never)
              )
            ).pipe(Sink.ensuring(Deferred.succeed(released, undefined)))
          ),
          Output.toSink(
            Sink.forEach(() =>
              Deferred.await(stopping).pipe(
                Effect.andThen(Effect.fail(failure))
              )
            )
          )
        ]
      })
      const runner = yield* Effect.forkChild(
        FFmpeg.run(command).pipe(
          Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
        )
      )
      const process = yield* spawner.next
      yield* process.emit(5, "start")
      yield* Deferred.await(busy)
      yield* process.emit(6, "fail after exit")
      yield* process.exit(0)
      const exit = yield* Fiber.await(runner).pipe(
        Effect.timeout("1 second"),
        Effect.onError(() => Deferred.succeed(released, undefined))
      )
      assert.strictEqual(Result.getOrThrow(Exit.findError(exit)), failure)
      assert.deepStrictEqual(yield* process.kills, [])
      assert.isTrue(yield* process.released)
    })
)

for (const broken of ["sink", "output function", "input"] as const) {
  it.live(
    `a broken ${broken} pipe stops the task its own cleanup waits for`,
    () =>
      Effect.gen(function* () {
        const spawner = yield* makeFakeSpawner()
        const busy = yield* Deferred.make<void>()
        const inputReleased = yield* Deferred.make<void>()
        const outputReleased = yield* Deferred.make<void>()
        const more = yield* Deferred.make<void>()
        // The task with the broken pipe waits for the other one's release.
        const [inputCleanup, outputCleanup] =
          broken === "input"
            ? [
                Deferred.await(outputReleased),
                Deferred.succeed(outputReleased, undefined)
              ]
            : [
                Deferred.succeed(inputReleased, undefined),
                Deferred.await(inputReleased)
              ]
        const source = Stream.make(new Uint8Array([1])).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.as(Deferred.await(more), new Uint8Array([2]))
            )
          ),
          Stream.concat(Stream.never),
          Stream.ensuring(inputCleanup)
        )
        const markBusy = () => Deferred.succeed(busy, undefined)
        const output =
          broken === "output function"
            ? Output.toStream((bytes) =>
                Stream.runForEach(bytes, markBusy).pipe(
                  Effect.ensuring(outputCleanup)
                )
              )
            : Output.toSink(
                Sink.forEach(markBusy).pipe(Sink.ensuring(outputCleanup))
              )
        const runner = yield* Effect.forkChild(
          FFmpeg.run(
            Command.make({
              inputs: [Input.fromStream(source)],
              outputs: [output]
            })
          ).pipe(
            Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
          )
        )
        const process = yield* spawner.next
        yield* process.awaitWrite(4)
        yield* process.emit(5, "start")
        yield* Deferred.await(busy)
        if (broken === "input") {
          yield* process.closeInput(4, "EIO")
          yield* Deferred.succeed(more, undefined)
        } else yield* process.failOutput(5)
        const exit = yield* Fiber.await(runner).pipe(
          Effect.timeout("1 second"),
          Effect.onError(() =>
            Effect.all([
              Deferred.succeed(inputReleased, undefined),
              Deferred.succeed(outputReleased, undefined)
            ])
          )
        )
        const error = Result.getOrThrow(Exit.findError(exit))
        assert.instanceOf(error, PipeError)
        assert.strictEqual(error.fd, broken === "input" ? 4 : 5)
        assert.strictEqual((yield* process.kills).length, 1)
      })
  )
}

for (const kind of ["failing", "dying"] as const) {
  it.live(
    `an input pipe ${kind} after exit code zero stops the other tasks`,
    () =>
      Effect.gen(function* () {
        const defect = new Error("bug in the pipe")
        const writing = yield* Deferred.make<void>()
        const failWrite = yield* Deferred.make<void>()
        const stopping = yield* Deferred.make<void>()
        const busy = yield* Deferred.make<void>()
        const released = yield* Deferred.make<void>()
        const spawner = yield* makeFakeSpawner({
          inputSink: () =>
            Sink.forEach(() =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(failWrite)),
                Effect.andThen(
                  kind === "failing"
                    ? Effect.fail(platformError("write", "EIO"))
                    : Effect.die(defect)
                )
              )
            )
        })
        const command = Command.make({
          inputs: [
            Input.fromStream(
              Stream.make(new Uint8Array([1])).pipe(
                Stream.concat(Stream.never),
                Stream.ensuring(
                  Effect.andThen(
                    Deferred.succeed(stopping, undefined),
                    Deferred.await(released)
                  )
                )
              )
            )
          ],
          outputs: [
            Output.toSink(
              Sink.forEach(() =>
                Effect.andThen(Deferred.succeed(busy, undefined), Effect.never)
              ).pipe(Sink.ensuring(Deferred.succeed(released, undefined)))
            )
          ]
        })
        const runner = yield* Effect.forkChild(
          FFmpeg.run(command).pipe(
            Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer)))
          )
        )
        const process = yield* spawner.next
        yield* Deferred.await(writing)
        yield* process.emit(5, "start")
        yield* Deferred.await(busy)
        yield* process.exit(0)
        // The write fails while the source is already being stopped.
        yield* Deferred.await(stopping)
        yield* Deferred.succeed(failWrite, undefined)
        const exit = yield* Fiber.await(runner).pipe(
          Effect.timeout("1 second"),
          Effect.onError(() => Deferred.succeed(released, undefined))
        )
        if (kind === "failing") {
          assert.instanceOf(Result.getOrThrow(Exit.findError(exit)), PipeError)
        } else {
          assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect)
        }
      })
  )
}

it.live("a broken progress pipe stops the task a busy callback waits for", () =>
  Effect.gen(function* () {
    const spawner = yield* makeFakeSpawner()
    const busy = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const command = Command.make({
      inputs: [
        Input.fromStream(
          Stream.never.pipe(
            Stream.ensuring(Deferred.succeed(released, undefined))
          )
        )
      ],
      outputs: [Output.toFile("out.mp4")]
    })
    const runner = yield* Effect.forkChild(
      FFmpeg.run(command, {
        onProgress: () =>
          Deferred.succeed(busy, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.await(released))
          )
      }).pipe(Effect.provide(FFmpeg.layer().pipe(Layer.provide(spawner.layer))))
    )
    const process = yield* spawner.next
    yield* process.emit(3, "progress=continue\n")
    yield* Deferred.await(busy)
    yield* process.failOutput(3)
    const exit = yield* Fiber.await(runner).pipe(
      Effect.timeout("1 second"),
      Effect.onError(() => Deferred.succeed(released, undefined))
    )
    const error = Result.getOrThrow(Exit.findError(exit))
    assert.instanceOf(error, PipeError)
    assert.strictEqual(error.fd, 3)
  })
)
