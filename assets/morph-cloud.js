/**
 * morph-cloud.js — a morphing point-cloud hero for three.js (r150+).
 *
 *   import { createMorphCloud } from './morph-cloud.js';
 *   const cloud = createMorphCloud(document.getElementById('hero-cloud'), { autoMorph: 7000 });
 *
 * Thousands of points morph between shapes on the GPU. Each point bursts outward
 * and settles back, with a staggered delay. Neighbour "synapse" lines fade out with
 * the old shape and fade in with the new one. The canvas is transparent, so the
 * page background shows through. Rendering pauses while the canvas is off-screen.
 */
import * as THREE from 'three';

export const DEFAULTS = {
  shapes: ['crystal', 'sphere', 'knot', 'wave', 'nebula'], // built-ins, or { name, source }
  fit: 'contain',         // 'contain' = shape in the middle; 'banner' = stretched across the full width
  count: null,            // points; null → contain 6000/3500, banner 9000/4500 (desktop/narrow)
  links: null,            // neighbour lines; null → 35% of count
  linkDistance: null,     // max line length; null → 0.22 contain, 0.15 banner (shapes normalised to radius 1.4)
  radius: 1.4,
  palette: 'ice',         // a PALETTES name or up to 8 colours
  colorMode: 'random',    // 'random' = each point keeps one colour; 'sweep' = gradient across the screen that drifts
  sweepSpeed: 0.03,       // palette cycles per second in sweep mode
  lineColor: null,        // null = lines take the point colours; or a fixed colour
  lineOpacity: 0.22,
  pointSize: 2.4,         // px at the default camera distance
  scatter: 0.55,          // how far points burst out mid-morph
  morphDuration: 2.2,     // seconds
  autoMorph: 7000,        // ms between automatic morphs; 0 = off
  rotateSpeed: 0.12,      // rad/s
  fireflies: 36,          // soft bokeh lights; 0 = off
  fireflyColors: ['#7fd1ff', '#ff9de2', '#ffe08a', '#9dffb5', '#b8a2ff'],
  interactive: true,      // click = next shape, pointer = parallax
  offset: [0, 0],         // [x, y] world units, or (width, height) => [x, y]
  cameraDistance: 4.2,
  fov: 45,
  seed: 7,
};

export const PALETTES = {
  ice: ['#7cc4ff', '#bfe6ff', '#ffffff', '#9fd8ff', '#b8a2ff'],
  // fluorescent, ordered so the sweep gradient flows pink → orange → yellow → lime → cyan → violet
  neon: ['#ff2bd6', '#ff7a00', '#fff200', '#b6ff00', '#00f0ff', '#8f5cff'],
  acid: ['#b6ff00', '#00ff9c', '#00f0ff', '#fff200'],
  sunset: ['#ff2bd6', '#ff3864', '#ff7a00', '#ffd319'],
};

/* ------------------------------------------------------------------ shaders */

const MORPH_GLSL = /* glsl */ `
  uniform float uProgress;
  uniform float uTime;
  uniform float uScatter;
  attribute vec3 aFrom;
  attribute vec3 aTo;
  attribute vec3 aDir;
  attribute float aRand;
  float easeInOut(float t) {
    return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0;
  }
  vec3 morphPos(out float e) {
    e = easeInOut(clamp((uProgress - aRand * 0.35) / 0.65, 0.0, 1.0));
    vec3 p = mix(aFrom, aTo, e);
    p += aDir * sin(e * 3.14159265) * uScatter * (0.5 + aRand);
    p += aDir * 0.015 * sin(uTime * 1.3 + aRand * 50.0);
    return p;
  }
`;

// Colour: 'random' gives each point one palette colour; 'sweep' maps the palette across the screen.
const COLOR_GLSL = /* glsl */ `
  uniform vec3 uPalette[8];
  uniform float uPaletteSize;
  uniform float uColorMode;   // 0 random, 1 sweep
  uniform float uSpan;        // half the visible width in world units
  uniform float uSweepSpeed;
  attribute float aTint;
  vec3 paletteColor(float i) {
    vec3 c = uPalette[0];
    for (int k = 1; k < 8; k++) if (float(k) == i) c = uPalette[k];
    return c;
  }
  vec3 pointColor(vec3 local) {
    if (uColorMode < 0.5) return paletteColor(floor(aTint * uPaletteSize));
    float x = (modelMatrix * vec4(local, 1.0)).x;
    float t = fract(x / (2.0 * uSpan) + 0.5 + uTime * uSweepSpeed + aRand * 0.06) * uPaletteSize;
    float i = floor(t);
    return mix(paletteColor(i), paletteColor(mod(i + 1.0, uPaletteSize)), smoothstep(0.0, 1.0, t - i));
  }
`;

const POINT_VS = /* glsl */ `
  ${MORPH_GLSL}
  ${COLOR_GLSL}
  uniform float uSize;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float e;
    vec3 p = morphPos(e);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uSize * (0.6 + aRand * 0.9) * uPixelRatio * (4.2 / -mv.z);
    vColor = pointColor(p);
    vAlpha = 0.65 + 0.35 * sin(uTime * 1.7 + aRand * 60.0);
  }
`;

const POINT_FS = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.0, d);
    vec3 col = mix(vColor, vec3(1.0), smoothstep(0.16, 0.0, d) * 0.25); // small hot core
    gl_FragColor = vec4(col, a * a * vAlpha);
    #include <colorspace_fragment>
  }
`;

const LINE_VS = /* glsl */ `
  ${MORPH_GLSL}
  ${COLOR_GLSL}
  varying float vE;
  varying vec3 vColor;
  void main() {
    float e;
    vec3 p = morphPos(e);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
    vE = e;
    vColor = pointColor(p);
  }
`;

const LINE_FS = /* glsl */ `
  uniform vec3 uLineColor;
  uniform float uUseLineColor;
  uniform float uLineOpacity;
  uniform float uMode; // 1 = fading in with the new shape, 0 = fading out with the old one
  varying float vE;
  varying vec3 vColor;
  void main() {
    float f = uMode > 0.5 ? smoothstep(0.55, 1.0, vE) : 1.0 - smoothstep(0.0, 0.3, vE);
    gl_FragColor = vec4(uUseLineColor > 0.5 ? uLineColor : vColor, uLineOpacity * f);
    #include <colorspace_fragment>
  }
`;

const FIREFLY_VS = /* glsl */ `
  uniform float uTime;
  uniform float uPixelRatio;
  attribute float aSeed;
  attribute vec3 aColor;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec3 p = position + vec3(sin(uTime * 0.2 + aSeed * 10.0) * 0.3, cos(uTime * 0.17 + aSeed * 7.0) * 0.25, 0.0);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = mix(8.0, 30.0, aSeed) * uPixelRatio * (4.2 / -mv.z);
    vColor = aColor;
    vAlpha = 0.25 + 0.2 * sin(uTime * 0.9 + aSeed * 30.0);
  }
`;

const FIREFLY_FS = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.15, d) * 0.8 + smoothstep(0.5, 0.42, d) * 0.2;
    gl_FragColor = vec4(vColor, a * vAlpha);
    #include <colorspace_fragment>
  }
`;

/* ------------------------------------------------------------------ helpers */

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gauss = (rand) => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());

function easeInOut(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Area-weighted random points on a mesh surface. */
export function sampleGeometry(geo, n, rand = Math.random) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const p = g.attributes.position;
  const T = Math.floor(p.count / 3);
  const cum = new Float64Array(T);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  let total = 0;
  for (let t = 0; t < T; t++) {
    a.fromBufferAttribute(p, 3 * t); b.fromBufferAttribute(p, 3 * t + 1); c.fromBufferAttribute(p, 3 * t + 2);
    total += e1.subVectors(b, a).cross(e2.subVectors(c, a)).length() / 2;
    cum[t] = total;
  }
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = rand() * total;
    let lo = 0, hi = T - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < r) lo = m + 1; else hi = m; }
    a.fromBufferAttribute(p, 3 * lo); b.fromBufferAttribute(p, 3 * lo + 1); c.fromBufferAttribute(p, 3 * lo + 2);
    let u = rand(), v = rand();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    out[i * 3] = a.x + (b.x - a.x) * u + (c.x - a.x) * v;
    out[i * 3 + 1] = a.y + (b.y - a.y) * u + (c.y - a.y) * v;
    out[i * 3 + 2] = a.z + (b.z - a.z) * u + (c.z - a.z) * v;
  }
  if (g !== geo) g.dispose();
  return out;
}

/** Centre the points and scale so 98% of them sit inside `radius` (robust to scan outliers). */
function normalize(arr, radius) {
  const n = arr.length / 3;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += arr[i * 3]; cy += arr[i * 3 + 1]; cz += arr[i * 3 + 2]; }
  cx /= n; cy /= n; cz /= n;
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    arr[i * 3] -= cx; arr[i * 3 + 1] -= cy; arr[i * 3 + 2] -= cz;
    d[i] = Math.hypot(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]);
  }
  d.sort();
  const s = radius / (d[Math.floor(n * 0.98)] || 1);
  for (let i = 0; i < arr.length; i++) arr[i] *= s;
  return arr;
}

/** Turn a BufferGeometry or a flat xyz array into exactly n points. */
function toPositions(src, n, rand, radius, as) {
  if (src && src.isBufferGeometry) {
    const surface = as ? as === 'surface' : !!src.index;
    if (surface) return normalize(sampleGeometry(src, n, rand), radius);
    src = src.attributes.position.array;
  }
  const arr = src instanceof Float32Array ? src : Float32Array.from(src);
  const m = Math.floor(arr.length / 3);
  if (!m) throw new Error('morph-cloud: shape has no points');
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const k = m >= n ? Math.floor((i * m) / n) : Math.floor(rand() * m);
    out[i * 3] = arr[k * 3]; out[i * 3 + 1] = arr[k * 3 + 1]; out[i * 3 + 2] = arr[k * 3 + 2];
  }
  return normalize(out, radius);
}

/* ------------------------------------------------------------- built-in shapes */

const BUILT_INS = {
  crystal(n, rand) {
    const g = new THREE.IcosahedronGeometry(1, 1);
    const p = g.attributes.position;
    const f = new Map();
    for (let i = 0; i < p.count; i++) {
      const k = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
      if (!f.has(k)) f.set(k, 0.7 + rand() * 0.6); // jitter shared vertices → shard-like facets
      const s = f.get(k);
      p.setXYZ(i, p.getX(i) * s, p.getY(i) * s, p.getZ(i) * s);
    }
    const out = sampleGeometry(g, n, rand);
    g.dispose();
    return out;
  },
  sphere(n, rand) {
    const out = new Float32Array(n * 3);
    const ga = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const y = 1 - ((i + 0.5) / n) * 2, r = Math.sqrt(1 - y * y), th = i * ga;
      const s = 1 + (rand() - 0.5) * 0.04;
      out[i * 3] = Math.cos(th) * r * s; out[i * 3 + 1] = y * s; out[i * 3 + 2] = Math.sin(th) * r * s;
    }
    return out;
  },
  knot(n, rand) {
    const g = new THREE.TorusKnotGeometry(1, 0.3, 256, 24, 2, 3);
    const out = sampleGeometry(g, n, rand);
    g.dispose();
    return out;
  },
  wave(n, rand) {
    const out = new Float32Array(n * 3);
    const tilt = 0.9, c = Math.cos(tilt), s = Math.sin(tilt);
    for (let i = 0; i < n; i++) {
      const x = (rand() * 2 - 1) * 1.8, z = (rand() * 2 - 1) * 1.8;
      const y = 0.28 * Math.sin(x * 2.1) * Math.cos(z * 1.7) + 0.08 * Math.sin((x + z) * 5);
      out[i * 3] = x; out[i * 3 + 1] = y * c - z * s; out[i * 3 + 2] = y * s + z * c;
    }
    return out;
  },
  nebula(n, rand) {
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      out[i * 3] = gauss(rand) * 0.9; out[i * 3 + 1] = gauss(rand) * 0.55; out[i * 3 + 2] = gauss(rand) * 0.7;
    }
    return out;
  },
};

/** Pick random point pairs that are close together (spatial hash, O(n)). */
function buildPairs(pos, n, links, maxD, rand) {
  const inv = 1 / maxD, max2 = maxD * maxD;
  const grid = new Map();
  const cx = new Int32Array(n), cy = new Int32Array(n), cz = new Int32Array(n);
  const key = (x, y, z) => x + ',' + y + ',' + z;
  for (let i = 0; i < n; i++) {
    cx[i] = Math.floor(pos[i * 3] * inv); cy[i] = Math.floor(pos[i * 3 + 1] * inv); cz[i] = Math.floor(pos[i * 3 + 2] * inv);
    const k = key(cx[i], cy[i], cz[i]);
    let cell = grid.get(k);
    if (!cell) grid.set(k, (cell = []));
    cell.push(i);
  }
  const out = [], cand = [];
  for (let tries = 0; out.length < links * 2 && tries < links * 4; tries++) {
    const i = Math.floor(rand() * n);
    cand.length = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const cell = grid.get(key(cx[i] + dx, cy[i] + dy, cz[i] + dz));
      if (!cell) continue;
      for (const j of cell) {
        if (j === i) continue;
        const ex = pos[j * 3] - pos[i * 3], ey = pos[j * 3 + 1] - pos[i * 3 + 1], ez = pos[j * 3 + 2] - pos[i * 3 + 2];
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 < max2 && d2 > 1e-6) cand.push(j);
      }
    }
    if (cand.length) out.push(i, cand[Math.floor(rand() * cand.length)]);
  }
  return Uint32Array.from(out);
}

/* --------------------------------------------------------------------- main */

export function createMorphCloud(container, options = {}) {
  if (!container) throw new Error('morph-cloud: container element is required');
  const o = { ...DEFAULTS, ...options };
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const banner = o.fit === 'banner';
  const narrow = container.clientWidth < 640;
  const N = o.count || (banner ? (narrow ? 4500 : 9000) : (narrow ? 3500 : 6000));
  const LINKS = o.links ?? Math.round(N * 0.35);
  const LINK_D = o.linkDistance ?? (banner ? 0.15 : 0.22);
  const rand = mulberry32(o.seed);

  // Renderer — transparent so the page background shows through.
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:pan-y';
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(o.fov, 1, 0.1, 50);
  let baseZ = o.cameraDistance;
  camera.position.set(0, 0, baseZ);
  const stage = new THREE.Group();   // placement + banner stretch (applied after the spin)
  const group = new THREE.Group();   // spins and tilts
  stage.add(group);
  scene.add(stage);

  // Shapes
  const shapes = o.shapes.map((s) => {
    if (typeof s === 'string') {
      const gen = BUILT_INS[s];
      if (!gen) throw new Error(`morph-cloud: unknown shape "${s}"`);
      return { name: s, pos: normalize(gen(N, rand), o.radius) };
    }
    return { name: s.name, pos: toPositions(s.source, N, rand, o.radius, s.as) };
  });

  // Per-point attributes
  const aFrom = new Float32Array(shapes[0].pos), aTo = new Float32Array(shapes[0].pos);
  const aRand = new Float32Array(N), aDir = new Float32Array(N * 3), aTint = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    aRand[i] = rand();
    const x = gauss(rand), y = gauss(rand), z = gauss(rand), l = Math.hypot(x, y, z) || 1;
    aDir[i * 3] = x / l; aDir[i * 3 + 1] = y / l; aDir[i * 3 + 2] = z / l;
    aTint[i] = rand();
  }

  const uniforms = {
    uProgress: { value: 1 },
    uTime: { value: 0 },
    uScatter: { value: reduce ? 0.12 : o.scatter },
    uSize: { value: o.pointSize },
    uPixelRatio: { value: renderer.getPixelRatio() },
    uPalette: { value: Array.from({ length: 8 }, () => new THREE.Color()) },
    uPaletteSize: { value: 1 },
    uColorMode: { value: 0 },
    uSpan: { value: 3 },
    uSweepSpeed: { value: reduce ? o.sweepSpeed * 0.3 : o.sweepSpeed },
    uLineColor: { value: new THREE.Color(o.lineColor || '#ffffff') },
    uUseLineColor: { value: o.lineColor ? 1 : 0 },
    uLineOpacity: { value: o.lineOpacity },
  };
  function applyPalette(palette, mode) {
    const list = (typeof palette === 'string' ? PALETTES[palette] : palette) || PALETTES.ice;
    const n = Math.max(1, Math.min(8, list.length));
    uniforms.uPalette.value.forEach((c, i) => c.set(list[Math.min(i, n - 1)]));
    uniforms.uPaletteSize.value = n;
    uniforms.uColorMode.value = mode === 'sweep' ? 1 : 0;
  }
  applyPalette(o.palette, o.colorMode);
  const additive = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending };

  // Points
  const pGeo = new THREE.BufferGeometry();
  const fromAttr = new THREE.BufferAttribute(aFrom, 3);
  const toAttr = new THREE.BufferAttribute(aTo, 3);
  pGeo.setAttribute('position', toAttr);
  pGeo.setAttribute('aTo', toAttr);
  pGeo.setAttribute('aFrom', fromAttr);
  pGeo.setAttribute('aDir', new THREE.BufferAttribute(aDir, 3));
  pGeo.setAttribute('aRand', new THREE.BufferAttribute(aRand, 1));
  pGeo.setAttribute('aTint', new THREE.BufferAttribute(aTint, 1));
  const points = new THREE.Points(pGeo, new THREE.ShaderMaterial({ uniforms, vertexShader: POINT_VS, fragmentShader: POINT_FS, ...additive }));
  points.frustumCulled = false;
  group.add(points);

  // Lines: one set fades in with the new shape, one fades out with the old one.
  function makeLines(mode) {
    const g = new THREE.BufferGeometry();
    const v = LINKS * 2;
    for (const [name, size] of [['position', 3], ['aFrom', 3], ['aTo', 3], ['aDir', 3], ['aRand', 1], ['aTint', 1]]) {
      g.setAttribute(name, new THREE.BufferAttribute(new Float32Array(v * size), size));
    }
    g.setDrawRange(0, 0);
    const m = new THREE.ShaderMaterial({ uniforms: { ...uniforms, uMode: { value: mode } }, vertexShader: LINE_VS, fragmentShader: LINE_FS, ...additive });
    const l = new THREE.LineSegments(g, m);
    l.frustumCulled = false;
    group.add(l);
    return l;
  }
  const linesIn = makeLines(1), linesOut = makeLines(0);

  function fillLines(lines, pairs) {
    const A = lines.geometry.attributes;
    const n = Math.min(pairs.length, LINKS * 2);
    for (let v = 0; v < n; v++) {
      const k = pairs[v];
      for (let c = 0; c < 3; c++) {
        A.aFrom.array[v * 3 + c] = aFrom[k * 3 + c];
        A.aTo.array[v * 3 + c] = A.position.array[v * 3 + c] = aTo[k * 3 + c];
        A.aDir.array[v * 3 + c] = aDir[k * 3 + c];
      }
      A.aRand.array[v] = aRand[k];
      A.aTint.array[v] = aTint[k];
    }
    for (const a of Object.values(A)) a.needsUpdate = true;
    lines.geometry.setDrawRange(0, n);
  }

  const pairsFor = (s) => (s.pairs ||= buildPairs(s.pos, N, LINKS, LINK_D, rand));

  // Fireflies (bokeh)
  let fireflies = null;
  if (o.fireflies > 0) {
    const F = o.fireflies, fp = new Float32Array(F * 3), fs = new Float32Array(F), fc = new Float32Array(F * 3);
    const pal = o.fireflyColors.map((c) => new THREE.Color(c));
    for (let i = 0; i < F; i++) {
      fp[i * 3] = (rand() * 2 - 1) * 3.2; fp[i * 3 + 1] = (rand() * 2 - 1) * 2; fp[i * 3 + 2] = rand() * 2.4 - 1.2;
      fs[i] = rand();
      pal[Math.floor(rand() * pal.length)].toArray(fc, i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(fp, 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(fs, 1));
    g.setAttribute('aColor', new THREE.BufferAttribute(fc, 3));
    fireflies = new THREE.Points(g, new THREE.ShaderMaterial({ uniforms: { uTime: uniforms.uTime, uPixelRatio: uniforms.uPixelRatio }, vertexShader: FIREFLY_VS, fragmentShader: FIREFLY_FS, ...additive }));
    fireflies.frustumCulled = false;
    scene.add(fireflies);
  }

  // Morph state
  let current = 0, progress = 1, sinceMorph = 0;
  let pairsCurrent = pairsFor(shapes[0]);
  fillLines(linesIn, pairsCurrent);

  function indexOf(target) {
    if (typeof target === 'number') return ((target % shapes.length) + shapes.length) % shapes.length;
    return shapes.findIndex((s) => s.name === target);
  }

  function morphTo(target) {
    const idx = indexOf(target);
    if (idx < 0 || (idx === current && progress >= 1)) return;
    // Freeze where every point is right now, so interrupting a morph is seamless.
    for (let i = 0; i < N; i++) {
      const e = easeInOut(Math.min(1, Math.max(0, (progress - aRand[i] * 0.35) / 0.65)));
      for (let c = 0; c < 3; c++) aFrom[i * 3 + c] += (aTo[i * 3 + c] - aFrom[i * 3 + c]) * e;
    }
    aTo.set(shapes[idx].pos);
    fromAttr.needsUpdate = true;
    toAttr.needsUpdate = true;
    const next = pairsFor(shapes[idx]);
    fillLines(linesOut, pairsCurrent);
    fillLines(linesIn, next);
    pairsCurrent = next;
    current = idx;
    progress = 0;
    uniforms.uProgress.value = 0;
    sinceMorph = 0;
    if (!running) renderer.render(scene, camera);
    o.onMorph?.(shapes[idx].name, idx);
  }

  function addShape(name, source, { as } = {}) {
    shapes.push({ name, pos: toPositions(source, N, rand, o.radius, as) });
    return shapes.length - 1;
  }

  // Pointer parallax + click to morph
  let tx = 0, ty = 0, px = 0, py = 0;
  const onMove = (e) => {
    const r = container.getBoundingClientRect();
    tx = ((e.clientX - r.left) / r.width) * 2 - 1;
    ty = ((e.clientY - r.top) / r.height) * 2 - 1;
  };
  const onLeave = () => { tx = ty = 0; };
  const onClick = () => morphTo(current + 1);
  if (o.interactive) {
    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerleave', onLeave);
    container.addEventListener('click', onClick);
    container.style.cursor = 'pointer';
  }

  // Size & placement
  function resize() {
    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    baseZ = o.cameraDistance * (banner ? 1 : Math.max(1, 0.9 / camera.aspect)); // pull back on tall screens
    camera.position.z = baseZ;
    camera.updateProjectionMatrix();
    const halfH = Math.tan(THREE.MathUtils.degToRad(o.fov / 2)) * baseZ, halfW = halfH * camera.aspect;
    uniforms.uSpan.value = halfW;
    if (banner) {
      // Stretch after the spin, so the cloud always fills the banner edge to edge.
      const sy = (halfH * 0.82) / o.radius, sx = Math.max(sy, (halfW * 0.97) / o.radius);
      stage.scale.set(sx, sy, sy);
    } else stage.scale.set(1, 1, 1);
    if (fireflies) fireflies.scale.set(Math.max(1, halfW / 3.2), Math.max(1, halfH / 2), 1);
    const off = typeof o.offset === 'function' ? o.offset(w, h) : o.offset;
    stage.position.set(off?.[0] || 0, off?.[1] || 0, 0);
    if (!running) renderer.render(scene, camera);
  }
  const ro = new ResizeObserver(resize);
  ro.observe(container);

  // Loop — runs only while visible
  const clock = new THREE.Clock();
  let raf = 0, running = false, visible = true, paused = false;
  function frame() {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(clock.getDelta(), 0.05);
    uniforms.uTime.value += dt;
    if (progress < 1) {
      progress = Math.min(1, progress + dt / o.morphDuration);
      uniforms.uProgress.value = progress;
    }
    sinceMorph += dt * 1000;
    if (o.autoMorph && !reduce && progress >= 1 && sinceMorph > o.autoMorph) morphTo(current + 1);
    group.rotation.y += dt * o.rotateSpeed * (reduce ? 0.3 : 1);
    px += (tx - px) * 0.05; py += (ty - py) * 0.05;
    group.rotation.x = py * 0.3;
    camera.position.x = px * 0.35;
    camera.position.y = -py * 0.25;
    camera.lookAt(stage.position.x * 0.3, stage.position.y * 0.3, 0);
    renderer.render(scene, camera);
  }
  function update() {
    const on = visible && !paused && !document.hidden;
    if (on && !running) { running = true; clock.getDelta(); raf = requestAnimationFrame(frame); }
    else if (!on && running) { running = false; cancelAnimationFrame(raf); }
  }
  const io = new IntersectionObserver((entries) => { visible = entries[0].isIntersecting; update(); });
  io.observe(container);
  document.addEventListener('visibilitychange', update);
  resize();
  update();

  function dispose() {
    paused = true; update();
    ro.disconnect(); io.disconnect();
    document.removeEventListener('visibilitychange', update);
    container.removeEventListener('pointermove', onMove);
    container.removeEventListener('pointerleave', onLeave);
    container.removeEventListener('click', onClick);
    scene.traverse((obj) => { obj.geometry?.dispose(); obj.material?.dispose(); });
    renderer.dispose();
    canvas.remove();
  }

  return {
    morphTo,
    next: () => morphTo(current + 1),
    prev: () => morphTo(current - 1),
    addShape,
    setPalette(palette, mode = uniforms.uColorMode.value ? 'sweep' : 'random') {
      applyPalette(palette, mode);
      if (!running) renderer.render(scene, camera);
    },
    pause() { paused = true; update(); },
    play() { paused = false; update(); },
    dispose,
    get shape() { return shapes[current].name; },
    get shapeNames() { return shapes.map((s) => s.name); },
    count: N,
    renderer, scene, camera, group, stage,
  };
}
