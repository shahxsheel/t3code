// oxlint-disable effecttsgo/node-builtin-import -- reads /proc synchronously, as the process tree helper it uses does.
import * as NodeFS from "node:fs";

import { makePosixProcessTreeController } from "@t3tools/provider-acp/server/posixProcessTree";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type MacProcessTable,
  macTreesStartedSince,
  parseMacProcessTable,
  selectMacJobs,
} from "../process/agentScope.ts";
import { readMacProcessLaunches } from "../process/macProcessEnvironment.ts";

const MARKER = "T3CODE_POOL_COMMAND";
const TERMINATE_GRACE = "1 second";
const STOP_PASSES = 3;
const EXTRA_LOOKS = 3;
const LOOK_AGAIN_AFTER = "150 millis";
// Frequent at first, for short commands, and cheap over the hours a dev server can run.
const recording = Schedule.exponential("100 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(5))),
  ),
);

/** Follows what one command starts, including what leaves its process group or its parent. */
export const makeCommandProcesses = Effect.fn("makeCommandProcesses")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const marker = `${process.pid}-${yield* Random.nextInt}`;
  // `ps` gives whole seconds.
  const since = (yield* Clock.currentTimeMillis) - 1000;
  const started = new Map<number, number>();
  let shell: number | undefined;

  const listLinux = Effect.sync((): MacProcessTable => {
    const { identity } = makePosixProcessTreeController("linux");
    return new Map(
      NodeFS.readdirSync("/proc").flatMap((name) => {
        const found = /^\d+$/.test(name) ? identity(Number(name)) : undefined;
        return found === undefined || found.state === "Z"
          ? []
          : [[found.pid, { ppid: found.ppid, startedAt: Number(found.startTime) }] as const];
      }),
    );
  });
  const listMac = spawner
    .spawn(
      ChildProcess.make("/bin/ps", ["-x", "-o", "pid=,ppid=,lstart="], {
        env: { LC_ALL: "C", TZ: "UTC0" },
        extendEnv: false,
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.flatMap((child) => Stream.mkString(Stream.decodeText(child.stdout))),
      Effect.map(parseMacProcessTable),
      Effect.scoped,
    );
  const list = (platform === "linux" ? listLinux : listMac).pipe(
    Effect.orElseSucceed((): MacProcessTable => new Map()),
  );

  const isRecorded = (table: MacProcessTable, pid: number) =>
    started.has(pid) && started.get(pid) === table.get(pid)?.startedAt;

  const record = list.pipe(
    Effect.tap((table) =>
      Effect.sync(() => {
        const shellRow = shell === undefined ? undefined : table.get(shell);
        if (shell !== undefined && shellRow !== undefined && !started.has(shell)) {
          started.set(shell, shellRow.startedAt);
        }
        let size;
        do {
          size = started.size;
          for (const [pid, row] of table) {
            if (isRecorded(table, row.ppid)) started.set(pid, row.startedAt);
          }
        } while (started.size > size);
      }),
    ),
  );

  /** Children of a parent that ended between two looks are found by the marker they inherited. */
  const running = Effect.gen(function* () {
    const table = yield* record;
    const pids = [...table.keys()].filter((pid) => pid !== process.pid);
    if (platform === "linux") {
      return {
        ours: pids.filter((pid) => isRecorded(table, pid) || hasLinuxMarker(pid, marker)),
        unsure: false,
      };
    }
    const launches = yield* readMacProcessLaunches(pids, MARKER);
    const found = pids.filter(
      (pid) => isRecorded(table, pid) || launches.get(pid)?.value === marker,
    );
    // Leaves an app the command opened, such as an editor, as closing a local agent does. T3 Code
    // is an app too, so the search for one ends at the command's shell.
    const shellRow = shell === undefined ? undefined : table.get(shell);
    const ours =
      launches.size === 0
        ? found
        : selectMacJobs(
            shell === undefined || shellRow === undefined
              ? table
              : new Map([...table, [shell, { ...shellRow, ppid: 1 }]]),
            found,
            new Map([...launches].map(([pid, { executable }]) => [pid, executable])),
          );
    return { ours, unsure: macTreesStartedSince(table, since).some((pid) => !found.includes(pid)) };
  });

  const signal = (pids: ReadonlyArray<number>, name: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, name);
      } catch {}
    }
  };

  return {
    env: { [MARKER]: marker },
    /** Records until interrupted. */
    follow: (pid: number) => {
      shell = pid;
      return record.pipe(Effect.repeat(recording), Effect.asVoid);
    },
    /** `stopGroup` ends the command's own process group, and waits for it. */
    stop: Effect.fn("CommandProcesses.stop")(function* (stopGroup: Effect.Effect<void>) {
      signal((yield* running).ours, "SIGTERM");
      yield* stopGroup;
      let left = yield* running;
      // SIP hides the marker while an orphan is still in one of Apple's shells, on its way to
      // becoming the real program.
      for (let look = 0; look < EXTRA_LOOKS && left.unsure && left.ours.length === 0; look++) {
        yield* Effect.sleep(LOOK_AGAIN_AFTER);
        left = yield* running;
      }
      if (left.ours.length === 0) return;
      signal(left.ours, "SIGTERM");
      yield* Effect.sleep(TERMINATE_GRACE);
      for (let pass = 0; pass < STOP_PASSES; pass++) {
        const { ours } = yield* running;
        if (ours.length === 0) return;
        signal(ours, "SIGKILL");
      }
    }),
  };
});

function hasLinuxMarker(pid: number, marker: string) {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/environ`, "utf8")
      .split("\0")
      .includes(`${MARKER}=${marker}`);
  } catch {
    return false;
  }
}
