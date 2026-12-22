# @dsh-slop/workbench

Machine files, a text editor and Machine terminals inside DSH's sidebar.

| Part | Path |
| --- | --- |
| Host routes over `MachineFiles`, terminal relay | `src/host/` |
| The program DSH starts as a shell | `src/launcher/` |
| Files tab, file tab, comparison | `src/client/` |
| CodeMirror, a separate script loaded with the first file | `src/client/editor/` |

SSH, SFTP and connection limits belong to `@dsh-slop/execution` and arrive through the `slopMachineIo` service of the Machine component. While Machine is off, routes answer `machine-off` and the tabs say so.

- Routes are `POST /dsh-slop/workbench/<operation>` with the same nonce, Origin and size checks as other SLOP routes. Paths travel in JSON bodies. Bytes of a name that are not UTF-8 appear as lone surrogates and show as `\xNN`.
- A save carries the version that was read. A mismatch writes nothing.
- `files` and `terminal` in the component's configuration turn each part off.

The design and its limits are in [docs/internals/workbench.md](../../docs/internals/workbench.md).

```sh
pnpm --filter @dsh-slop/workbench build
./node_modules/.bin/vitest run packages/workbench/
```
