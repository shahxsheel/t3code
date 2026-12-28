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
3. To cap how many tasks other machines run on it at once, set **Pool tasks at a time**. More tasks wait their turn. Your own don't count.
4. Choose **Save changes**.

If an agent shows a setup step instead, such as installing Bubblewrap on Linux, follow it first. T3 Code doesn't run a shared agent it can't isolate.

For Codex, use a personal ChatGPT account and sign in with a device code. Turn on device code sign-in in your ChatGPT security settings first. API keys don't work here.

For Antigravity, sign in with your Google account. If the last page doesn't load, copy its address and paste it into T3 Code.

For Grok Build, sign in with your browser or paste an API key.

## Use a shared agent

On the other machine, open a thread in your project and pick a model in the model picker. A shared agent is named after its machine, such as **Claude · mac-mini**. Its usage counts against the account on that machine.

The machine's name also stays on the model button under the message box and on the agent's models. If the machine stops sharing what you picked, T3 Code keeps it picked, says why, and waits for you to choose another. It never switches for you. While a task runs, you see what it runs on and what your next message will use.

The first time a project uses a machine, T3 Code asks which files Git ignores should go along. Choose **Choose files**, review the ticks, and save.

> [!WARNING]
> Ignored files often hold secrets, such as `.env`. Most are ticked for you (large folders are not), so untick anything the other machine shouldn't get.

To change your answer, use **Files Git ignores** on the Agent pool page. Ignored files update between turns, not while the agent is working.

## Look at one side at a time

While you're in a pool, the top of the sidebar on web and desktop has **Both**, **Local**, and **Pool**. **Local** lists the threads that use a machine's own agents, **Pool** the threads that use another machine's agents, and the model picker and new threads follow the same choice. Projects show in all three. The command palette has the same three choices.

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

## Stop sharing or leave

On the Agent pool page:

- **Stop sharing:** untick the models and choose **Save changes**.
- **Stop a task:** open the agent and choose **Stop** next to the task.
- **Pause:** turn off **Use the agent pool**. The machine stays in the pool and keeps its sign-ins and ticks, so turning it on again needs no invite.
- **Remove a machine:** choose **Remove** next to it under **Machines**. It needs a new invite to return.
- **Leave:** choose **Leave pool** at the bottom. This removes that machine's pool sign-ins and the project copies it holds.

If a change would stop a task that another machine is running, T3 Code asks first. You can make the change when the task finishes, or stop the task now.

## Limits

- Shared agents run in **Full access** or **Supervised** [permission mode](./permission-modes.md) only.
- A shared Antigravity has no subagents, image generation, `/goal`, or `/schedule`.
- A shared Grok Build asks before commands in Supervised, but not before edits.
- You can't fork a thread that uses a shared agent.
- Files that are over 2 GB, can't be read or can't be synced aren't sent to the agent. The thread names them.
- A shared agent can't use folders outside the project.
- A project with two names that differ only in capitals, such as `Readme` and `README`, can't use shared agents.
- In WSL, keep the project in the Linux home folder. Under `/mnt/c`, your own edits don't reach the agent right away.
- Every machine in the pool can use what you share, and any of them can invite another. Add only machines you trust.
