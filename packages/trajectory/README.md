# Trajectory readers

Opens LAMMPS, VASP and DeePMD structures and trajectories from any `ByteSource`, compressed or not, and serves frames in any order. It knows nothing about SSH, the DOM or rendering.

```ts
import { openTrajectory, summarizeStructure } from '@dsh-slop/trajectory'

const reader = await openTrajectory(sources) // resolves once frame 0 is parsed
const last = await reader.frame(120, signal) // waits until indexing gets there
await summarizeStructure(reader.header.topology, last, { lengthUnit: reader.header.lengthUnit })
await reader.close()
```

`createTrajectoryOpener(limits)` gives the same functions with their own threads and memory limits.

## What to pass

- **One file**: one source. Format and compression are recognised from the content; the name decides only an OUTCAR whose beginning is unusual. `format` overrides the detection.
- **Restart parts**: one source per part, in the order of the run. All parts must have the same format.
- **A DeePMD system**: one source per file, named by a path that keeps the folder structure, with `/` or `\`. Extra files are ignored.

  ```text
  water/type.raw            required, exactly one
  water/type_map.raw        optional
  water/nopbc               optional and may be empty: the system has no cell
  water/set.000/coord.npy   deepmd/npy, any number of sets
  water/set.000/box.npy     required in each set unless nopbc is present
  water/set.000/energy.npy  optional
  water/coord.raw           deepmd/raw, with box.raw (unless nopbc) and optional energy.raw
  ```

  With both layouts present, `deepmd/npy` is used unless `format` is `deepmd-raw`. Several systems need several readers.

- **`elements`**: symbols by LAMMPS type, or by species order for VASP 4 files and DeePMD systems without a type map. Names in the source take precedence.

`openTrajectory` owns the sources from the call on: it closes them when it fails, and with `reader.close()`. `size` must be the size of the file when it was opened; growth after that is an error, not a follow mode. `options.signal` cancels opening only.

Frames are shared between callers. Do not change their arrays or transfer them to a worker.

## Formats

| Format | Supported | Not supported |
| --- | --- | --- |
| LAMMPS text dump | Any column order; `x`, `xu`, `xs`, `xsu` positions, preferred in that order; `element`, `typelabel` or `type`; orthogonal, tilted and general triclinic (`abc origin`) boxes; unsorted ids; atoms that come, go or change type; `ITEM: UNITS` and `ITEM: TIME` | Binary, `yaml`, `cfg`, `local` and `grid` dumps; files from before 2010 without column names |
| LAMMPS data | Styles atomic, charge, bond, angle, molecular, full, dipole, sphere, ellipsoid, hybrid; `Atom Type Labels`; element names in `Masses` comments; tilted and general cells | Other styles. Without a style comment only atomic, charge and full are recognised, and an ambiguous file is refused |
| POSCAR, CONTCAR | Scale factor, negative volume, three factors; selective dynamics; direct and Cartesian; VASP 4 without symbols | Velocities are ignored |
| XDATCAR | Fixed and changing cell, repeated headers | VASP 4 files without `Direct configuration=` |
| OUTCAR | Positions, cell and final `TOTEN` of each ionic step; elements from `VRHFIN` or `TITEL` | Forces are ignored; steps that did not converge are not marked |
| `deepmd/npy`, `deepmd/raw` | float32 and float64 in C order; energy | Mixed type, big-endian, Fortran order, `.npy.gz` |

Text formats may be gzip files, with any number of members. Lines may end in CRLF.

- Positions are never wrapped. Scaled coordinates are converted with the frame's own cell.
- Two LAMMPS types with the same element stay two species.
- Units `metal` and `real` are Å. A LAMMPS file that states no units is taken as Å with an `assumed-units` notice; any other style gives `lengthUnit: 'unknown'`.
- LAMMPS data files do not record periodicity. Their cells are reported as periodic.

## Incomplete and damaged input

- An unfinished last frame is dropped and reported as `truncated`. In plain text a last line without a newline counts as unfinished, except in single-structure files. A gzip file with a matching checksum is known to be complete.
- In restart parts of a LAMMPS dump, frames whose step an earlier part already had are dropped (`overlap-skipped`). VASP numbers its steps from 1 in every run, so all of them are kept.
- Malformed text rejects with a `TrajectoryFormatError` that names the source, the byte or line, and what was expected. A bad frame in the middle of a dump rejects when it is read, and its neighbours stay readable. The atom rows of later frames are not checked before that.
- When a transfer or a gzip stream breaks, `progress.failure` is set and frames indexed so far stay readable.

## How it works

A worker inflates and scans the sources once. For gzip it records a checkpoint about every 2 MiB of text: the bit position and the 32 KiB before it. Reading a frame inflates from the nearest checkpoint. Nothing is written to disk.

Compressed bytes stay in memory after the first pass, so a seek in a remote file needs no second transfer until the cache is full. Up to four threads decode frames. The newest request goes first, and abandoned ones are cancelled.

| Memory | Limit |
| --- | --- |
| Source bytes, for all open trajectories | 256 MiB |
| Decoded frames, for all open trajectories | 256 MiB |
| Checkpoints per trajectory | 1024, or 32 MiB; the spacing doubles when they run out |
| Bytes on their way to the indexer | 8 MiB |

A frame's text must fit in memory while it is decoded: about 13 MB for 300,000 atoms.

The inflater is part of this package. Node's zlib does not expose the bit positions a checkpoint needs, and a native addon or WebAssembly library would be another file to ship. It is about three times slower than zlib, yet the first pass still gets through about 100 MB of compressed file per second on an M-series Mac.

`dist/index.mjs` starts `dist/worker.mjs` from its own folder. Do not bundle this package into another file; install it next to the code that uses it.

## Structure summary

`summarizeStructure` returns atom counts per species, cell lengths, angles and volume, density, and the smallest interatomic distance with its two atoms. It reports measurements and does not judge them.

- The distance is exact for skewed, partly periodic and very small cells. Periodic images count, including an atom's own (`ownImage`).
- When several pairs are equally close, one of them is named, always the same one for the same frame.
- Density is left out when an element is unknown, there is no cell volume, or `lengthUnit` is `unknown`. Pass `lengthUnit` from the header: the topology and frame alone do not say it. For a slab or a molecule it is still the mass over the whole cell.

## Benchmark

```sh
pnpm build
node scripts/bench.mjs path/to/file.dump.gz --latency 77
node scripts/bench.mjs --atoms 300000
```
