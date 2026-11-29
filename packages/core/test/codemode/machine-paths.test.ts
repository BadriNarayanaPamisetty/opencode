import { describe, expect, test } from "bun:test"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Environments } from "@opencode/core/environment/environments"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Effect, Layer } from "effect"
import { win32 } from "node:path"
import { hostEnvironmentLayer } from "../fixture/environment"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { permissionLayer, permissionService } from "../lib/permission"
import { noToolCalls } from "../lib/tool"

const context = {
  sessionID: Session.ID.make("ses_codemode_machine_paths"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_codemode_machine_paths"),
  id: Tool.CallID.make("call_codemode_machine_paths"),
  progress: () => Effect.void,
  tool: noToolCalls,
}

const allowAll = permissionLayer({ assert: () => Effect.void })
const permission = permissionService({ assert: () => Effect.void })

/** The services a full Code Mode run gets, with this Location and environment in place of the host's. */
const services = (directory: string, environment: Layer.Layer<Environment.Service>, machine?: Environment.Interface) =>
  Effect.runSync(
    CodeModeTool.services.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Environment.node, FileAccess.node, FileMutation.node, FileWrite.node, Location.node]),
          [
            Environment.node.replace(environment),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
              ),
            ),
            Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
            Flag.node.replace(
              Layer.mock(Flag.Service, {
                enabled: () => Effect.succeed(true),
                current: () => Flag.resolve({ entries: [], channel: "local" }),
              }),
            ),
            Machines.node.replace(
              Layer.mock(Machines.Service, {
                get: (id) =>
                  machine?.id === id ? Effect.succeed(machine) : Effect.fail(new Machines.NotFound({ machine: id })),
                list: () =>
                  Effect.succeed(
                    machine
                      ? [new Machines.Info({ id: machine.id, status: { type: "online", os: "win32", arch: "x64" } })]
                      : [],
                  ),
              }),
            ),
            Environments.node.replace(
              Layer.mock(Environments.Service, {
                lookup: (id) =>
                  machine?.id === id ? Effect.succeed(machine) : Effect.fail(new Machines.NotFound({ machine: id })),
                has: (id) => Effect.succeed(id === Environment.localID || machine?.id === id),
                availability: () => Effect.succeed({ _tag: "Ready" as const }),
              }),
            ),
            Permission.node.replace(allowAll),
          ],
        ),
      ),
    ),
  )

const create = (provided: Context.Context<CodeModeTool.Services>) =>
  CodeModeTool.create({ tools: new Map() }, () => Effect.die("no tools"), permission, provided)

const run = async (codeMode: ReturnType<typeof create>, code: string) =>
  JSON.parse((await Effect.runPromise(codeMode.execute({ code }, context))).output.output)

/** In-memory files under Windows paths: the memory driver keys its nodes with POSIX separators. */
const windowsDriver = (): Environment.Driver => {
  const memory = Environment.makeMemoryDriver()
  const files = Environment.makeFiles(memory)
  const at = (value: string) => win32.normalize(value).replaceAll("\\", "/")
  return {
    spawner: memory.spawner,
    overrides: {
      stat: (path) => files.stat(at(path)),
      read: (path, range) => files.read(at(path), range),
      list: (path) => files.list(at(path)),
      write: (path, bytes) => files.write(at(path), bytes),
      append: (path, bytes) => files.append(at(path), bytes),
      remove: (path) => files.remove(at(path)),
      mkdir: (path) => files.mkdir(at(path)),
      move: (from, to) => files.move(at(from), at(to)),
    },
  }
}

const winEnvironment = () =>
  Environment.make(Environment.ID.make("win"), windowsDriver(), {
    local: false,
    path: win32,
    shell: "pwsh",
  })

describe("Code Mode path on a Windows-path environment", () => {
  test("resolves against the Location environment's rules when no working directory is set", async () => {
    const environment = winEnvironment()
    // A run gets the Location and file services; the environment is what tells the path flavour its rules here.
    const codeMode = create(
      Context.add(
        services("C:/repo", Layer.succeed(Environment.Service, environment)),
        Environment.Service,
        environment,
      ),
    )
    expect(
      await run(codeMode, `return [path.resolve("a", "b"), path.relative("a", "c"), path.win32.join("a", "b")]`),
    ).toEqual(["C:\\repo\\a\\b", "..\\c", "a\\b"])
  })
})

describe("Code Mode Bun.Glob on a Windows-path machine", () => {
  test("scans by the machine's path rules and names absolute results with the machine", async () => {
    const temporary = await tmpdir()
    const machine = winEnvironment()
    await Effect.runPromise(
      Effect.forEach(["C:\\repo\\src\\a.ts", "C:\\repo\\src\\nested\\b.ts"], (file) =>
        machine.files.write(file, new Uint8Array()),
      ),
    )
    try {
      const codeMode = create(services(temporary.path, hostEnvironmentLayer, machine))
      expect(
        await run(
          codeMode,
          `const glob = new Bun.Glob("**/*.ts")
          return [glob.scanSync({ cwd: "win:C:/repo" }), glob.scanSync({ cwd: "win:C:/repo", absolute: true })]`,
        ),
      ).toEqual([
        ["src\\a.ts", "src\\nested\\b.ts"],
        ["win:C:/repo/src/a.ts", "win:C:/repo/src/nested/b.ts"],
      ])
    } finally {
      await temporary[Symbol.asyncDispose]()
    }
  })

  test("scans a UNC share cwd and keeps its absolute results addressable", async () => {
    const temporary = await tmpdir()
    const machine = winEnvironment()
    const share = String.raw`\\server\share\repo`
    const cwd = `win:${share}`
    await Effect.runPromise(
      Effect.forEach(
        [String.raw`\\server\share\repo\src\a.ts`, String.raw`\\server\share\repo\src\nested\b.ts`],
        (file) => machine.files.write(file, new Uint8Array()),
      ),
    )
    try {
      const codeMode = create(services(temporary.path, hostEnvironmentLayer, machine))
      expect(
        await run(
          codeMode,
          `const glob = new Bun.Glob("**/*.ts")
          return [glob.scanSync({ cwd: ${JSON.stringify(cwd)} }), glob.scanSync({ cwd: ${JSON.stringify(cwd)}, absolute: true })]`,
        ),
      ).toEqual([
        [String.raw`src\a.ts`, String.raw`src\nested\b.ts`],
        [String.raw`win:\\server\share\repo\src\a.ts`, String.raw`win:\\server\share\repo\src\nested\b.ts`],
      ])
    } finally {
      await temporary[Symbol.asyncDispose]()
    }
  })

  test("keeps an absolute pattern on the machine its cwd names", async () => {
    const temporary = await tmpdir()
    const machine = winEnvironment()
    await Effect.runPromise(machine.files.write(String.raw`C:\repo\src\a.ts`, new Uint8Array()))
    try {
      const codeMode = create(services(temporary.path, hostEnvironmentLayer, machine))
      expect(
        await run(
          codeMode,
          `const glob = new Bun.Glob("C:/repo/**/*.ts")
          return [glob.scanSync({ cwd: "win:C:/repo" }), glob.scanSync({ cwd: "win:C:/repo", absolute: true })]`,
        ),
      ).toEqual([[String.raw`C:\repo\src\a.ts`], ["win:C:/repo/src/a.ts"]])
    } finally {
      await temporary[Symbol.asyncDispose]()
    }
  })
})
