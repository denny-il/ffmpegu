import type * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Channel from "effect/Channel"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import { OutputError, PipeError } from "../errors.ts"
import type { CompiledInputStream } from "./command.ts"
import {
  failureReasons,
  isClosedByReader,
  settle,
  uniqueReasons
} from "./process.ts"

/**
 * Writes a caller stream into an input descriptor. The producer fiber runs the
 * caller's stream and the consumer fiber owns the descriptor, which keeps
 * caller errors apart from pipe errors. The producer is stopped by plain
 * interruption: `Stream.interruptWhen` would drop defects of the source's
 * finalizers.
 *
 * Batches are handed over without copying, so a source must not reuse a buffer
 * it emitted.
 */
export const feedInput = (
  handle: ChildProcessHandle,
  { fd, source }: CompiledInputStream<unknown, unknown>,
  close: Deferred.Deferred<void>,
  taskFailed: Deferred.Deferred<never, PipeError | OutputError>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const queue = yield* Queue.bounded<
        Arr.NonEmptyReadonlyArray<Uint8Array>,
        Cause.Done
      >(1)
      // Started immediately, so that the source owns its resources before the
      // feeder can be stopped.
      const producer = yield* Effect.forkChild(
        Effect.interruptible(
          Stream.runForEachArray(source, (batch) =>
            Queue.offer(queue, batch)
          ).pipe(Effect.andThen(Queue.end(queue)))
        ),
        { startImmediately: true }
      )
      const consumerReasons = (exit: Exit.Exit<unknown, unknown>) =>
        failureReasons(exit).filter(
          (reason) =>
            !(reason._tag === "Fail" && reason.error instanceof InputClosed)
        )
      const consumer = yield* Effect.forkChild(
        Effect.interruptible(
          Stream.run(
            Stream.fromChannel(Channel.fromQueue(queue)),
            handle.getInputFd(fd).pipe(
              Sink.catchCause((cause) =>
                Effect.failCause(
                  Cause.map(cause, (error) =>
                    isClosedByReader(error)
                      ? new InputClosed()
                      : new PipeError({
                          fd,
                          direction: "input",
                          cause: error
                        })
                  )
                )
              )
            )
          ).pipe(
            // Reported here and not by the feeder, which first waits for the
            // source's finalizers; those may need the supervisor to stop
            // another task.
            Effect.onExit((exit) => {
              const reasons = consumerReasons(exit)
              return reasons.length === 0
                ? Effect.void
                : Deferred.failCause(
                    taskFailed,
                    // Caller errors never pass through the consumer.
                    Cause.fromReasons(reasons) as Cause.Cause<PipeError>
                  )
            })
          )
        )
      )
      const done = (
        first: ReadonlyArray<Cause.Reason<unknown>>,
        producerExit: Exit.Exit<unknown, unknown>,
        consumerExit: Exit.Exit<unknown, unknown>
      ) => {
        const reasons = uniqueReasons([
          ...first,
          ...failureReasons(producerExit),
          ...consumerReasons(consumerExit)
        ])
        return reasons.length === 0
          ? Effect.void
          : Effect.failCause(Cause.fromReasons(reasons))
      }

      const producerFailed = Fiber.await(producer).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) ? Effect.never : Effect.succeed(exit)
        )
      )
      const waited = yield* Effect.exit(
        restore(
          Effect.raceFirst(
            Fiber.await(consumer).pipe(Effect.as("written" as const)),
            Effect.raceFirst(
              producerFailed.pipe(Effect.as("failed" as const)),
              Deferred.await(close).pipe(Effect.as("closed" as const))
            )
          )
        )
      )

      if (Exit.isFailure(waited)) {
        return yield* done(
          waited.cause.reasons,
          yield* settle(producer),
          yield* settle(consumer)
        )
      }
      switch (waited.value) {
        case "written":
          return yield* done(
            [],
            yield* settle(producer),
            yield* Fiber.await(consumer)
          )
        case "failed": {
          const producerExit = yield* Fiber.await(producer)
          const selfInterrupted =
            Exit.isFailure(producerExit) &&
            Cause.hasInterruptsOnly(producerExit.cause)
          // Told before the descriptor is released: ffmpeg may then fail on the
          // cut input, and its exit would hide the interruption.
          if (selfInterrupted) {
            yield* Deferred.failCause(
              taskFailed,
              producerExit.cause as Cause.Cause<never>
            )
          }
          const consumerExit = yield* settle(consumer)
          return yield* done(
            Exit.isFailure(producerExit) ? producerExit.cause.reasons : [],
            producerExit,
            consumerExit
          )
        }
        case "closed": {
          const producerExit = yield* settle(producer)
          yield* Queue.end(queue)
          const waitedConsumer = yield* Effect.exit(
            restore(Fiber.await(consumer))
          )
          return yield* done(
            Exit.isFailure(waitedConsumer) ? waitedConsumer.cause.reasons : [],
            producerExit,
            yield* settle(consumer)
          )
        }
      }
    })
  )

class InputClosed {}
