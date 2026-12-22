import { WRAP_EPSILON } from './cell.ts'

/** GLSL ES 3.00. Atoms and bonds are quads whose fragments solve for the real surface, normal and depth. */

/** Texels per row of the textures that hold per-atom data for bonds. A power of two. */
export const POSITION_TEXTURE_WIDTH = 2048

/** Resolve one stored position to where it is drawn, and decide whether it is drawn at all. */
const PLACEMENT = `
precision highp float; precision highp int; precision highp sampler2D;
uniform mat4 viewMatrix, projectionMatrix;
uniform mat3 uCell, uInverse; uniform vec3 uOrigin, uWrap; uniform vec4 uClipPlane; uniform vec2 uClipRange;
uniform sampler2D uPalette; uniform float uRadiusScale, uPixels; uniform bool uPerspective;
vec3 wrapped(vec3 p) { return p - uCell * (floor(uInverse * (p - uOrigin) + ${WRAP_EPSILON.toFixed(8)}) * uWrap); }
bool clipped(vec3 p) { float f = dot(uClipPlane, vec4(p, 1.)); return f < uClipRange.x || f > uClipRange.y; }
vec4 look(float species) { return texelFetch(uPalette, ivec2(int(species), 0), 0); }
float pixelsAt(float z) { return uPerspective ? uPixels / max(1e-3, -z) : uPixels; }
const vec4 NOWHERE = vec4(2., 2., 2., 1.);
#ifdef SIMPLE
flat out float vFog; uniform float uFogStart, uFogEnd, uFogAmount;
void fogAt(float z) { vFog = clamp((-z - uFogStart) / max(1e-3, uFogEnd - uFogStart), 0., 1.) * uFogAmount; }
#else
void fogAt(float z) {}
#endif
`

const OUTPUT = `
precision highp float; precision highp int;
uniform mat4 projectionMatrix; uniform bool uPerspective;
#ifdef PICK
layout(location=0) out vec4 oId;
void surface(vec3 color, vec3 normal, int id) { oId = vec4(float(id & 255), float(id >> 8 & 255), float(id >> 16 & 255), 255.) / 255.; }
#elif defined(SIMPLE)
layout(location=0) out vec4 oColor;
flat in float vFog; uniform vec3 uFog;
// One light from the upper left and darker rims, straight in display colours: the look of the full shading without its extra passes.
void surface(vec3 color, vec3 n, int id) {
  float lit = max(0., dot(n, vec3(-.408, .561, .720)));
  vec3 shown = color * (.46 + .62 * lit) * (.66 + .34 * n.z) + smoothstep(.95, 1., lit) * .14;
  oColor = vec4(mix(shown, uFog, vFog), 1.);
}
#else
layout(location=0) out vec4 oColor;
layout(location=1) out vec4 oNormal;
// Octahedral, 16 bits per axis over two bytes: highlights on large spheres band visibly at 8 bits.
void surface(vec3 color, vec3 n, int id) {
  oColor = vec4(color, 1.);
  n /= abs(n.x) + abs(n.y) + abs(n.z);
  vec2 folded = (n.z >= 0. ? n.xy : (1. - abs(n.yx)) * (vec2(greaterThanEqual(n.xy, vec2(0.))) * 2. - 1.)) * .5 + .5;
  vec2 whole = floor(folded * 65535. + .5), high = floor(whole / 256.);
  oNormal = vec4(high, whole - high * 256.) / 255.;
}
#endif
float depthOf(float z) { return (projectionMatrix[2][2] * z + projectionMatrix[3][2]) / (projectionMatrix[2][3] * z + projectionMatrix[3][3]) * .5 + .5; }
`

/** The quad touches the near side of the sphere, so real depth is never in front of it and hidden fragments can be skipped early. */
const DEPTH = `
#ifdef CONSERVATIVE_DEPTH
layout(depth_greater) out float gl_FragDepth;
#endif
`
const EXTENSION = `
#ifdef CONSERVATIVE_DEPTH
#extension GL_EXT_conservative_depth : require
#endif
`

/** Spheres smaller than a pixel face the viewer: their normals would only be noise. */
const FLATTEN = 'smoothstep(1.6, .6, radius * pixelsAt(c.z))'

export const SPHERE_VERTEX = `${PLACEMENT}
in vec2 corner; in vec3 center; in float species;
out vec3 vRay; flat out vec3 vCenter, vColor; flat out float vRadius, vFlat; flat out int vId;
void main() {
  vec4 style = look(species); vec3 p = wrapped(center); float radius = style.a * uRadiusScale;
  gl_Position = NOWHERE;
  if (radius <= 0. || clipped(p)) return;
  vec3 c = (viewMatrix * vec4(p, 1.)).xyz;
  vCenter = c; vColor = style.rgb; vRadius = radius; vId = gl_InstanceID; vFlat = ${FLATTEN}; fogAt(c.z);
  if (uPerspective) {
    float d = length(c);
    if (d <= radius || c.z > 0.) return;
    vec3 w = c / d, right = normalize(cross(w, vec3(0., 1., 0.))), up = cross(right, w);
    vRay = w * (d - radius) + (right * corner.x + up * corner.y) * radius * sqrt((d - radius) / (d + radius)) * 1.01;
  } else vRay = c + vec3(corner, 1.) * radius;
  gl_Position = projectionMatrix * vec4(vRay, 1.);
}`

export const SPHERE_FRAGMENT = `${EXTENSION}${OUTPUT}${DEPTH}
in vec3 vRay; flat in vec3 vCenter, vColor; flat in float vRadius, vFlat; flat in int vId;
void main() {
  // Work with the offset from the ray to the centre: squares of the full distance lose too much precision.
  vec3 ray = uPerspective ? normalize(vRay) : vec3(0., 0., -1.);
  vec3 toCenter = uPerspective ? vCenter : vCenter - vRay;
  vec3 offset = toCenter - ray * dot(ray, toCenter);
  float inside = vRadius * vRadius - dot(offset, offset);
  if (inside < 0.) discard;
  vec3 normal = (-offset - ray * sqrt(inside)) / vRadius;
  gl_FragDepth = depthOf(vCenter.z + normal.z * vRadius);
  surface(vColor, normalize(mix(normal, -ray, vFlat)), vId);
}`

export const POINT_VERTEX = `${PLACEMENT}
in vec3 position; in float species;
flat out vec3 vColor; flat out float vFlat; flat out int vId;
#ifdef BALL
flat out vec2 vBall;
#endif
void main() {
  vec4 style = look(species); vec3 p = wrapped(position); float radius = style.a * uRadiusScale;
  gl_Position = NOWHERE; gl_PointSize = 1.;
  if (radius <= 0. || clipped(p)) return;
  vec3 c = (viewMatrix * vec4(p, 1.)).xyz;
  vColor = style.rgb; vId = gl_VertexID; vFlat = ${FLATTEN}; fogAt(c.z);
  gl_Position = projectionMatrix * vec4(c, 1.);
#ifdef BALL
  vBall = vec2(c.z, radius);
  // The near side again, for the early depth test.
  vec4 near = projectionMatrix * vec4(0., 0., min(c.z + radius, -1e-3), 1.);
  gl_Position.z = near.z / near.w * gl_Position.w;
#endif
  gl_PointSize = max(1.5, 2. * radius * pixelsAt(c.z));
}`

export const POINT_FRAGMENT = `${EXTENSION}${OUTPUT}
flat in vec3 vColor; flat in float vFlat; flat in int vId;
#ifdef BALL
${DEPTH}
flat in vec2 vBall;
#endif
void main() {
  vec2 q = vec2(gl_PointCoord.x, 1. - gl_PointCoord.y) * 2. - 1.; float d = dot(q, q);
  if (d > 1.) discard;
#ifdef BALL
  gl_FragDepth = depthOf(vBall.x + sqrt(1. - d) * vBall.y);
#endif
  surface(vColor, normalize(mix(vec3(q, sqrt(1. - d)), vec3(0., 0., 1.), vFlat)), vId);
}`

export const BOND_VERTEX = `${PLACEMENT}
in vec2 corner; in uvec2 atoms; in ivec4 image;
uniform sampler2D uPositions; uniform highp usampler2D uTypes;
uniform mat3 uLattice, uDual; uniform float uNearest, uBondRadius, uLongest;
out vec2 vAcross; flat out vec3 vStart, vAxis, vSide, vFront, vColorA, vColorB; flat out float vLength, vFlat;
ivec2 texel(uint i) { return ivec2(int(i) & ${POSITION_TEXTURE_WIDTH - 1}, int(i) / ${POSITION_TEXTURE_WIDTH}); }
void main() {
  gl_Position = NOWHERE;
  vec3 stored = texelFetch(uPositions, texel(atoms.x), 0).xyz, other = texelFetch(uPositions, texel(atoms.y), 0).xyz;
  float speciesA = float(texelFetch(uTypes, texel(atoms.x), 0).r), speciesB = float(texelFetch(uTypes, texel(atoms.y), 0).r);
  vec4 a = look(speciesA), b = look(speciesB);
  float covalentA = texelFetch(uPalette, ivec2(int(speciesA), 1), 0).r, covalentB = texelFetch(uPalette, ivec2(int(speciesB), 1), 0).r;
  vec3 pa = wrapped(stored), pb = wrapped(other);
  if (a.a <= 0. || b.a <= 0. || clipped(pa) || clipped(pb)) return;
  vec3 d = other - stored + uCell * vec3(image.xyz);
  // An atom may have been wrapped since the bonds were found. Rounding is exact when the cell is large.
  d -= uNearest * (uLattice * floor(uDual * d + .5));
  if (length(d) > (covalentA + covalentB) * uLongest) return;
  bool cut = image.w != 0;
  vec3 start = (viewMatrix * vec4(pa, 1.)).xyz, along = mat3(viewMatrix) * d * (cut ? .5 : 1.);
  float size = length(along); vec3 axis = along / size;
  vec3 view = uPerspective ? -normalize(start + along * .5) : vec3(0., 0., 1.);
  vec3 side = cross(axis, view); float across = length(side);
  if (across < 1e-3) return;
  side /= across;
  vec3 front = cross(side, axis);
  float lean = min(abs(dot(view, axis)) / max(.05, dot(view, front)), 4.) * uBondRadius;
  float t = corner.x > 0. ? size + lean : -lean;
  vec3 p = start + axis * t + side * corner.y * uBondRadius;
  if (uPerspective && p.z > -1e-3) return;
  vAcross = vec2(t, corner.y); vStart = start; vAxis = axis; vSide = side; vFront = front; vLength = size;
  vColorA = a.rgb; vColorB = cut ? a.rgb : b.rgb;
  vFlat = smoothstep(1.6, .6, uBondRadius * pixelsAt(start.z)); fogAt(start.z);
  gl_Position = projectionMatrix * vec4(p, 1.);
}`

export const BOND_FRAGMENT = `${OUTPUT}
in vec2 vAcross; flat in vec3 vStart, vAxis, vSide, vFront, vColorA, vColorB; flat in float vLength, vFlat;
uniform float uBondRadius;
void main() {
  vec3 plane = vStart + vAxis * vAcross.x + vSide * vAcross.y * uBondRadius;
  vec3 view = uPerspective ? -normalize(plane) : vec3(0., 0., 1.);
  float rise = sqrt(max(0., 1. - vAcross.y * vAcross.y)), lean = dot(view, vAxis), towards = dot(view, vFront);
  float travel = rise * uBondRadius / max(.05, towards), t = vAcross.x + travel * lean;
  vec3 normal = vSide * vAcross.y + vFront * rise;
  if (t < 0.) discard;
  if (t > vLength) {
    // Past the end of a cut bond the flat face may still be in sight.
    if (lean < 1e-3) discard;
    travel = (vLength - vAcross.x) / lean;
    float across = travel * towards / uBondRadius;
    if (across * across > rise * rise) discard;
    normal = vAxis; t = vLength;
  }
  gl_FragDepth = depthOf(plane.z + view.z * travel);
  // Bonds hide atoms from the pointer but are not atoms.
  surface(t < vLength * .5 ? vColorA : vColorB, normalize(mix(normal, view, vFlat)), 0xffffff);
}`

export const SCREEN_VERTEX = `
precision highp float;
in vec3 position; out vec2 vUv;
void main() { vUv = position.xy * .5 + .5; gl_Position = vec4(position.xy, 0., 1.); }`

/** View position of a texel. Works for any projection, including the shifted ones used for sub-pixel samples. */
const RECONSTRUCT = `
precision highp float; precision highp int; precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uDepth, uNormal; uniform mat4 uUnproject; uniform vec2 uTexel;
float depthAt(vec2 uv) { return textureLod(uDepth, uv, 0.).r; }
float viewZ(float depth) { float d = depth * 2. - 1.; return (uUnproject[2][2] * d + uUnproject[3][2]) / (uUnproject[2][3] * d + uUnproject[3][3]); }
vec3 normalAt(vec2 uv) {
  vec4 bytes = floor(textureLod(uNormal, uv, 0.) * 255. + .5);
  vec2 f = (bytes.xy * 256. + bytes.zw) / 65535. * 2. - 1.;
  vec3 n = vec3(f, 1. - abs(f.x) - abs(f.y));
  if (n.z < 0.) n.xy = (1. - abs(n.yx)) * (vec2(greaterThanEqual(n.xy, vec2(0.))) * 2. - 1.);
  return normalize(n);
}
vec3 viewAt(vec2 uv, float depth) { vec4 p = uUnproject * vec4(uv * 2. - 1., depth * 2. - 1., 1.); return p.xyz / p.w; }
`

/** Horizon-style occlusion on a spiral that covers both the contact between neighbours and wider cavities. */
export const OCCLUSION_FRAGMENT = `${RECONSTRUCT}
uniform int uTaps; uniform float uReach, uPixels, uMaxPixels, uTurn; uniform bool uPerspective;
out float oOcclusion;
void main() {
  float depth = depthAt(vUv);
  if (depth >= 1.) { oOcclusion = 1.; return; }
  vec3 p = viewAt(vUv, depth), n = normalAt(vUv);
  float scale = uPerspective ? uPixels / max(1e-3, -p.z) : uPixels;
  float pixels = clamp(uReach * scale, 5., uMaxPixels), reach = pixels / scale;
  p += n * reach * .01;
  float turn = (fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(.06711056, .00583715)))) + uTurn) * 6.2831853;
  float sum = 0.;
  for (int i = 0; i < uTaps; i++) {
    float f = (float(i) + .5) / float(uTaps), angle = turn + float(i) * 2.39996323;
    // Denser near the centre, where contact shadows are.
    vec2 uv = vUv + vec2(cos(angle), sin(angle)) * pow(f, 1.4) * pixels * uTexel;
    vec3 v = viewAt(uv, depthAt(uv)) - p;
    float d2 = dot(v, v), l = sqrt(d2) + 1e-4;
    sum += max(0., dot(v, n) / l - .12) * (1. - smoothstep(.35, 1.6, l / reach));
  }
  oOcclusion = clamp(1. - 2.5 * sum / float(uTaps), 0., 1.);
}`

/** Smooths occlusion across a small window without crossing depth edges. */
export const BLUR_FRAGMENT = `${RECONSTRUCT}
uniform sampler2D uOcclusion; uniform vec2 uStep; uniform float uTolerance;
out float oOcclusion;
void main() {
  float depth = depthAt(vUv);
  if (depth >= 1.) { oOcclusion = 1.; return; }
  float z = viewZ(depth), sum = textureLod(uOcclusion, vUv, 0.).r, total = 1.;
  for (int i = -2; i <= 2; i++) {
    if (i == 0) continue;
    vec2 uv = vUv + uStep * float(i);
    float w = max(0., 1. - abs(viewZ(depthAt(uv)) - z) / uTolerance);
    sum += textureLod(uOcclusion, uv, 0.).r * w; total += w;
  }
  oOcclusion = sum / total;
}`

export const SHADE_FRAGMENT = `${RECONSTRUCT}
uniform sampler2D uColor, uOcclusion;
uniform vec3 uBackground, uFog; uniform float uBackgroundAlpha, uFogStart, uFogEnd, uFogAmount, uEdgeDepth, uEdge; uniform bool uDark; uniform vec2 uEdgeStep;
out vec4 oColor;
vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(.04045, c)); }
vec3 toDisplay(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 0.), vec3(1. / 2.4)) - .055, step(.0031308, c)); }
void main() {
  float depth = depthAt(vUv);
  if (depth >= 1.) { oColor = vec4(uBackground, 1.) * uBackgroundAlpha; return; }
  vec3 albedo = toLinear(textureLod(uColor, vUv, 0.).rgb), n = normalAt(vUv);
  float ao = textureLod(uOcclusion, vUv, 0.).r, z = viewZ(depth);

  // Soft key from the upper left, a weak fill opposite, and sky-to-ground ambient. A lit, unoccluded face returns its own colour.
  const vec3 KEY = vec3(-.408, .561, .720), FILL = vec3(.65, -.25, .72);
  float key = max(0., (dot(n, KEY) + .22) / 1.22), fill = max(0., dot(n, FILL));
  float sky = n.y * .5 + .5;
  // Light bounces between neighbours, so crevices keep their hue instead of turning black (Jimenez et al. 2016).
  vec3 a = 2.0404 * albedo - .3324, b = -4.7951 * albedo + .6417, c = 2.7552 * albedo + .6903;
  vec3 open = max(vec3(ao), ((ao * a + b) * ao + c) * ao);
  vec3 light = open * mix(.16, .42, sky) + mix(open, vec3(1.), .12) * (key * key * .36 + key * .40) + open * fill * .10;
  float gloss = pow(max(0., dot(n, normalize(KEY + vec3(0., 0., 1.)))), 48.) * ao;
  // Surfaces turning away darken slightly, which outlines pale atoms on a pale page.
  float facing = 1. - clamp(n.z, 0., 1.);
  vec3 color = albedo * light * (1. - (uDark ? .12 : .30) * facing * facing * facing) + gloss * (uDark ? .10 : .13);

  // A thin line where one atom passes in front of another.
  float step1 = 0.;
  for (int i = 0; i < 4; i++) {
    vec2 o = i == 0 ? vec2(1., 0.) : i == 1 ? vec2(-1., 0.) : i == 2 ? vec2(0., 1.) : vec2(0., -1.);
    step1 = max(step1, viewZ(depthAt(vUv + o * uEdgeStep)) - z);
  }
  color *= 1. - uEdge * smoothstep(.35, 1.4, step1 / uEdgeDepth);

  vec3 shown = toDisplay(color);
  float fog = clamp((-z - uFogStart) / max(1e-3, uFogEnd - uFogStart), 0., 1.);
  oColor = vec4(mix(shown, uFog, fog * uFogAmount), 1.);
}`

/** Copies, and optionally smooths, stair-stepped edges for frames that are too short-lived to accumulate (after Lottes' FXAA). */
export const PRESENT_FRAGMENT = `
precision highp float; precision highp sampler2D;
in vec2 vUv; uniform sampler2D uColor; uniform vec2 uTexel; uniform float uWeight; uniform bool uSmooth;
out vec4 oColor;
float luma(vec4 c) { return dot(c.rgb, vec3(.299, .587, .114)) + c.a * .5; }
vec4 at(vec2 o) { return textureLod(uColor, vUv + o * uTexel, 0.); }
void main() {
  vec4 color = at(vec2(0.));
  if (uSmooth) {
    float m = luma(color), nw = luma(at(vec2(-.5, .5))), ne = luma(at(vec2(.5, .5))), sw = luma(at(vec2(-.5, -.5))), se = luma(at(vec2(.5, -.5)));
    float low = min(m, min(min(nw, ne), min(sw, se))), high = max(m, max(max(nw, ne), max(sw, se)));
    if (high - low > max(.03, high * .08)) {
      vec2 dir = vec2((sw + se) - (nw + ne), (nw + sw) - (ne + se));
      dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + max((nw + ne + sw + se) * .03, .008)), -6., 6.);
      vec4 near = .5 * (at(dir * -.1667) + at(dir * .1667)), wide = near * .5 + .25 * (at(dir * -.5) + at(dir * .5));
      float l = luma(wide); color = l < low || l > high ? near : wide;
    }
  }
  oColor = vec4(color.rgb, color.a) * uWeight;
}`

/**
 * Lines and rings on top of the shaded picture, in CSS pixels, faded where atoms cover them.
 * `mode` 0: view-space segment. 1: segment already in CSS pixels from the canvas centre. 2: ring around a view-space sphere.
 */
export const OVERLAY_VERTEX = `
precision highp float;
uniform mat4 projectionMatrix; uniform vec2 uViewport, uShift; uniform float uPixels; uniform bool uPerspective;
in vec2 corner; in vec3 a, b; in vec4 color; in vec4 shape;
out vec2 vLocal; out float vZ; flat out vec4 vColor, vShape; flat out float vLength;
void main() {
  float width = shape.x, mode = shape.w; vec2 half_ = uViewport * .5;
  vColor = color; vShape = shape;
  if (mode > 1.5) {
    vec4 clip = projectionMatrix * vec4(a, 1.);
    float radius = b.x * (uPerspective ? uPixels / max(1e-3, -a.z) : uPixels) + b.y, reach = radius + width + 1.;
    vLocal = corner * reach; vLength = radius; vZ = a.z + b.x;
    gl_Position = uPerspective && a.z > -b.x ? vec4(2., 2., 2., 1.) : vec4(clip.xy + corner * reach / half_ * clip.w, 0., clip.w);
    return;
  }
  vec4 p = projectionMatrix * vec4(a, 1.), q = projectionMatrix * vec4(b, 1.);
  vec2 s = mode > .5 ? a.xy : p.xy / p.w * half_, e = mode > .5 ? b.xy : q.xy / q.w * half_;
  if (mode > .5) { s += uShift; e += uShift; }
  vec2 along = e - s; float size = max(length(along), 1e-4); along /= size;
  float reach = width * .5 + 1., t = corner.x > 0. ? size + reach : -reach;
  vLocal = vec2(t, corner.y * reach); vLength = size;
  // Depth is linear on screen as 1/z in perspective and as z otherwise.
  float k = clamp(t / size, 0., 1.);
  vZ = uPerspective && mode < .5 ? 1. / mix(1. / a.z, 1. / b.z, k) : mix(a.z, b.z, k);
  gl_Position = vec4((s + along * t + vec2(-along.y, along.x) * vLocal.y) / half_, 0., 1.);
}`

export const OVERLAY_FRAGMENT = `
precision highp float; precision highp sampler2D;
uniform sampler2D uDepth; uniform mat4 uUnproject; uniform vec2 uResolution; uniform float uRatio, uBias;
in vec2 vLocal; in float vZ; flat in vec4 vColor, vShape; flat in float vLength;
out vec4 oColor;
void main() {
  float width = vShape.x, dash = vShape.y, hidden = vShape.z, distance_;
  if (vShape.w > 1.5) distance_ = abs(length(vLocal) - vLength);
  else { vec2 q = vec2(max(0., max(-vLocal.x, vLocal.x - vLength)), vLocal.y); distance_ = length(q); }
  float alpha = clamp((width * .5 - distance_) * uRatio + .5, 0., 1.) * vColor.a;
  if (dash > 0.) alpha *= clamp((abs(fract(vLocal.x / (dash * 2.)) - .5) * dash * 2. - dash * .5) * uRatio + .5, 0., 1.);
  if (hidden < 1.) {
    float d = textureLod(uDepth, gl_FragCoord.xy / uResolution, 0.).r;
    if (d < 1.) {
      float n = d * 2. - 1., z = (uUnproject[2][2] * n + uUnproject[3][2]) / (uUnproject[2][3] * n + uUnproject[3][3]);
      if (z > vZ + uBias) alpha *= hidden;
    }
  }
  if (alpha <= 0.) discard;
  oColor = vec4(vColor.rgb, 1.) * alpha;
}`
