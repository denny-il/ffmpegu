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

// Writes caller streams into ffmpeg's input descriptors.

/**
 * Write a caller stream into an input descriptor.
 *
 * The source and the descriptor run in separate fibers joined by a queue
 * holding one of the source's batches:
 * - the producer runs the caller stream into the queue; it is only ever
 *   stopped by plain fiber interruption, which keeps defects raised by the
 *   source's finalizers in its exit (`Stream.interruptWhen` would drop them);
 * - the consumer writes the queue into the library-owned sink, so only sink
 *   failures are classified and caller errors never pass through it. Ending
 *   the queue ends the descriptor, so a process blocked on reading sees EOF.
 *
 * Batches (the arrays of chunks a stream emits per pull) are handed over
 * whole: nothing is copied, and the sink writes a batch at once rather than
 * paying per-chunk Effect work. Backpressure is bounded in batches
 * accordingly: the source runs at most three of its batches ahead of the
 * descriptor (one being written, one queued, one waiting for room). A batch
 * is written after it is emitted, so until the run settles the source must
 * not mutate or reuse it; producers with reusable buffers copy before emitting.
 *
 * Closing stops the producer and ends the queue; the consumer then flushes
 * what was queued and ends the descriptor, which completes once the end is
 * flushed, the pipe breaks or ffmpeg has exited. The reader closing its end is
 * not an error by itself: the exit code decides the outcome. All waiting is
 * interruptible; collecting and combining the fibers' exits is not, so every
 * failure and cleanup defect is reported.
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
      // Started immediately so that a source is always running (and owns its
      // resources) by the time the feeder can be stopped.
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
            // Each queued batch is emitted as one array.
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
            // Told here, whatever the feeder waits for: it reports a failure
            // only once the source's finalizers are done, which may need the
            // supervisor to stop another task.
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
        // The feeder itself was interrupted (run cancelled, sibling failed).
        return yield* done(
          waited.cause.reasons,
          yield* settle(producer),
          yield* settle(consumer)
        )
      }
      switch (waited.value) {
        case "written":
          // Source ended and everything was written, or the descriptor
          // failed or was closed by the reader.
          return yield* done(
            [],
            yield* settle(producer),
            yield* Fiber.await(consumer)
          )
        case "failed": {
          // All reasons: a source interrupting itself interrupts the run.
          const producerExit = yield* Fiber.await(producer)
          const selfInterrupted =
            Exit.isFailure(producerExit) &&
            Cause.hasInterruptsOnly(producerExit.cause)
          // Releasing the descriptor can give ffmpeg EOF (the platform
          // destroys it when the consumer is interrupted). The supervisor is
          // told first: ffmpeg may fail on the cut input, and that exit would
          // be reported instead of the interruption (see `failureReasons`).
          if (selfInterrupted) {
            // Interruptions only, so no typed error.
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

/** Private marker; caller errors can never be instances of it. */
class InputClosed {}
