import { MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { ProjectSyncConflict } from "./ProjectSync.ts";

/** Edits of one change arrive one by one; the agent hears of them together. */
const TOGETHER = "300 millis";
const MAX_TOGETHER = 200;

const names = (conflicts: ReadonlyArray<ProjectSyncConflict>) =>
  conflicts.map(({ path }) => `\`${path}\``).join(", ");

/** What the agent reads, and what the thread shows. */
const describe = (conflicts: ReadonlyArray<ProjectSyncConflict>) => {
  const overlapping = conflicts.filter(({ refused }) => !refused);
  const refused = conflicts.filter((conflict) => conflict.refused);
  const attached = conflicts.some(({ agentVersion }) => agentVersion !== null)
    ? " What the agent wrote is attached."
    : "";
  const prompt = [
    overlapping.length === 0
      ? []
      : `Someone changed the same lines while you were editing ${names(overlapping)}. The project kept their version and dropped your edit. Read ${overlapping.length === 1 ? "the file" : "these files"} again and redo your change on top.`,
    refused.length === 0
      ? []
      : `The project can't take your change to ${names(refused)}: the file isn't synced, or can't be written there. Don't write it again. If it matters, tell the user what to change.`,
  ].flat();
  const shown = [
    overlapping.length === 0
      ? []
      : `The project changed while the agent was editing ${names(overlapping)}, so its own version stayed and the agent was asked to redo its change.`,
    refused.length === 0
      ? []
      : `The project couldn't take the agent's change to ${names(refused)}, so it wasn't made.`,
  ].flat();
  return { prompt: prompt.join("\n\n"), shown: `${shown.join(" ")}${attached}` };
};

/** Tells the user and the agent about edits the project didn't take, so the agent redoes them. */
export const makePooledConflicts = Effect.fn("pooledConflicts.make")(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly emit: (event: ProviderAdapterEvent) => void;
  /** The running turn, or the last one. */
  readonly turn: () =>
    | {
        readonly input: ProviderAdapterTurnInput;
        readonly active: boolean;
        readonly ordinal: number;
      }
    | undefined;
  /** Speaks to the running turn. False when the agent took no more messages. */
  readonly steer: (messageId: MessageId, text: string) => Effect.Effect<boolean>;
  /** Starts another turn with this text. */
  readonly continueWith: (text: string) => Effect.Effect<void>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  /** Told to the agent, but it hasn't read them yet. */
  const unread = new Map<MessageId, string>();
  /** For the turn after this one. */
  let owed: ReadonlyArray<string> = [];

  const continueWithOwed = Effect.suspend(() => {
    const text = owed.join("\n\n");
    owed = [];
    return text === "" ? Effect.void : input.continueWith(text);
  });
  const owe = (text: string) =>
    Effect.suspend(() => {
      owed = [...owed, text];
      return input.turn()?.active === true ? Effect.void : continueWithOwed;
    });

  const show = Effect.fnUntraced(function* (conflicts: ReadonlyArray<ProjectSyncConflict>) {
    const turn = input.turn();
    if (turn === undefined) return;
    const { driver, emit } = input;
    const id = yield* random.uuidV4().pipe(Effect.orDie);
    const now = yield* DateTime.now;
    const messageId = MessageId.make(`message:pool-conflict:${id}`);
    const attachments = conflicts.flatMap(({ agentVersion }) =>
      agentVersion === null ? [] : [agentVersion],
    );
    const text = describe(conflicts).shown;
    const { threadId, runId, rootNodeId: nodeId, providerThread } = turn.input;
    if (turn.active) {
      emit({
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId,
          runId,
          nodeId,
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text,
          attachments,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    emit({
      type: "turn_item.updated",
      driver,
      ...(turn.active ? {} : { sessionScoped: true }),
      turnItem: {
        type: "assistant_message",
        delivery: "async",
        id: TurnItemId.make(`turn-item:pool-conflict:${id}`),
        threadId,
        runId,
        nodeId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turn.ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId,
        text,
        attachments,
        streaming: false,
      },
    });
  });

  return {
    follow: (conflicts: Stream.Stream<ProjectSyncConflict>) =>
      conflicts.pipe(
        Stream.groupedWithin(MAX_TOGETHER, TOGETHER),
        Stream.runForEach(
          Effect.fnUntraced(function* (together) {
            yield* show(together);
            const text = describe(together).prompt;
            if (input.turn()?.active !== true) return yield* owe(text);
            const messageId = MessageId.make(
              `message:pool-conflict-steer:${yield* random.uuidV4().pipe(Effect.orDie)}`,
            );
            unread.set(messageId, text);
            if (yield* input.steer(messageId, text)) return;
            unread.delete(messageId);
            yield* owe(text);
          }),
        ),
      ),
    /** True for the pool's own messages, which are no message of the thread. */
    onSteer: Effect.fnUntraced(function* (
      event: Extract<ProviderAdapterEvent, { readonly type: "steer.updated" }>,
    ) {
      const text = unread.get(event.messageId);
      if (event.status !== "pending") unread.delete(event.messageId);
      if (text !== undefined && event.status === "cancelled") yield* owe(text);
      return event.messageId.startsWith("message:pool-conflict-steer:");
    }),
    /** What the agent still has to hear starts another turn, unless the user stopped this one. */
    turnEnded: Effect.fnUntraced(function* (completed: boolean) {
      owed = [...owed, ...unread.values()];
      unread.clear();
      if (completed) return yield* continueWithOwed;
      owed = [];
    }),
  };
});
