# Workbench

The workbench lets a person check a simulation's inputs and outputs without leaving DSH: browse and edit files on a Machine, open a terminal there, and view structures and trajectories. It lowers the cost of finding a real mistake; it does not judge results. Status: in development for 0.1.0.

## Packages

| Package | Owns | Must not contain |
| --- | --- | --- |
| `workbench-contract` | Shared types, frame codec, mock trajectory | Implementations |
| `execution` (`src/remote-io/`) | `MachineFiles` and `MachineTerminals` over existing connections | UI, trajectory formats |
| `trajectory` | LAMMPS, VASP and DeePMD readers over `ByteSource`, `.gz` index | SSH, DOM, rendering |
| `atom-view` | three.js renderer behind `AtomView` | React, file formats, network |
| `trajectory-ui` | Viewer for the sidebar and Chat over `TrajectoryClient` and `AtomView` | Parsing, SSH |
| `workbench` | Host routes, DSH registration, files, editor, terminal launcher | Copies of the packages above |

Dependencies point from `workbench` down to `workbench-contract`. `trajectory`, `atom-view` and `execution` never import each other. A change to `workbench-contract` is agreed with the coordinator first, because every package compiles against it.

## Rules

- **One connection.** Files, terminals and the Agent use the Machine's existing authenticated connection. Nothing here starts another SSH login, stores a credential, or answers a prompt. When no connection is ready, operations fail with `not-connected` and the UI leads to the existing sign-in.
- **Nothing installed remotely.** Remote work is SFTP and one interactive shell. No daemon, helper, temporary index or decompressed copy is left on a Machine. A save may use one temporary file beside its target and removes it on failure.
- **`.gz` is read directly.** Compressed bytes cross the network; inflating and parsing happen on the Host in one stream, never through a decompressed file. Random access uses checkpoints recorded while scanning.
- **First frame first.** The viewer draws frame 0 as soon as it is parsed and shows byte progress while indexing continues.
- **Bounded memory.** Neither Host nor browser keeps a whole long trajectory. Both keep a byte-bounded window around the playhead.
- **Edits never overwrite silently.** Every save carries the version that was read. A mismatch writes nothing and opens a comparison.
- **Browsing stays responsive.** Directory listing and terminal input are not queued behind bulk reads, and superseded reads are cancelled.
- **Portable.** macOS, Linux and Windows Hosts; no compiled native addon. macOS and Linux use OpenSSH, Windows uses `ssh2`. WebAssembly is allowed where plain JavaScript cannot do the job.
- **Public DSH APIs only.** DSH's file tree, sidebar tabs, theme tokens and terminal are reused, not copied or patched.

## Terminal

DSH's own sidebar terminal provides the UI, reconnection, themes and phone input. At startup the workbench writes a small launcher, `workbench/Machine terminal` in the SLOP data directory (`Machine terminal.cmd` on Windows), and the bundle offers it to DSH's terminal controller through the public `shellCandidates` setting. DSH starts a shell by path without arguments, so the launcher file names Node, the relay program and the socket. The relay joins its PTY to that socket, and the Host connects the socket to `MachineTerminals`.

- The launcher file and socket are owner-only and are removed when the workbench stops. The launcher also carries a random token. Windows named pipes have no owner-only directory, so there the token alone admits a launcher.
- **Open terminal here** first tells the Host, in an authenticated request, which Machine and folder the Session's next launcher opens. That target is used once and expires after a minute. A launcher without a target lists the connected Machines.
- A launcher opens a shell only on a Machine that is already connected. A lost connection leaves the output on screen and offers the same folder again.
- Files, terminals and the Agent share eight sessions per connection. At most four are terminals, so files and the Agent always have room. `busy` offers a retry and never a sign-in. A server may allow fewer sessions. A command of the Agent then takes over unused file channels or waits a few seconds, but it never closes a terminal or an open file.

Tested on macOS only. The Windows and Linux launchers have unit tests for their text but have not run there.

## Editor

Text is edited in CodeMirror, loaded when the first file opens. The Host reads a file as text plus its encoding and line ending, and lines that end differently from the rest stay visible in the document, so an unchanged line is written back byte for byte. A save sends the version that was read. When the file changed meanwhile, the editor shows the two versions and writes only what the person then saves. A save that lost its connection is checked against the Machine before it is repeated.

Open documents belong to their tab, not to the visible component, so hiding a tab or losing the connection keeps unsaved text. A browser reload does not: the browser asks before leaving.

## Trajectories

A page opens trajectories over one WebSocket with the same admission as the other routes. Separate HTTP requests would share the browser's six connections with DSH.

- The Host opens the files through `MachineFiles` and keeps one reader for everybody who asks for the same files in the same version. A reader closes ten seconds after its last viewer. All readers share one cache of 256 MB for file bytes and one of 96 MB for frames.
- A file holds an SSH session only while it is read and for five seconds after. The next read opens it again and refuses a file that was replaced, shortened or rewritten.
- Frames up to 20,000 atoms travel as float32, larger ones on a 16-bit grid. A page that reads slowly gets fewer frames, not a queue. Requests that the page no longer needs are cancelled.
- A lost connection keeps loaded frames usable. The page reconnects by itself and continues in the same version. If the files were replaced, it says so, keeps what it has, and loads the new version only when asked.
- A running job appends to its dump, so growth is normal. What was opened is a snapshot: its size and a digest of its first 4 KiB and last 64 KiB. A longer file with the same digest is read up to the old size, and the viewer offers the new frames. Growth is noticed when a file is opened again, and by a check once a minute while its viewer is visible. The check asks for attributes only, uses a free session and gives it back at once. Replacing a file by a longer one with the same beginning and the same bytes at the old end looks like growth; that is right for a job whose dump is copied over again and again. Image folders and DeePMD systems keep no digest, so there every change counts as a replacement, and sets of more than 100 files are not checked.
- A last frame that is still being written is left out. That is a routine notice, not a damaged file.
- A path can be one file, a folder with NEB images (`00`, `01`, …; `CONTCAR` before `POSCAR`) or a DeePMD system. Restart parts are ordered by their first step.

A request names a file on a saved Machine (`MachinePath`) or on the Host (`HostPath`). For the Host it carries only the Session's id and a path. The Host asks DSH for that Session's workspace; it never takes one from the browser or from tool arguments, and refuses a Session that is not open. The real path must lie inside the real workspace on every access, so a link that leads out is refused, and only ordinary files are opened, for reading. This works while Machine is off. On the Host a file is opened from Chat only: DSH's own file tree has no entry for the viewer.

## Viewer

The model gets the screen. One line names the file and its format. Pressing it opens the Data section of the controls, which holds Machine, atoms, cell, parts and notes. Only a lost connection, a reading that stopped or a failed frame puts a message over the model. A file that ends inside a frame is normal while a run is writing, so it is a note, marked by a dot on the name.

- **Cell.** The lengths of a, b and c stand beside the outline of the cell and belong to the Cell switch. An edge that is short on screen, points at the viewer or has no room beside it gets none. Angles are in the Data section. A copied image contains the same labels.
- **Another client.** When the page replaces the client of an open viewer or figure, for example because a run has written more, the frame, camera, settings and selection stay. A shorter trajectory shows its last frame. A different file needs a new component `key`.
- **Quality.** Automatic, Best or Fast is chosen in the controls and kept in `localStorage`, because it depends on the device and not on the Host. It also holds for Chat. Fast draws atoms in one pass at one pixel per CSS pixel, without occlusion or accumulation. Automatic lowers resolution and occlusion while frames come late because of the GPU, and ends at the shading of Fast. It returns to a level that failed only after a growing number of frames and gives up after three failures, so the picture does not flicker. Time comes from `fenceSync`, or from the pace of frames where that fails, never from timer queries.

## Chat

`slop_structure_view` shows one frame to the person. The Agent gets what opening the frame gives anyway: atom counts, cell, frames found and routine notices as codes. It computes nothing more; the Agent does its own analysis when it needs numbers. No picture goes to the model and the Host renders nothing. The tool never says that a structure is correct or that somebody looked at it.

The card is a node of its own in the conversation, not a row in `tool.call.toolview`: DSH folds the tool rows of a finished turn, and the card has to stay visible. The tool call keeps its ordinary row.

The card is a picture, a title and one line with the atom count and the count per type. Icon buttons open the sidebar and the folder; the folder's label names the Machine and path. The picture is 160 px high in a narrow Chat, 200 px in a wider one and 120 px where little height is left, for example above a keyboard. That place is kept while the card loads. In 3D the card may take 45% of the visible Chat, and it shrinks again when 3D stops. One more line appears only when the picture would mislead or is missing: file replaced, unreadable or not connected.

The card opens its file when it comes near the screen and draws a still image. WebGL starts only when the picture is pressed. Browsers limit live WebGL contexts, so at most one Chat viewer is live and leaving it disposes the context. The card keeps the snapshot it was made from, so it shows the same frames when the file has grown.

## Layouts to support

Every surface is checked at 1440×900, 1280×800, a 420 px sidebar pane, 820×1180, 390×844, and iPhone Duo closed, half open and open, in light and dark, with keyboard only and with reduced motion. Combinations: files, editor, terminal and viewer each alone; files with editor; viewer with terminal; each of them while the Machine connection is lost. States: empty, loading, first frame only, truncated source, permission denied, very long names, and more atoms than the target device handles smoothly.

## Targets

| Case | Target |
| --- | --- |
| First frame, 31,000-atom `.gz` over a 77 ms link | under 1 s |
| Playback of 300,000 atoms already on the client, Apple M-series | 60 fps |
| Seek to any indexed frame of a 1 GB `.gz` on the Host | under 300 ms |
| Listing a 2,000-entry directory while a trajectory loads | under 500 ms plus one round trip |

These are goals to measure against, not results.
