# Agent pool

Put your own computers in a pool, and a thread on one can use a coding agent signed in on another. Your project stays where it is. A pool is for one person's machines and logins, not for sharing accounts with other people.

## What you need

- Two or more computers running macOS or Linux (WSL counts as Linux), each running an up-to-date T3 Code.
- Machines that can reach each other over your local network, Tailscale, or [T3 Connect](./remote-access.md).
- A project that is a Git repository.
- The agent installed on the machine that shares it. **Claude Code**, **Codex**, **Antigravity**, and **Grok Build** can be shared. Antigravity only in version 1.6.4. Grok Build only from a Mac, with the T3 Code desktop app or a server started with Node.js, such as `npx t3@latest`. The installed `t3` program can't share it.

## Set up a pool

Open **Settings → Agent pool** and choose the machine you are setting up.

1. On the first machine, turn on **Use the agent pool**.
2. Under **Invite another machine**, choose **Create invite**, then **Copy invite**. An invite works once, for 10 minutes. Treat it like a password.
3. On the second machine, choose **Join with invite**, paste it, and choose **Join**.

A machine is in one pool at a time. If you started a pool on two machines, choose **Leave pool** on one of them, then join it to the other with an invite. Leaving removes the pool sign-ins on that machine.

If the page says other machines can't reach this one, turn on network access or T3 Connect in **Settings → Sharing & access**, or set up Tailscale. A machine marked **Not encrypted** is reached over a connection that others on the network could read.

## Share an agent

On the machine that has the account you want to use, find **Shared from this machine**:

1. Open the agent and sign in under **Pool sign-in**. This is a second sign-in, kept apart from your own, so work for other machines can't touch it.
2. Tick the agent, or only the models you want to share.
3. To cap how many tasks other machines run on it at once, set **Pool tasks at a time**.
4. Choose **Save changes**. Ticks and limits don't apply until you do.

If an agent shows a setup step instead, such as installing Bubblewrap on Linux, follow it first. T3 Code doesn't run a shared agent it can't isolate.

For Codex, use a personal ChatGPT account and sign in with a device code. Turn on device code sign-in in your ChatGPT security settings first. API keys don't work here.

For Antigravity, sign in with your Google account. If the last page doesn't load, copy its address and paste it into T3 Code.

For Grok Build, sign in with your browser or paste an API key.

## Tasks and limits

Each turn another machine runs on your agent is a task, and its subagents are part of it. Open the agent under **Shared from this machine** to see each task and who it's for, and choose **Stop** to end one. You don't see the other machine's project or messages.

When an agent is at its limit, new tasks wait and start by themselves in the order they arrived. The waiting thread says so, for example **Waiting for Codex on mac-mini, 2 of 2 in use**, and its stop button cancels the wait. Your own tasks don't count, and lowering the limit stops nothing.

## Use a shared agent

On the other machine, open a thread in your project and pick a model in the model picker. A shared agent is named after its machine, such as **Claude · mac-mini**. Its usage counts against the account on that machine.

The machine's name also stays on the model button under the message box and on the agent's models. If what you picked stops being available, because the machine stopped sharing it, turned the pool off, or left, T3 Code tells you, keeps it picked and says why. It never switches for you: choose another to send your next message. If you pick something else while a task runs, you see both what it runs on and what your next message will use.

The first time a project uses a machine, T3 Code asks which files Git ignores should go along. Choose **Choose files**, review the ticks, and save.

> [!WARNING]
> Ignored files often hold secrets, such as `.env`. Most are ticked for you (large folders are not), so untick anything the other machine shouldn't get.

To change your answer, use **Files Git ignores** on the Agent pool page. Ignored files update between turns, not while the agent is working.

## Look at one side at a time

While the pool is on, the top of the sidebar on web and desktop has **Both**, **Local**, and **Pool**. The command palette has the same choices. **Local** shows the threads that use a machine's own agents, **Pool** the threads that use another machine's. Archived threads, the model picker and new threads follow the choice, and each device remembers its own. Projects show in all three.

A thread belongs to the agent it uses now, so switching its agent can move it to the other side. In **Pool**, you may need to pick a model before you can start a thread.

This only changes what you see. It doesn't stop anything, or stop a project from being copied to another machine.

## Where the work happens

- The agent edits a temporary copy of your project on the machine with the login. Its edits appear in your project as it works, and your changes reach its copy.
- Symbolic links that point outside your project, or to a full path, aren't in the copy.
- Commands, tests, and dev servers run on your project's machine.
- If you and the agent change the same lines, yours stay. The thread keeps the agent's version, and the agent is asked to redo its change.
- Archiving or deleting the thread removes the copy. So do 7 days without use; the next message makes a new one.

## Shared instructions, skills, and MCP servers

The pool has one setup that every machine gets. Edit it on any machine, under **Shared instructions**, **Shared skills**, and **Shared MCP servers**. Instructions in your project, such as `CLAUDE.md`, still apply. The personal settings and hooks on the machine with the login don't.

MCP servers run on your project's machine. Secret values aren't shared: each machine asks for its own under **Needed on** _machine name_. A server that starts a program also waits for you to choose **Allow** on each machine.

## If a machine drops out

If the connection is lost, the thread waits up to 10 minutes for it to come back. The agent may finish the step it is on, but its commands wait. After 10 minutes the turn stops. Edits already synced stay in your project. When the machine is back online, choose **Continue** above the message box.

## Stop sharing, turn off, or leave

On the Agent pool page:

- **Stop sharing:** untick the models and choose **Save changes**.
- **Sign out of the pool:** open the agent and choose **Sign out**. Your own sign-in stays.
- **Turn off:** turn off **Use the agent pool**. Nothing is shared, and threads here stop using other machines' agents. The other machines show this one as **Off**. It stays in the pool and keeps its sign-ins, ticks and limits, so turning it on again needs no invite.
- **Remove a machine:** choose **Remove** next to it under **Machines**. It needs a new invite to return.
- **Leave:** choose **Leave pool** at the bottom. This removes that machine's pool sign-ins and the project copies it holds.

If one of these would stop another machine's task, T3 Code asks whether to do it when the task finishes or stop the task now. While it waits, the other machine is warned and can't start new work on what you're taking away. Choose **Stop now** or **Cancel** to end the wait. Making a different change also replaces the waiting one. A stopped task's thread says why it stopped, and edits already made stay.

## Limits

- Shared agents run in **Full access** or **Supervised** [permission mode](./permission-modes.md) only.
- A shared Antigravity has no subagents, image generation, `/goal`, or `/schedule`.
- A shared Grok Build asks before commands in Supervised, but not before edits.
- You can't fork a thread that uses a shared agent.
- Shared agents don't write thread titles, branch names or commit messages. For those, the project's machine needs an agent of its own.
- Files that are over 2 GB, can't be read or can't be synced aren't sent to the agent. The thread names them.
- A shared agent can't use folders outside the project.
- A project with two names that differ only in capitals, such as `Readme` and `README`, can't use shared agents.
- In WSL, keep the project in the Linux home folder. Under `/mnt/c`, your own edits don't reach the agent right away.
- Every machine in the pool can use what you share, and any of them can invite another. Add only machines you trust.
