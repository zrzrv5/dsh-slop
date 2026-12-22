# Trajectory UI

React components for looking at atomistic trajectories. They read a `TrajectoryClient` and draw through a `CreateAtomView`, both from `@dsh-slop/workbench-contract`. They know nothing about SSH, file formats or three.js.

```tsx
import { createAtomView, measureDistance } from '@dsh-slop/atom-view'
import { TrajectoryFigure, TrajectoryViewer } from '@dsh-slop/trajectory-ui'

// Sidebar. Give it a parent with a height; it fills it.
<TrajectoryViewer
  source={{ status: 'ready', client }}
  name="Run.dump.gz" machine="cluster" locale="zh-CN"
  createAtomView={createAtomView} measureDistance={measureDistance}
  initialState={saved} onStateChange={save}
  onRetry={reopen} onSignIn={signIn}
/>

// Chat. A still picture until it is pressed.
<TrajectoryFigure
  source={{ status: 'ready', client }}
  caption="Melt at 1200 K" frame={300}
  createAtomView={createAtomView}
  onOpenInSidebar={state => openViewer(state)}
/>
```

- `source` is `empty`, `loading`, `error` or `ready`. Error codes are those of the Machine contract plus `unreadable` and `no-frames`.
- The caller opens and closes the client. The components only subscribe to it.
- Keep `source`'s client, `createAtomView` and `measureDistance` stable between renders. A new client keeps the frame, camera, settings and selection, for example when a file has grown. Give a different file a new React `key`. A new `createAtomView` starts a new view.
- `onStateChange` reports frame, camera and settings a moment after they change. Pass the same object back as `initialState`. A frame that is not indexed yet is reached once it is.
- `onRetry` is called when opening fails or reading stops part-way.
- A figure is as high as `--stv-figure-height`, by default 160 px in a narrow container and 200 px in a wider one. In 3D it grows to at most 45% of the visible height. `summary` replaces the line below its caption, and `actions` adds buttons beside the one that opens the sidebar.
- The quality setting (Automatic, Best, Fast) is kept in this browser and holds for every viewer and figure.
- One figure is live at a time. It frees its WebGL context when it leaves the screen or another figure starts.
- Colours come from DSH's theme variables and follow `body[data-ds-dark-theme]`; `theme` overrides that. Styles are scoped and added to the page on import.

Playback keeps time. When frames arrive too slowly, it skips some and shows the real rate. Frames are cached up to `cacheBytes` (192 MB in the viewer, 64 MB in a figure).

The model is fitted into the area that the panels leave free. The lengths of a, b and c stand beside the outline of the cell and are hidden where there is no room. When atoms are selected, the view fits again above their card, but only while nobody has moved the camera.

Keys, while the viewer has focus: Space plays, Left and Right step, Page Up and Page Down move ten frames, Home and End jump. Shift with arrows rotates, `+` and `-` zoom, `X` `Y` `Z` `0` set the view, `F` fits it, Escape clears the selection.

## Development

```sh
pnpm --filter @dsh-slop/trajectory-ui test
pnpm --filter @dsh-slop/trajectory-ui demo   # http://127.0.0.1:5199, lists its URL parameters by example
```

`src/player.ts` owns the playhead, requests and cache. `src/AtomStage.tsx` is the only place that touches a view. `src/messages.ts` holds all text, `src/tokens.module.css` all colours.
