import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import {
  OutputError,
  PipeError,
  SinkEndedEarly,
  StreamReadTwice
} from "../errors.ts"
import type { CompiledOutputStream } from "./command.ts"
import { mapStreamErrors } from "./process.ts"

// Reads ffmpeg's output descriptors into caller sinks, functions and readers.

/** A caller-read output: the queue behind its reader. */
export interface ReadTarget {
  readonly fd: number
  readonly queue: Queue.Queue<Uint8Array, Cause.Done>
  /** Completed by the reader once it has taken every chunk. */
  readonly ended: Deferred.Deferred<void>
}

export const makeTarget = (fd: number) =>
  Effect.all({
    fd: Effect.succeed(fd),
    queue: Queue.bounded<Uint8Array, Cause.Done>(1),
    ended: Deferred.make<void>()
  })

/**
 * Run an output descriptor's chunks, read by `forwardToSink`, into a caller
 * sink. A `Sink` may complete before its upstream ends (even within a chunk),
 * so completion is only accepted after the upstream reached its end marker.
 */
export const drainOutput = (
  { fd, sink }: CompiledOutputStream<unknown, unknown>,
  queue: Queue.Dequeue<Uint8Array, PipeError | Cause.Done>,
  succeeded: Deferred.Deferred<void>,
  taskFailed: Deferred.Deferred<never, PipeError | OutputError>
) =>
  Effect.gen(function* () {
    const ended = yield* Ref.make(false)
    const upstream = Stream.fromQueue(queue).pipe(
      Stream.concat(
        Stream.drain(
          Stream.fromEffect(
            Effect.andThen(Deferred.await(succeeded), Ref.set(ended, true))
          )
        )
      )
    )
    if (typeof sink === "function") {
      // The function's stream has no error type, so a failed descriptor fails
      // the run instead, and the supervisor interrupts the function. Racing the
      // function here would drop its cleanup defects, and keep the failure from
      // the supervisor until its finalizers are done.
      const abort = (cause: Cause.Cause<PipeError | OutputError>) =>
        Stream.drain(
          Stream.fromEffect(
            Effect.andThen(Deferred.failCause(taskFailed, cause), Effect.never)
          )
        )
      // A second read, e.g. by a retry, would miss the bytes already taken and
      // could still end cleanly, so it fails the run as well.
      let claimed = false
      const bytes = Stream.suspend(() => {
        if (claimed) {
          return abort(
            Cause.fail(new OutputError({ reason: new StreamReadTwice({ fd }) }))
          )
        }
        claimed = true
        return Stream.catchCause(upstream, abort)
      })
      yield* sink(bytes)
    } else {
      // Told when the sink pulls the failure, before the sink's finalizers.
      yield* Stream.run(
        Stream.tapCause(upstream, (cause) =>
          Deferred.failCause(taskFailed, cause)
        ),
        sink
      )
    }
    if (!(yield* Ref.get(ended))) {
      return yield* new OutputError({ reason: new SinkEndedEarly({ fd }) })
    }
  })

/**
 * Read an output descriptor into a queue, one chunk at a time: the queue
 * behind a caller's reader, or the one a sink reads from.
 *
 * Once the run is abandoned (cancelled, a consumer stopped, or the run
 * failed) chunks are discarded instead of interrupting the reader: a pipe
 * nobody reads stays full, and ffmpeg blocked writing to it does not act on
 * SIGTERM, so termination would wait out `forceKillAfter`. Draining unblocks
 * it.
 */
const forwardOutput = (
  handle: ChildProcessHandle,
  fd: number,
  queue: Queue.Enqueue<Uint8Array, never>,
  draining: Deferred.Deferred<void>
) =>
  handle.getOutputFd(fd).pipe(
    mapStreamErrors(
      (cause) => new PipeError({ fd, direction: "output", cause })
    ),
    // Once draining, nothing is offered anymore: a later chunk reaching the
    // consumer after discarded ones would leave a gap in its output.
    Stream.runForEach((chunk) =>
      Effect.flatMap(Deferred.isDone(draining), (done) =>
        done
          ? Effect.void
          : Effect.raceFirst(
              Queue.offer(queue, chunk),
              Deferred.await(draining)
            )
      )
    )
  )

/**
 * `forwardOutput` for a caller-read output. The queue is ended only once
 * ffmpeg exited with code 0, and the output completes once the reader took
 * everything; a run that fails or is abandoned settles it instead.
 */
export const forwardToReader = (
  handle: ChildProcessHandle,
  { fd, queue, ended }: ReadTarget,
  draining: Deferred.Deferred<void>,
  succeeded: Deferred.Deferred<void>
) =>
  forwardOutput(handle, fd, queue, draining).pipe(
    Effect.andThen(Deferred.await(succeeded)),
    Effect.andThen(Queue.end(queue)),
    Effect.andThen(Deferred.await(ended))
  )

/**
 * `forwardOutput` for a sink output, which sees the end of the descriptor or
 * the reader's failure through the queue. Once draining, chunks may have been
 * discarded, so the queue is not ended: the sink must not complete on a cut
 * output, it is interrupted instead.
 *
 * A failure is reported by the sink once it takes it from the queue; failing
 * right away would make the supervisor interrupt a sink still busy with a
 * chunk, which would then not observe it. The forwarder still fails with it
 * after its sink stopped (the same error, reported once), so that it is
 * kept should the sink have stopped before taking it.
 */
export const forwardToSink = (
  handle: ChildProcessHandle,
  fd: number,
  queue: Queue.Enqueue<Uint8Array, PipeError | Cause.Done>,
  draining: Deferred.Deferred<void>,
  sink: Fiber.Fiber<unknown, unknown>
) =>
  forwardOutput(handle, fd, queue, draining).pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.flatMap(Deferred.isDone(draining), (done) =>
            done ? Effect.void : Queue.end(queue)
          )
        : Queue.failCause(queue, exit.cause)
    ),
    // Failed from a finalizer, so also when the wait is interrupted: a sink
    // stopped while still busy never took the failure. Finalizers have no
    // typed error channel; the cause is merged into the forwarder's exit.
    Effect.catchCause((cause) =>
      Fiber.await(sink).pipe(
        Effect.ensuring(Effect.failCause(cause) as Effect.Effect<never>)
      )
    )
  )
