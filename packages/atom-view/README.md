# @dsh-slop/atom-view

Draws atoms on a canvas with three.js and WebGL2. It has no framework, no network access and no knowledge of files or trajectories; it implements `AtomView` from `@dsh-slop/workbench-contract`.

```ts
import { createAtomView, measureDistance } from '@dsh-slop/atom-view'

const view = createAtomView(canvas, { theme: 'dark', representation: 'spheres' }) // throws without WebGL2
view.setTopology(topology, { fit: true })
view.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio) // call again whenever these change
view.setFrame(frame)
const hit = await view.pick(event.offsetX, event.offsetY)
view.dispose() // frees the GPU at once; the canvas cannot be used again
```

## Behaviour worth knowing

- **Input.** Drag orbits about z. Shift-drag, right-drag, middle-drag or two fingers pan. Wheel and pinch zoom to the pointer. A drag never ends in a `click`, so a click listener can pick safely. Reduced motion turns off the glide and camera animation.
- **Positions.** `pick` returns the stored position. With `wrap` the atom may be drawn in another cell; `project` returns where it is drawn, or `null` when it is hidden, clipped or off the canvas. Bonds hide atoms from `pick`.
- **Distances.** `measureDistance` finds the true nearest image, including in strongly skewed cells where rounding fractional coordinates does not. The line between selected atoms uses the same image and ends in a small ring where no atom is drawn there.
- **Bonds.** Two atoms bond within 1.2 times the sum of their covalent radii (1.1 Å for unknown elements). Metals bond with each other only when every species is a metal. A bond through a cell face becomes two halves. This is a drawing rule, not chemistry. The search runs in a worker made from a blob; where the page's policy blocks that, it runs in short slices on the main thread. During playback, bonds may be a frame or more behind the atoms.
- **Quality.** Nothing is drawn while nothing changes. `auto` starts near the best level, lowers resolution and occlusion only when the GPU causes late frames, and ends at the simple shading of `fast` if that is not enough. It stops retrying a level that failed three times. Once the view is still, it averages up to 16 samples. `fast` draws spheres in one pass without occlusion or averaging, at one pixel per CSS pixel; `high` never lowers anything.
- **Insets.** `fit` and the axis indicator keep to the part of the canvas that `insets` leave free. Changing insets alone does not move the camera.
- **Capture.** PNG at the canvas size times `scale`, limited to 16 megapixels. Waits for running bond searches.
- **Lost context.** The view redraws itself after a restore. Meanwhile `pick` returns `null` and `capture` rejects.

## How it draws

Each atom is one instanced quad; the fragment shader finds the sphere and writes its real depth, so atoms, bonds, clipping and picking agree at every pixel. Colour, normals and depth go into a G-buffer, then occlusion, one lighting pass and a sharpening pass. Wrapping and clipping run in the vertex shader; `src/placement.ts` repeats them on the CPU, and the two must stay the same.

WebGLRenderer was chosen over WebGPURenderer. WebGL2 has to work everywhere, all the shaders are GLSL, and three.js alone would grow from 125 KiB to 212 KiB gzip. Instanced quads need no compute shaders. We did not benchmark WebGPU.

## Demo

`node demo/serve.mjs [port]` from this folder, then open the printed address. Options are listed at the top of `demo/main.ts`, for example `?atoms=300000&triclinic=1&theme=dark&play=1`. `node demo/serve.mjs --size` prints the bundle size. The demo is not shipped.

## Limits

- At most 16,777,215 atoms, the range of a pick id.
- Coordinates are 32-bit floats, as in the contract.
- One view uses one WebGL context, and browsers allow about 16. Dispose views that are not visible.
