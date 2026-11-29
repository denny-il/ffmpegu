import { assert, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Layer, Sink, Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "../../src/index.ts"
import { makeFakeSpawner } from "./fake-spawner.ts"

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
