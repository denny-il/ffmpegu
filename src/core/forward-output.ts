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
 * A sink may complete before its upstream ends, even within a chunk, so its
 * completion only counts once `ended` is set.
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
      // The function's stream has no error type, so a failure goes to the
      // supervisor, which interrupts the function. Racing the function here
      // would drop its cleanup defects and delay the failure until its
      // finalizers are done.
      const abort = (cause: Cause.Cause<PipeError | OutputError>) =>
        Stream.drain(
          Stream.fromEffect(
            Effect.andThen(Deferred.failCause(taskFailed, cause), Effect.never)
          )
        )
      // A second read, e.g. by a retry, would miss the bytes already taken and
      // could still end cleanly.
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
      // Reported before the sink's finalizers run.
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
 * Once the run is abandoned, chunks are discarded rather than left unread:
 * ffmpeg blocked on a full pipe does not act on SIGTERM, so stopping it would
 * wait out `forceKillAfter`.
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
    // A chunk offered after discarded ones would leave a gap.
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
 * A failure goes through the queue, so that the sink finishes the chunk it is
 * busy with. Once draining, the queue is not ended: a sink must not complete on
 * a cut output.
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
    // Failing from a finalizer keeps the failure even if the sink was stopped
    // before taking it.
    Effect.catchCause((cause) =>
      Fiber.await(sink).pipe(
        Effect.ensuring(Effect.failCause(cause) as Effect.Effect<never>)
      )
    )
  )
