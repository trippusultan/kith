// The Kith mark as two voices. Each bubble starts as a voice calling out: rings of ink spreading from its centre.
// The rings gather and condense into the bubble's outline, which draws itself. Where the two bubbles overlap, their
// waves interfere: two-source fringes that widen as the voices come into tune, until the common ground is one even
// field of the accent. Afterwards each voice answers the other now and then with a faint echo, and a pointer moving
// over the art sends out its own small ripples. One WebGL fragment shader, no dependencies; geometry is client/brand.js's.
import { GEOMETRY } from './brand.js';

const VERT = `attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}`;

const FRAG = `precision highp float;
uniform vec2 uRes, uOrigin, uLeft, uRight;
uniform float uScale, uDpr, uT, uCalm, uDark, uR, uFade;
uniform vec3 uPaper, uInk, uAccent, uPtr;

float sdTri(vec2 p, vec2 a, vec2 b, vec2 c) {   // signed distance to a triangle
  vec2 e0 = b - a, e1 = c - b, e2 = a - c, v0 = p - a, v1 = p - b, v2 = p - c;
  vec2 q0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0., 1.);
  vec2 q1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0., 1.);
  vec2 q2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0., 1.);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(min(vec2(dot(q0, q0), s * (v0.x * e0.y - v0.y * e0.x)), vec2(dot(q1, q1), s * (v1.x * e1.y - v1.y * e1.x))),
               vec2(dot(q2, q2), s * (v2.x * e2.y - v2.y * e2.x)));
  return -sqrt(d.x) * sign(d.y);
}
// a bubble is its circle joined to a tail; the right bubble is the left one mirrored about the mark's middle
float bubble(vec2 p, float side) {
  vec2 q = side > 0. ? vec2(2. * 24. - p.x, p.y) : p;
  vec2 o = uLeft;
  float circle = length(q - o) - uR;
  vec2 g0 = o + uR * vec2(cos(radians(110.)), sin(radians(110.)));
  vec2 g1 = o + uR * vec2(cos(radians(150.)), sin(radians(150.)));
  return min(circle, sdTri(q, g0, g1, o + uR * vec2(-1., 1.25)));
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float ease(float a, float b, float x) { return smoothstep(a, b, x); }

void main() {
  vec2 frag = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 p = (frag - uOrigin) / uScale;          // in the mark's own 48-unit space
  float px = 1. / uScale;                       // one device pixel, in mark units
  float hair = 0.36 * uDpr * px;                // half-width of a fine ring
  float t = uT;

  float d1 = bubble(p, -1.), d2 = bubble(p, 1.);
  float r1 = length(p - uLeft), r2 = length(p - uRight);
  float lens = max(r1 - uR, r2 - uR);

  // 1. two voices calling out, the right one answering a beat later
  float gather = ease(1.5, 3.5, t);
  float sigma = mix(70., 0.02, gather * gather * (3. - 2. * gather));
  float ink = 0.;
  for (int i = 0; i < 2; i++) {
    float d = i == 0 ? d1 : d2;
    float r = i == 0 ? r1 : r2;
    float ti = t - (i == 0 ? 0. : .42);
    float front = ti * 15.;
    float f = (d - front * .55) / 1.55;
    float dl = abs(fract(f) - .5) * 1.55;
    float ring = clamp(1. - (dl - hair) / px, 0., 1.);
    float reach = smoothstep(front, front - 5., r) * step(0., ti);
    float bind = exp(-d * d / (sigma * sigma));
    ink += ring * reach * bind * exp(-max(d, 0.) / 22.) * .5;
  }

  // 2. echoes: after the intro each voice sends one faint ring outward in turn, like turns in a conversation
  float idle = ease(4.8, 6.5, t) * (1. - uCalm);
  for (int i = 0; i < 2; i++) {
    float d = i == 0 ? d1 : d2;
    float age = mod(t - 4.8 - float(i) * 3.6, 7.2);
    float at = age * 4.2;
    float f = (d - at) / 1.3;
    float dl = abs(fract(f) - .5) * 1.3;
    float ring = clamp(1. - (dl - hair) / px, 0., 1.) * smoothstep(at - 4.5, at - .5, d) * step(d, at);
    ink += ring * step(0., d) * exp(-age * .5) * .45 * idle;
  }

  // 3. the reader's own voice: small ripples from the pointer while it moves
  float rp = length(p - uPtr.xy);
  float fp = (rp - t * 6.) / 1.4;
  float dlp = abs(fract(fp) - .5) * 1.4;
  ink += clamp(1. - (dlp - hair) / px, 0., 1.) * exp(-rp / 7.) * uPtr.z * .5 * (1. - uCalm);

  vec2 border = min(frag, uRes - frag);   // rings fade out before the canvas edge instead of stopping on it
  ink *= smoothstep(0., uFade, min(border.x, border.y));
  vec3 col = mix(uPaper, uInk, clamp(ink, 0., 1.) * .5);

  // 4. common ground: interference fringes that widen as the voices tune, then one even field
  float tune = ease(2.6, 4.8, t);
  float shown = ease(2.1, 3.1, t);
  float spacing = mix(1.25, 60., tune * tune);
  float fringe = .5 + .5 * cos(6.2832 * (r1 - r2) / spacing - t * 2.2);
  float field = mix(pow(fringe, 1.6), 1., tune * tune);
  float shimmer = 1. - .035 * idle * (.5 + .5 * cos(6.2832 * (r1 + r2) / 9. - t * .7));
  float inside = clamp(.5 - lens / px, 0., 1.);
  float glow = exp(-max(lens, 0.) * .45) * (1. - inside) * shown * tune;
  col = mix(col, uAccent, glow * mix(.07, .14, uDark));
  col = mix(col, uAccent, inside * shown * field * shimmer);

  // 5. the outlines draw themselves around each bubble as the rings gather onto them
  float hw = .75 * uDpr * px;
  for (int i = 0; i < 2; i++) {
    float d = i == 0 ? d1 : d2;
    vec2 c = i == 0 ? uLeft : uRight;
    vec2 v = p - c;
    float side = i == 0 ? 1. : -1.;
    float a = fract(atan(v.y, side * v.x) / 6.2832 + .639);   // starts at the tail and runs round the bubble
    float prog = ease(1.8 + float(i) * .42, 3.6 + float(i) * .42, t) * 1.04;
    float drawn = 1. - smoothstep(prog - .03, prog, a);
    float stroke = clamp(1. - (abs(d) - hw) / px, 0., 1.);
    col = mix(col, uInk, stroke * drawn * .96);
  }

  col += (hash(gl_FragCoord.xy + fract(t)) - .5) / 255.;   // dither: no banding in the soft fields
  gl_FragColor = vec4(col, 1.);
}`;

let born = 0;   // the intro plays once per page load; a later sign-in screen picks up where it is

const rgb = (value) => {
  const c = document.createElement('canvas').getContext('2d');
  c.fillStyle = '#000'; c.fillStyle = value.trim() || '#000';
  c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  return [r / 255, g / 255, b / 255];
};

/**
 * A canvas that draws the animated mark inside `stage`, or null when WebGL is unavailable (the caller keeps the
 * flat mark). `onLost` runs if the GPU context goes away later, so the caller can put the flat mark back.
 */
export function voicesMark(stage, { onLost } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'auth-voices';
  canvas.setAttribute('aria-hidden', 'true');
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'low-power' });
  if (!gl) return null;

  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'a');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const u = new Proxy({}, { get: (cache, name) => (cache[name] ??= gl.getUniformLocation(prog, name)) });

  let themed = false;
  // the theme's own inks, read once the art is on the page
  function theme() {
    themed = true;
    const css = getComputedStyle(stage);
    const paper = rgb(css.getPropertyValue('--hearth')), ink = rgb(css.getPropertyValue('--text')), accent = rgb(css.getPropertyValue('--accent'));
    gl.uniform3fv(u.uPaper, paper); gl.uniform3fv(u.uInk, ink); gl.uniform3fv(u.uAccent, accent);
    gl.uniform1f(u.uDark, 0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2] < 0.5 ? 1 : 0);
  }
  gl.uniform2fv(u.uLeft, GEOMETRY.left); gl.uniform2fv(u.uRight, GEOMETRY.right); gl.uniform1f(u.uR, GEOMETRY.r);

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const ptr = { x: -99, y: -99, amp: 0 };
  let dpr = 1, scale = 1, ox = 0, oy = 0, frame = 0, last = 0, drawnAt = 0, visible = true;
  born ||= performance.now();

  function size() {
    dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    // a large canvas leaves room for the voices to travel; a small one (the phone band) is mostly mark
    const fit = canvas.clientWidth < 200 ? 0.8 : 0.56;
    scale = (Math.min(w, h) * fit) / 36;    // the mark spans about 36 units, x 6..42
    ox = w / 2 - 24 * scale; oy = h / 2 - 23.5 * scale;
  }

  function draw(now) {
    if (!themed) theme();
    const t = still.matches ? 9 : (now - born) / 1000;
    gl.uniform2f(u.uRes, canvas.width, canvas.height);
    gl.uniform2f(u.uOrigin, ox, oy);
    gl.uniform1f(u.uScale, scale); gl.uniform1f(u.uDpr, dpr);
    gl.uniform1f(u.uFade, Math.min(48 * dpr, 0.2 * Math.min(canvas.width, canvas.height)));
    gl.uniform1f(u.uT, t); gl.uniform1f(u.uCalm, still.matches ? 1 : 0);
    gl.uniform3f(u.uPtr, ptr.x, ptr.y, ptr.amp);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    canvas.dataset.t = t.toFixed(2);
  }

  function tick(now) {
    frame = 0;
    if (!canvas.isConnected) return;
    const dt = last ? Math.min((now - last) / 1000, 1 / 20) : 1 / 60;
    last = now;
    ptr.amp *= Math.exp(-dt / 0.9);
    // the intro runs at full rate; the idle echoes are slow, so half rate is plenty
    if (now - born < 6500 || now - drawnAt > 30 || ptr.amp > 0.02) { draw(now); drawnAt = now; }
    if (visible && !still.matches) frame = requestAnimationFrame(tick);
  }
  const run = () => { if (!frame && visible && canvas.isConnected) frame = requestAnimationFrame(tick); };

  new ResizeObserver(() => { size(); draw(performance.now()); }).observe(canvas);
  new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; run(); }).observe(canvas);
  still.addEventListener('change', run);
  stage.addEventListener('pointermove', (e) => {
    const box = canvas.getBoundingClientRect();
    ptr.x = ((e.clientX - box.left) * dpr - ox) / scale;
    ptr.y = ((e.clientY - box.top) * dpr - oy) / scale;
    ptr.amp = 1;
    run();
  });
  canvas.addEventListener('webglcontextlost', () => { cancelAnimationFrame(frame); onLost?.(); });
  requestAnimationFrame(() => { size(); run(); });
  return canvas;
}
