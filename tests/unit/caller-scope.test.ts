import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer, Scope, Sink, Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "../../src/index.ts"
import { makeFakeSpawner } from "./fake-spawner.ts"

describe("resources callers acquire into their scope", () => {
  for (const runner of ["run", "start", "stream"] as const) {
    it.effect(`outlive the run and close with it (${runner})`, () =>
      Effect.gen(function* () {
        const spawner = yield* makeFakeSpawner()
        const layer = FFmpeg.layer().pipe(Layer.provide(spawner.layer))
        const scope = yield* Scope.make()
        const acquired: Array<string> = []
        const released: Array<string> = []
        const acquire = (name: string) =>
          Effect.acquireRelease(
            Effect.sync(() => acquired.push(name)),
            () => Effect.sync(() => released.push(name))
          )

        const read = Output.toStream({ f: "ogg" })
        const command = Command.make({
          inputs: [
            Input.fromStream(
              Stream.fromEffect(
                Effect.as(acquire("input"), new Uint8Array([1]))
              )
            )
          ],
          outputs: [
            Output.toSink(Sink.forEach(() => acquire("sink"))),
            Output.toStream((bytes) =>
              Stream.runForEach(bytes, () => acquire("function"))
            )
          ]
        })
        const options = { onProgress: () => acquire("progress") }
        const execution = {
          run: () => FFmpeg.run(command, options),
          start: () =>
            Effect.flatMap(FFmpeg.start(command), (running) => running.result),
          stream: () =>
            Stream.runDrain(
              FFmpeg.stream(command.withOutput(read), read, options)
            )
        }[runner]()
        const fiber = yield* Effect.asVoid(execution).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
          Effect.forkChild
        )
        const process = yield* spawner.next
        yield* process.awaitWrite(4)
        yield* process.emit(5, "a")
        yield* process.emit(6, "b")
        yield* process.emit(3, "progress=end\n")
        yield* process.exit(0)
        yield* Fiber.join(fiber)

        const expected = [
          "function",
          "input",
          // `start` reports progress through its handle, not a callback.
          ...(runner === "start" ? [] : ["progress"]),
          "sink"
        ]
        assert.isTrue(yield* process.released)
        assert.deepStrictEqual(acquired.toSorted(), expected)
        assert.deepStrictEqual(released, [])

        yield* Scope.close(scope, Exit.void)
        assert.deepStrictEqual(released.toSorted(), expected)
      })
    )
  }
})
