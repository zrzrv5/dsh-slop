# Release notes

## 0.1.0

Targets DeepSeek Harness **0.3.0-rc.4** exactly and follows its Node.js floor (24.22.3 or a later 24.x, or 26.13.1 or later). All DSH package pins move together, with Cordis 4.2.1 and React 19. See [upstream](UPSTREAM.md).

[**Workbench**](docs/workbench.md) is a new component. A **Machine files** tab in DSH's sidebar browses a connected Machine: new files and folders, rename, delete, compare and edit. If a file changed on the Machine since it was opened, saving shows both versions instead of overwriting. **Open terminal here** opens a shell on the Machine in DSH's own terminal. Everything uses the connection you already signed in to. The terminal has been tried on macOS only.

The Workbench also opens structures and trajectories: LAMMPS dumps, also as `.gz` and in restart parts, VASP files, NEB image folders and DeePMD systems. The first frame appears while the rest is still being read. A dump that a running job still writes stays open, and the viewer offers the new frames. The new Agent tool `slop_structure_view` shows a structure in Chat, from a Machine or from the Chat's own workspace on the Host. It does not judge the structure. The card is a picture, a title and the atom counts. The viewer has a quality setting, *Automatic*, *Best* or *Fast*, for computers without a strong GPU.

**The connection cards in Chat are much smaller.** Setup asks for the SSH target and how you sign in; the rest is under **More options**, and the scheduler no longer has to be chosen. Sign-in shows the server's current question above one field. The full SSH output opens by itself for anything that is not a plain password or code prompt, such as a Duo menu, a banner, a host key or an error. Finished cards become one line. The cards follow DSH's language setting in English and Simplified Chinese.

**SSH sign-in no longer waits forever when macOS blocks the terminal.** A Host started by launchd from an external or removable volume can be held by macOS before OpenSSH starts, so the sign-in panel stayed on "Waiting for OpenSSH to print the host prompt…" until it expired. On macOS the Host now checks a silent sign-in terminal after five seconds; if OpenSSH never started, the sign-in fails at once and the panel says why and what to change. Verification-code prompts also offer one-time-code autofill.

**A lost connection no longer shows as connected.** When a connection dropped while it was idle, the Machine chip in Chat stayed on "Connected" until the next command, and the Machine list always reported SSH Machines as stale. Both now follow the connection's checked state.

The licences of the packages inside the shipped files are in [third-party notices](THIRD_PARTY_NOTICES.md).

**Commands no longer ask for a new sign-in on a busy server.** Servers limit how many sessions one SSH connection may hold. When that limit was reached, OpenSSH tried a separate login for the next command, which fails on 2FA clusters although the connection is healthy. Commands and transfers now stay on the existing connection: SLOP frees idle file sessions, retries for up to about ten seconds, and otherwise says that no further session is available. It retries only when the command certainly did not start.

**Queue checks cannot reach computer use.** DSH 0.3 enables computer use by default and attaches `cua_run_code` to every Agent, past the Queue worker's tool restriction. Queue query workers now run on their own native tool root that declares only their observation tool and the structured result.

DSH 0.3 authenticates WebSocket upgrades before SLOP's own nonce and origin checks, so an event or sign-in socket without the browser's session cookie is refused.

The standalone profile no longer adds Worktrees itself. Turn on **Change requests & worktrees** on the Plugins page to create worktree Sessions; Knowledge and Queue still use the original project.

## 0.0.16, public preview

Targets DeepSeek Harness **0.2.1-rc.5** exactly; rc.3 is no longer accepted. All DSH package pins move together and no SLOP source change was required. See [upstream](UPSTREAM.md).

A new sidebar **Jobs** page lists Queue jobs from every Chat, with filters, search and grouping by Machine or Chat. It can check a job now, pause and resume checks while a Machine is offline, and edit a job's label, interval, tags, notes and whether it notifies or continues its Chat. It shows the scheduler command to stop a job but never runs it.

**Keep SSH connections alive** (Machines settings, off by default) refreshes each ready connection every 30 minutes so it outlives the 12-hour idle limit. It never starts a sign-in.

Agent behavior gains a seventh preference, *Working files*: it asks the Agent to keep its own helper scripts, dry-run output, logs and backups outside the project (or in one `_agent/` folder) and to edit project files in place rather than leave `_r2`/`.resume` copies. Presets set it too. The behavior preferences now apply to the whole Chat, not only to SLOP tools.

For a controller such as DPDispatcher or DP-GEN the Agent tracks only the controller job and reads child state from the scheduler when asked. Callback instructions moved into the queue-tracking Skill, which shortens the always-loaded prompt.

The Chat header's Machine strip no longer squeezes the title and header controls, and the always-ready local Machine chip is hidden.

## 0.0.15, first public preview

Targets DeepSeek Harness **0.2.1-rc.3** exactly. An OpenSSH socket directory removed by the OS while the Host keeps running (macOS `/tmp` cleanup, a WSL restart) is now re-created before the next connection instead of failing with `unix_listener: cannot bind to path`.

On Windows, archive components load through paths anchored beside the bundle patch so their dependencies resolve from the installed bundle. Plugin Manager displays those paths as component names.

Agent behavior now covers six preferences instead of one: *Follow-through*, *Errors*, *Before real runs*, *Checking* (how much the Agent re-verifies settled facts and gathers context), *Scope and conventions*, and *Reporting*. Presets set them together (Careful, Balanced, Autopilot), and the prompt text of any level can be edited or reset to its default. The text states that AGENTS.md, CLAUDE.md, Skills and the user's own words take precedence. Changes apply to new sessions only and do not change approvals. Existing `followThrough` values are kept; the other preferences start at the Balanced defaults.

The Queue fallback check worker can run on its own provider, model and reasoning effort through new Queue settings (`fallbackProvider`, `fallbackModel`, `fallbackReasoningEffort`). Empty values keep using the Chat's model, and the Chat and Queue delivery are unaffected.

This release includes Chat-native Machine setup and protected SSH authentication, reusable connections, approved Machine Info, remote shell and Host-relayed transfer; Markdown Knowledge for Home and the current Workspace; and Queue observation of already-submitted work.

This is the first public preview. The installation archive excludes dependency test fixtures, examples and TypeScript build caches, and retains the bundled dependencies' license notices. See [status](docs/status.md) for known limits and outstanding real-system evidence.
