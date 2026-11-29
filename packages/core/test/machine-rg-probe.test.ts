import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileSystemSearch } from "@opencode/core/filesystem/search"
import { Location } from "@opencode/core/location"
import { Machine } from "@opencode/core/machine/index"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Effect, Fiber, Layer, Queue, Stream } from "effect"
import { makeWorker, type Run } from "./fixture/machine-worker"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

/** Waits for a search to reach a process, letting its fiber run. */
const awaitRun = (worker: { readonly runs: ReadonlyArray<Run> }, index: number) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 1_000; turn++) {
      if (worker.runs.length > index) return worker.runs[index]!
      yield* Effect.yieldNow
    }
    return yield* Effect.die(new Error(`the search never reached process ${index}`))
  })

/** Answers the version probe a connection makes before it searches, as a machine with ripgrep would. */
const answerVersion = (worker: { readonly runs: ReadonlyArray<Run> }, cwd: string, index = 0) =>
  Effect.gen(function* () {
    const version = yield* awaitRun(worker, index)
    expect(version.argv).toEqual(["rg", "--version"])
    expect(version.cwd).toBe(cwd)
    yield* version.print("ripgrep 14.1.2\n")
    yield* version.exit(0)
  })

const ripgrep = (machine: Machine.Interface) =>
  Effect.suspend(() => {
    const search = machine.environment.rg
    return search ? Effect.succeed(search) : Effect.die(new Error("the machine has no ripgrep to resolve"))
  })

const connected = (system?: Parameters<typeof makeWorker>[2]) =>
  Effect.gen(function* () {
    const machine = Machine.make(Environment.ID.make("gpu"))
    const worker = yield* makeWorker(machine, undefined, system)
    yield* worker.restore
    return { machine, worker, search: yield* ripgrep(machine) }
  })

describe("machine ripgrep probe", () => {
  it.effect("locates ripgrep once per connection on a POSIX machine", () =>
    Effect.gen(function* () {
      const { worker, search } = yield* connected()
      const first = yield* Effect.forkChild(search, { startImmediately: true })
      yield* answerVersion(worker, "/home/worker")
      expect(yield* Fiber.join(first)).toBe("rg")
      // The next search on the same connection starts ripgrep directly.
      expect(yield* search).toBe("rg")
      expect(worker.runs).toHaveLength(1)

      // A new connection may be another host, or the same one with another PATH, so it asks again.
      yield* worker.restore
      const second = yield* Effect.forkChild(search, { startImmediately: true })
      yield* answerVersion(worker, "/home/worker", 1)
      expect(yield* Fiber.join(second)).toBe("rg")
      expect(worker.runs.filter((run) => run.argv[1] === "--version")).toHaveLength(2)
    }),
  )

  it.effect("asks a Windows machine from its own home", () =>
    Effect.gen(function* () {
      const { worker, search } = yield* connected({
        os: "win32",
        home: "C:\\Users\\worker",
        shell: "pwsh",
      })
      const probing = yield* Effect.forkChild(search, { startImmediately: true })
      yield* answerVersion(worker, "C:\\Users\\worker")
      expect(yield* Fiber.join(probing)).toBe("rg")
    }),
  )

  it.effect("reports a machine whose ripgrep cannot start, and looks again next time", () =>
    Effect.gen(function* () {
      const { worker, search } = yield* connected()
      const first = yield* Effect.forkChild(search, { startImmediately: true })
      const version = yield* awaitRun(worker, 0)
      yield* version.print("rg: not found\n")
      yield* version.exit(127)
      const error = yield* Fiber.join(first).pipe(Effect.flip)
      expect(String(error)).toContain("ripgrep (rg) is not installed or not on its PATH (rg --version exited with 127)")

      // The failure is not cached: a machine can gain ripgrep, so the next search asks again.
      const second = yield* Effect.forkChild(search, { startImmediately: true })
      yield* answerVersion(worker, "/home/worker", 1)
      expect(yield* Fiber.join(second)).toBe("rg")
      expect(worker.runs.filter((run) => run.argv[1] === "--version")).toHaveLength(2)
    }),
  )

  it.effect("reports a refused start as ripgrep being unavailable there", () =>
    Effect.gen(function* () {
      // A worker that refuses the probe's start, as one whose PATH has no rg does.
      const machine = Machine.make(Environment.ID.make("gpu"))
      const messages = yield* Queue.unbounded<Exclude<Machine.FromWorker, Machine.Hello>>()
      const requested: string[] = []
      yield* Effect.forkChild(
        machine.connect({
          hello: {
            type: "hello",
            protocol: 3,
            os: "linux",
            arch: "x64",
            home: "/home/worker",
            instance: Machine.Instance.make("a"),
            processes: [],
          },
          send: (message) => {
            if (message.type !== "start") return
            requested.push(message.argv[0]!)
            Queue.offerUnsafe(messages, {
              type: "failed",
              id: message.id,
              request: "start",
              message: "spawn rg ENOENT",
            })
          },
          messages: Stream.fromQueue(messages),
        }),
        { startImmediately: true },
      )
      const error = yield* (yield* ripgrep(machine)).pipe(Effect.flip)
      expect(requested).toEqual(["rg"])
      expect(String(error)).toContain("ripgrep (rg) could not be started there")
      expect(String(error)).toContain("spawn rg ENOENT")
    }),
  )

  it.effect("powers file search on a paired machine", () =>
    Effect.gen(function* () {
      const { machine, worker } = yield* connected()
      const layer = AppNodeBuilder.build(FileSystemSearch.node, [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/work") }))),
        ),
        Environment.node.replace(Layer.succeed(Environment.Service, machine.environment)),
      ])
      yield* Effect.gen(function* () {
        const search = yield* FileSystemSearch.Service
        const finding = yield* Effect.forkChild(search.find({ query: "a", type: "file" }), {
          startImmediately: true,
        })
        yield* answerVersion(worker, "/home/worker")
        const listing = yield* awaitRun(worker, 1)
        expect([listing.argv, listing.cwd]).toEqual([
          ["rg", "--no-config", "--files", "--hidden", "--glob=!**/.git/**", "."],
          "/work",
        ])
        yield* listing.print("src/a.ts\n")
        yield* listing.exit(0)
        expect(yield* Fiber.join(finding)).toEqual([{ path: RelativePath.make("src/a.ts"), type: "file" }])
      }).pipe(Effect.provide(layer))
    }),
  )
})
