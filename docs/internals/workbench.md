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

A small launcher program is offered to DSH's terminal controller through its public `shellCandidates` setting, so DSH's own sidebar terminal provides the UI, reconnection, themes and phone input. The launcher only relays its PTY to a local socket owned by SLOP (a named pipe on Windows), and the Host connects that socket to `MachineTerminals`. A trial in a throwaway home confirmed output, input, Ctrl-C, resize and exit on macOS; Windows is not yet tested.

The socket is owner-only and its requests carry the DSH Session id. A launcher may only open a shell on a Machine that is already connected.

## Chat

The Chat viewer is a tool card in the public `tool.call.toolview` slot, like the Remote Shell card. It shows a still image and starts WebGL only after a click. Browsers limit live WebGL contexts, so at most one Chat viewer is live and leaving it disposes the context.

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
