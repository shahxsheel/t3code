import type { McpServerConfig, SDKUserMessage } from "@cursor/sdk";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeCursorAdapter } from "@t3tools/provider-cursor/server/adapter";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { makeCursorAgentSdkProcessRunner } from "@t3tools/provider-cursor/server/CursorAgentSdkProcessRunner";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type { PoolAgentStart } from "../PoolAgents.ts";
import { makeConfinedSpawner } from "./confinedSpawner.ts";
import { grokWorkerEntry } from "./grokRuntime.ts";

type OpenOptions = CursorAgentSdk.CursorAgentSdkOpenInput["options"];

/**
 * The SDK runs whatever the backend asks for, whether or not the model was offered the tool, so
 * only the sandbox stops a command. A project's hooks and MCP servers would still start this
 * server's Node inside it, so no settings source is read, the project's included.
 */
const pinnedOptions = (options: OpenOptions, copyRoot: string): OpenOptions => {
  const { local, mcpServers: _mcpServers, ...rest } = options;
  return {
    ...rest,
    disallowedTools: ["shell", "grep", "ls"],
    local: {
      cwd: copyRoot,
      settingSources: [],
      autoReview: false,
      // Its own sandbox can't start inside the pool's, which already holds every limit it would add.
      sandboxOptions: { enabled: false },
      ...(local?.enableAgentRetries === undefined
        ? {}
        : { enableAgentRetries: local.enableAgentRetries }),
    },
  };
};

/** Only servers reached by address: the pool's own tools and what it forwards. */
const remoteServers = (servers: Record<string, McpServerConfig>) =>
  Object.fromEntries(Object.entries(servers).filter(([, server]) => "url" in server));

/** The project's instructions have no other way in, with its settings not read. */
const withInstructions = (message: string | SDKUserMessage, instructions: string) =>
  typeof message === "string"
    ? `${instructions}\n\n${message}`
    : { ...message, text: `${instructions}\n\n${message.text}` };

const pooledRunner = (
  runner: CursorAgentSdk.CursorAgentSdkRunner["Service"],
  input: PoolAgentStart,
  instructions: string,
) =>
  ({
    ...runner,
    open: (request) =>
      runner.open({ ...request, options: pinnedOptions(request.options, input.copyRoot) }).pipe(
        Effect.map((session) => {
          let told = false;
          return {
            ...session,
            send: (sent) => {
              const tell = !told && sent.resume !== true && sent.summarize !== true;
              told ||= tell;
              const servers = sent.options?.mcpServers;
              return session.send({
                ...sent,
                ...(tell ? { message: withInstructions(sent.message, instructions) } : {}),
                ...(servers === undefined
                  ? {}
                  : { options: { ...sent.options, mcpServers: remoteServers(servers) } }),
              });
            },
          };
        }),
      ),
  }) satisfies CursorAgentSdk.CursorAgentSdkRunner["Service"];

/**
 * The adapter also looks for skills and MCP servers in the project. It runs outside the sandbox, so
 * a link there could lead it anywhere on this machine: it gets the attachments and nothing else.
 */
const attachmentsOnly = (fileSystem: FileSystem.FileSystem, path: Path.Path, folder: string) => {
  const allowed = (file: string) => {
    const relative = path.relative(folder, file);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  const missing = (method: string) =>
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      description: "A pooled agent's adapter reads only attachments.",
    });
  return FileSystem.makeNoop({
    readFile: (file) =>
      allowed(file) ? fileSystem.readFile(file) : Effect.fail(missing("readFile")),
  });
};

export const start = Effect.fn("GrokPoolAdapter.start")(function* (input: PoolAgentStart) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scopes = yield* AgentScope;
  // Extracted text is kept beside this machine's own attachments, which the pool's aren't.
  const { resolveExtractedTextPath: _extracted, ...host } = yield* ProviderHost.ProviderHost;
  const environment = yield* HostProcess.Environment;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const confined = makeConfinedSpawner(spawner, Effect.succeed(input.confined.launch));
  const runner = yield* makeCursorAgentSdkProcessRunner({
    resolveLaunch: Effect.succeed({
      command: input.executable,
      args: [grokWorkerEntry(), "__cursor-sdk-worker"],
    }),
    protocolLoggerFor: () => undefined,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, confined),
    // The sandbox takes Node itself, not a program that wraps it in a resource scope.
    Effect.provideService(AgentScope, {
      ...scopes,
      wrap: ({ command, args }) => Effect.succeed({ command, args }),
    }),
  );
  const project = yield* input.readCopyFile("AGENTS.md");
  const instructions = [input.instructions, ...Option.toArray(project)].join("\n\n");
  return yield* makeCursorAdapter({
    instanceId: input.instance.instanceId,
    // No home: this machine's own skills and MCP servers stay out of the pool.
    environment: { LANG: environment.LANG ?? "en_US.UTF-8", HOME: input.confined.sessions },
    getModels: () => [],
  }).pipe(
    Effect.provideService(
      CursorAgentSdk.CursorAgentSdkRunner,
      pooledRunner(runner, input, instructions),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, confined),
    Effect.provideService(FileSystem.FileSystem, attachmentsOnly(fileSystem, path, attachmentsDir)),
    Effect.provideService(ProviderHost.ProviderHost, {
      ...host,
      resolveAttachmentPath: (attachment) => resolveAttachmentPath({ attachmentsDir, attachment }),
    }),
    // The pool's caller takes the requests; nothing here reads them back.
    Effect.provideService(ProviderContinuationRequests, {
      offer: input.onContinuation,
      take: Effect.never,
    }),
  );
});
