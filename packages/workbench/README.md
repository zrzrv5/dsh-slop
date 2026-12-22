# @dsh-slop/workbench

Machine files, a text editor, Machine terminals and a structure viewer inside DSH's sidebar and Chat.

| Part | Path |
| --- | --- |
| Host routes over `MachineFiles`, terminal relay | `src/host/` |
| Trajectories over `@dsh-slop/trajectory`, and the Agent tool | `src/host/trajectory/`, `src/host/structure-tool.ts` |
| Read-only files of a Session's workspace on the Host | `src/host/host-files.ts` |
| The program DSH starts as a shell | `src/launcher/` |
| Files tab, file tab, comparison | `src/client/` |
| CodeMirror, a separate script loaded with the first file | `src/client/editor/` |
| Connection to the trajectories, viewer tab, Chat card | `src/client/trajectory/` |
| three.js viewer, a separate script loaded with the first structure | `src/client/trajectory/chunk.ts` |

SSH, SFTP and connection limits belong to `@dsh-slop/execution` and arrive through the `slopMachineIo` service of the Machine component. While Machine is off, routes answer `machine-off` and the tabs say so; structures in a Session's own workspace on the Host still open.

- Routes are `POST /dsh-slop/workbench/<operation>` with the same nonce, Origin and size checks as other SLOP routes. Paths travel in JSON bodies. Bytes of a name that are not UTF-8 appear as lone surrogates and show as `\xNN`.
- A save carries the version that was read. A mismatch writes nothing.
- Trajectories travel over one WebSocket, `/dsh-slop/workbench/trajectory`, which needs the nonce as a protocol and an Origin.
- `slop_structure_view` shows a structure to the person and returns what its file states. It never says that a structure is correct.
- `files`, `terminal` and `viewer` in the component's configuration turn each part off. Without `viewer` the tool is not registered.

The design and its limits are in [docs/internals/workbench.md](../../docs/internals/workbench.md).

```sh
pnpm --filter @dsh-slop/workbench build
./node_modules/.bin/vitest run packages/workbench/
```
