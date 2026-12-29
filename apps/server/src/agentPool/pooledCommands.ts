import type { PoolCommandEvent } from "@t3tools/contracts/agentPoolWire";
import { PoolCommandError } from "@t3tools/contracts/agentPoolWire";
import type { ProviderSessionId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { PROJECT_SERVER, RUN_TOOL, tailOf } from "./projectTools.ts";

/** What a row keeps of a command's output. */
const MAX_ROW_OUTPUT_CHARS = 64 * 1024;
/** The agent's row for a call normally comes first; a command never waits longer for it. */
const ROW_TIMEOUT = "5 seconds";

type ToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;
type CommandItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;
type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

interface Call {
  readonly command: string;
  readonly cwd: string | null;
  readonly id: string | undefined;
  readonly runId: string | undefined;
  readonly halt: Deferred.Deferred<void>;
  readonly row: Deferred.Deferred<Row>;
  output: string;
  end?: Pick<CommandItem, "status" | "exitCode" | "completedAt">;
}
interface Row {
  item: ToolItem;
  call: Call | undefined;
}

const isRunTool = (item: OrchestrationV2TurnItem): item is ToolItem =>
  item.type === "dynamic_tool" &&
  item.toolName !== null &&
  item.toolName.includes(PROJECT_SERVER) &&
  item.toolName.endsWith(RUN_TOOL);

const commandOf = ({ input }: ToolItem) =>
  Predicate.isObject(input) && "command" in input && typeof input.command === "string"
    ? input.command
    : undefined;

const folderOf = (cwd: unknown, projectRoot: string): string | null => {
  if (typeof cwd !== "string") return null;
  const root = projectRoot.replace(/\/+$/u, "");
  const relative =
    cwd === root ? "" : cwd.startsWith(`${root}/`) ? cwd.slice(root.length + 1) : cwd;
  const parts = relative.split("/").filter((part) => part !== "" && part !== ".");
  return parts.length === 0 ? null : parts.join("/");
};

const idOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const idOfRow = (item: ToolItem) => idOf(item.nativeItemRef?.nativeId);

const shown = (command: string, cwd: string | null) =>
  cwd === null ? command : `${cwd} $ ${command}`;

const matches = (row: Row, call: Call, projectRoot: string) => {
  const folder = folderOf(
    Predicate.isObject(row.item.input) && "cwd" in row.item.input ? row.item.input.cwd : undefined,
    projectRoot,
  );
  if (commandOf(row.item) !== call.command || folder !== call.cwd) return false;
  const rowId = idOfRow(row.item);
  return rowId === undefined || call.id === undefined || rowId === call.id;
};

const approvalKey = (command: string, cwd: string | null) => `${command}\0${cwd ?? ""}`;

/** The text of a tool result, in any of the shapes agents report one. */
const textOf = (output: unknown): string => {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(textOf).join("");
  if (!Predicate.isObject(output)) return "";
  if ("text" in output) return textOf(output.text);
  return "content" in output ? textOf(output.content) : "";
};

/**
 * The commands a pooled agent runs in this project. The agent's tool call and the command it
 * starts here arrive separately and become one row, which looks like a local agent's command.
 */
export const makePooledCommands = Effect.fn("pooledCommands.make")(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly emit: (event: ProviderAdapterEvent) => void;
  /** Whether the turn a row belongs to still runs. A later update has to be stored without one. */
  readonly isActive: (item: OrchestrationV2TurnItem) => boolean;
  readonly turnActive: () => boolean;
  readonly currentRun: () => string | undefined;
  readonly projectRoot: string;
  readonly asksFirst: () => boolean;
  /** The user answered a command with "cancel", which stops the turn too. */
  readonly stopTurn: Effect.Effect<void>;
  readonly execute: (request: {
    readonly command: string;
    readonly cwd: string | null;
    readonly approve: Effect.Effect<boolean>;
  }) => Stream.Stream<PoolCommandEvent, PoolCommandError>;
}) {
  const { driver, emit } = input;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const random = yield* SecureRandom.SecureRandom;
  const rows = new Map<string, Row>();
  const calls = new Set<Call>();
  const unmatchedRows = new Set<Row>();
  const unmatchedCalls = new Set<Call>();
  const approved = new Set<string>();
  const pending = new Map<
    RuntimeRequestId,
    { readonly answer: Deferred.Deferred<ProviderApprovalDecision>; readonly call: Call }
  >();

  const render = ({ item, call }: Row): CommandItem => {
    const {
      type: _type,
      toolName: _toolName,
      input: _input,
      output,
      viewedImagePath: _path,
      viewedImageDimensions: _dimensions,
      outputOmitted: _omitted,
      outputExpired: _expired,
      toolSurface: _surface,
      toolIcon: _icon,
      toolSource: _source,
      ...base
    } = item;
    const command = {
      ...base,
      type: "command_execution" as const,
      input: shown(
        commandOf(item) ?? "",
        folderOf(
          Predicate.isObject(item.input) && "cwd" in item.input ? item.input.cwd : undefined,
          input.projectRoot,
        ),
      ),
    };
    if (call === undefined) {
      const text = textOf(output);
      return text === "" ? command : { ...command, output: text };
    }
    // The call can return while its command goes on, so the command decides.
    return {
      ...command,
      ...(call.output === "" ? {} : { output: call.output }),
      ...(call.end ?? { status: "running", completedAt: null }),
    };
  };

  const match = (row: Row, call: Call) => {
    row.call = call;
    unmatchedRows.delete(row);
    unmatchedCalls.delete(call);
    Deferred.doneUnsafe(call.row, Exit.succeed(row));
  };

  const update = (row: Row) => {
    const turnItem = render(row);
    emit({
      type: "turn_item.updated",
      driver,
      turnItem,
      ...(input.isActive(turnItem) ? {} : { sessionScoped: true }),
    });
  };

  const append = (call: Call, text: string) => {
    call.output = tailOf(call.output + text, MAX_ROW_OUTPUT_CHARS);
    const row = [...rows.values()].find((candidate) => candidate.call === call);
    if (row === undefined) return;
    emit({
      type: "command_output.delta",
      driver,
      threadId: row.item.threadId,
      itemId: row.item.id,
      chunk: text,
      snapshot: () => call.output,
    });
  };

  const finish = Effect.fnUntraced(function* (
    call: Call,
    exit: Exit.Exit<unknown, PoolCommandError>,
    exitCode: number | null | undefined,
  ) {
    const failure = Exit.findErrorOption(exit);
    if (failure._tag === "Some") call.output ||= failure.value.message;
    call.end = {
      completedAt: yield* DateTime.now,
      status:
        failure._tag === "Some"
          ? failure.value.reason === "declined"
            ? "cancelled"
            : "failed"
          : exitCode === 0
            ? "completed"
            : typeof exitCode === "number"
              ? "failed"
              : "interrupted",
      ...(typeof exitCode === "number" ? { exitCode } : {}),
    };
    calls.delete(call);
    unmatchedCalls.delete(call);
    for (const row of rows.values()) if (row.call === call) update(row);
  });

  /** The card in the thread, and its answer. Closed again if the agent gives up first. */
  const ask = Effect.fnUntraced(function* (
    row: Row,
    call: Call,
    command: string,
    cwd: string | null,
  ) {
    const { item } = row;
    const createdAt = yield* DateTime.now;
    const nativeId = yield* random.uuidV4().pipe(Effect.orDie);
    const id = yield* idAllocator.allocate
      .runtimeRequest({
        driver,
        ...(item.providerTurnId === null ? {} : { providerTurnId: item.providerTurnId }),
        nativeRequestId: nativeId,
      })
      .pipe(Effect.orDie);
    const nativeRef = { driver, nativeId, strength: "strong" as const };
    const nodeId = idAllocator.derive.approvalNode({ requestId: id });
    const shared = {
      threadId: item.threadId,
      runId: item.runId,
      providerThreadId: item.providerThreadId,
      providerTurnId: item.providerTurnId,
      nativeItemRef: nativeRef,
      status: "waiting" as const,
      startedAt: createdAt,
      completedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      ...shared,
      id: nodeId,
      parentNodeId: item.nodeId,
      rootNodeId: item.nodeId ?? nodeId,
      kind: "approval_request",
      countsForRun: false,
      runtimeRequestId: id,
      checkpointScopeId: null,
    };
    const request: OrchestrationV2RuntimeRequest = {
      id,
      nodeId,
      providerTurnId: item.providerTurnId,
      nativeRequestRef: nativeRef,
      kind: "command",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: input.providerSessionId },
      createdAt,
      resolvedAt: null,
    };
    const turnItem: ApprovalItem = {
      ...shared,
      id: idAllocator.derive.approvalTurnItem({ requestId: id }),
      nodeId,
      parentItemId: null,
      ordinal: item.ordinal,
      title: null,
      updatedAt: createdAt,
      type: "approval_request",
      requestId: id,
      requestKind: "command",
      prompt: shown(command, cwd),
    };
    const show = (
      status: "waiting" | "completed" | "cancelled",
      at: DateTime.Utc,
      decision?: ProviderApprovalDecision,
    ) => {
      const ended = status === "waiting" ? {} : { status, completedAt: at };
      emit({ type: "node.updated", driver, node: { ...node, ...ended } });
      emit({
        type: "runtime_request.updated",
        driver,
        ...(item.providerTurnId === null ? { threadId: item.threadId } : {}),
        runtimeRequest:
          status === "waiting"
            ? request
            : {
                ...request,
                status: status === "completed" ? "resolved" : "cancelled",
                resolvedAt: at,
                ...(decision === undefined ? {} : { decision }),
              },
      });
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...turnItem, ...ended, updatedAt: at },
      });
    };
    const answer = yield* Deferred.make<ProviderApprovalDecision>();
    pending.set(id, { answer, call });
    show("waiting", createdAt);
    return yield* Deferred.await(answer).pipe(
      Effect.onExit((exit) =>
        Effect.map(DateTime.now, (at) => {
          pending.delete(id);
          if (Exit.isSuccess(exit)) show("completed", at, exit.value);
          else show("cancelled", at);
        }),
      ),
    );
  });

  const approve = Effect.fnUntraced(function* (call: Call) {
    if (!input.turnActive()) return false;
    if (!input.asksFirst() || approved.has(approvalKey(call.command, call.cwd))) {
      return input.turnActive();
    }
    const row = yield* Deferred.await(call.row).pipe(Effect.timeoutOption(ROW_TIMEOUT));
    // Without its row there is no place in the thread to ask.
    if (row._tag === "None") return false;
    const decision = yield* ask(row.value, call, call.command, call.cwd);
    if (!input.turnActive()) return false;
    if (decision === "acceptForSession" || decision === "acceptAlways") {
      approved.add(approvalKey(call.command, call.cwd));
    }
    if (decision === "cancel") yield* input.stopTurn;
    return decision !== "decline" && decision !== "cancel";
  });

  return {
    /** Turns the agent's call of the run tool into a command's row and leaves the rest alone. */
    show: (event: ProviderAdapterEvent): ProviderAdapterEvent => {
      if (event.type !== "turn_item.updated" || !isRunTool(event.turnItem)) return event;
      const { turnItem } = event;
      let row = rows.get(turnItem.id);
      if (row === undefined) {
        row = { item: turnItem, call: undefined };
        rows.set(turnItem.id, row);
        unmatchedRows.add(row);
      }
      row.item = turnItem;
      if (row.call === undefined) {
        const call = [...unmatchedCalls].find((candidate) =>
          matches(row, candidate, input.projectRoot),
        );
        if (call !== undefined) match(row, call);
      }
      return { ...event, turnItem: render(row) };
    },
    run: (request: {
      readonly command: string;
      readonly cwd: string | null;
      readonly id?: string;
    }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (!input.turnActive()) {
            return Stream.fail(new PoolCommandError({ reason: "no_turn" }));
          }
          const { command } = request;
          const call: Call = {
            command,
            cwd: folderOf(request.cwd, input.projectRoot),
            id: request.id,
            runId: input.currentRun(),
            halt: yield* Deferred.make<void>(),
            row: yield* Deferred.make<Row>(),
            output: "",
          };
          calls.add(call);
          const row = [...unmatchedRows].find((candidate) =>
            matches(candidate, call, input.projectRoot),
          );
          if (row === undefined) unmatchedCalls.add(call);
          else match(row, call);
          let exitCode: number | null | undefined;
          return input.execute({ ...request, approve: approve(call) }).pipe(
            Stream.interruptWhen(Deferred.await(call.halt)),
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "output") append(call, event.text);
                else exitCode = event.exitCode;
              }),
            ),
            Stream.onExit((exit) => finish(call, exit, exitCode)),
          );
        }),
      ),
    isRunning: () => calls.size > 0,
    /** False when the request isn't one of these. */
    answer: (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
      const waiting = pending.get(requestId);
      if (waiting === undefined) return false;
      Deferred.doneUnsafe(waiting.answer, Exit.succeed(decision));
      return true;
    },
    stopTurn: (runId: string | undefined) => {
      for (const call of calls) {
        if (runId !== undefined && call.runId !== runId) continue;
        Deferred.doneUnsafe(call.halt, Exit.void);
      }
      for (const waiting of pending.values()) {
        if (runId !== undefined && waiting.call.runId !== runId) continue;
        Deferred.doneUnsafe(waiting.answer, Exit.succeed("decline"));
      }
    },
    /** A finished turn's rows get no more updates from the agent. */
    turnEnded: () => {
      for (const [id, row] of rows) {
        if (row.call === undefined || row.call.end !== undefined) rows.delete(id);
      }
      unmatchedRows.clear();
    },
  };
});
export type PooledCommands = Effect.Success<ReturnType<typeof makePooledCommands>>;
