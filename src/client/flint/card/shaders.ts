/*
 * The programs Flint runs on a graphics card. One vertex and one fragment program cover every solid surface; `#define`s
 * leave out what a surface does not use, so each compiled version is short.
 */

/** Where each kind of vertex data goes, the same in every program. */
export const SLOT = { position: 0, normal: 1, uv: 2, color: 3, bakedLight: 4, pbr: 5, skinIndex: 6, skinWeight: 7, instance: 8 } as const;
/** Which texture unit holds what. */
export const UNIT = { map: 0, normalMap: 1, rough: 2, metal: 3, noise: 4, still: 5, moving: 6, sky: 7 } as const;
export const MAX_BONES = 128;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DShadow;
`;

/** The same for everything drawn in one frame. */
const FRAME = `
layout(std140) uniform Frame {
  mat4 viewProj;
  mat4 sunMatrix;
  vec4 eye;       // w: light reaching the held weapon
  vec4 forward;
  vec4 sunDir;    // w: size of a dot in the shadow picture of the level, as a fraction
  vec4 sunColor;  // w: the same for moving things
  vec4 flashPos;  // w: reach
  vec4 flashColor;
  vec4 right;
  vec4 up;
  vec4 sh[9];
};`;

export const SOLID_VERTEX = `${HEAD}${FRAME}
layout(location = 0) in vec3 position;
layout(location = 1) in vec3 normal;
layout(location = 2) in vec2 uv;
#ifdef COLOR
layout(location = 3) in vec4 color;
#endif
#ifdef BAKED
layout(location = 4) in vec4 bakedLight;
#endif
#ifdef PBR
layout(location = 5) in vec2 pbr;
#endif
#ifdef SKIN
layout(location = 6) in uvec4 skinIndex;
layout(location = 7) in vec4 skinWeight;
layout(std140) uniform Bones { vec4 bones[${MAX_BONES * 3}]; };
#endif
#ifdef INSTANCE
layout(location = 8) in mat4 instance;
#endif
#ifndef STILL
uniform vec4 world[3];
#endif
invariant gl_Position;
#ifndef DEPTH
out vec3 vPos;
out vec3 vNormal;
out vec2 vUv;
#ifdef COLOR
out vec3 vColor;
#endif
#ifdef BAKED
out vec4 vLight;
#endif
#ifdef PBR
out vec2 vPbr;
#endif
#ifdef SHAPE
out vec3 vShape;
out vec3 vShapeNormal;
#endif
#endif
#ifdef GLOVE
uniform float side;
#endif
void main() {
  vec3 p = position;
  vec3 n = normal;
#ifdef GLOVE
  // Fabric thickness over the bare hand, more on the guard and strap.
  float guard = smoothstep(0.55, 0.8, n.x * side) * smoothstep(0.013, 0.009, abs(p.y + 0.03));
  float strap = smoothstep(0.009, 0.007, abs(p.y - 0.058));
  p += n * (guard * 0.0022 + strap * 0.0014 + 0.0009);
#endif
#ifdef INSTANCE
  p = (instance * vec4(p, 1.0)).xyz;
  n = mat3(instance) * n;
#endif
#ifdef SKIN
  vec4 r0 = vec4(0.0), r1 = vec4(0.0), r2 = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    int b = int(skinIndex[i]) * 3;
    float w = skinWeight[i];
    r0 += bones[b] * w;
    r1 += bones[b + 1] * w;
    r2 += bones[b + 2] * w;
  }
  vec4 q = vec4(p, 1.0);
  p = vec3(dot(r0, q), dot(r1, q), dot(r2, q));
  n = vec3(dot(r0.xyz, n), dot(r1.xyz, n), dot(r2.xyz, n));
#elif !defined(STILL)
  vec4 q = vec4(p, 1.0);
  p = vec3(dot(world[0], q), dot(world[1], q), dot(world[2], q));
  n = vec3(dot(world[0].xyz, n), dot(world[1].xyz, n), dot(world[2].xyz, n));
#endif
#ifdef SUN_VIEW
  gl_Position = vec4((sunMatrix * vec4(p, 1.0)).xyz * 2.0 - 1.0, 1.0);
#else
  gl_Position = viewProj * vec4(p, 1.0);
#endif
#ifndef DEPTH
  vPos = p;
  vNormal = n;
  vUv = uv;
#ifdef COLOR
  vColor = color.rgb COLOR_SCALE;
#endif
#ifdef BAKED
  vLight = bakedLight;
#endif
#ifdef PBR
  vPbr = pbr;
#endif
#ifdef SHAPE
  vShape = position;
  vShapeNormal = normal;
#endif
#endif
}`;

export const DEPTH_FRAGMENT = `${HEAD}void main() {}`;

/** Sunlight, skylight, reflections, the flash of a shot and haze: how every solid surface is lit. */
const LIGHT = `
uniform sampler2DShadow still;
uniform sampler2DShadow moving;
uniform samplerCube sky;

/** Soft edge from up to nine looks, each already a blend of four dots. */
float softShadow(sampler2DShadow map, vec3 p, float dotSize) {
  vec2 at = p.xy / dotSize;
  vec2 base = floor(at + 0.5);
  vec2 f = at + 0.5 - base;
  base = (base - 0.5) * dotSize;
  vec3 wx = vec3(4.0 - 3.0 * f.x, 7.0, 1.0 + 3.0 * f.x);
  vec3 wy = vec3(4.0 - 3.0 * f.y, 7.0, 1.0 + 3.0 * f.y);
  vec3 ox = (vec3((3.0 - 2.0 * f.x) / wx.x - 2.0, (3.0 + f.x) / wx.y, f.x / wx.z + 2.0)) * dotSize;
  vec3 oy = (vec3((3.0 - 2.0 * f.y) / wy.x - 2.0, (3.0 + f.y) / wy.y, f.y / wy.z + 2.0)) * dotSize;
  // The corners first. When they agree, which they do nearly everywhere, there is no edge here to soften.
  float a = texture(map, vec3(base + vec2(ox.x, oy.x), p.z)), b = texture(map, vec3(base + vec2(ox.z, oy.x), p.z));
  float c = texture(map, vec3(base + vec2(ox.x, oy.z), p.z)), d = texture(map, vec3(base + vec2(ox.z, oy.z), p.z));
  float sum = a + b + c + d;
  if (sum < 0.001 || sum > 3.999) return sum * 0.25;
  float s = wy.x * (wx.x * a + wx.z * b) + wy.z * (wx.x * c + wx.z * d);
  s += wy.x * wx.y * texture(map, vec3(base + vec2(ox.y, oy.x), p.z)) + wy.z * wx.y * texture(map, vec3(base + vec2(ox.y, oy.z), p.z));
  for (int i = 0; i < 3; i++) s += wx[i] * wy.y * texture(map, vec3(base + vec2(ox[i], oy.y), p.z));
  return s / 144.0;
}
float sunlight(vec3 at, vec3 n) {
  vec3 p = (sunMatrix * vec4(at + n * 0.03, 1.0)).xyz;
  if (any(greaterThan(abs(p.xy - 0.5), vec2(0.49)))) return 1.0;
  float s = softShadow(still, p, sunDir.w);
#ifdef CALM
  // Nothing that moves is between here and the sun.
  return s;
#else
  // Nothing can darken what is already in shadow.
  return s > 0.004 ? s * softShadow(moving, p, sunColor.w) : 0.0;
#endif
}
/** Light from the whole sky for a surface facing \`n\`. */
vec3 skylight(vec3 n) {
  return max(vec3(0.0), sh[0].rgb + sh[1].rgb * n.y + sh[2].rgb * n.z + sh[3].rgb * n.x + sh[4].rgb * (n.x * n.y) + sh[5].rgb * (n.y * n.z)
    + sh[6].rgb * (3.0 * n.z * n.z - 1.0) + sh[7].rgb * (n.x * n.z) + sh[8].rgb * (n.x * n.x - n.y * n.y));
}
vec3 shine(vec3 f0, float a2, float k, vec3 l, vec3 v, vec3 n, float nl, float nv) {
  vec3 h = normalize(l + v);
  float nh = clamp(dot(n, h), 0.0, 1.0);
  float vh = clamp(dot(v, h), 0.0, 1.0);
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float g = 0.5 / max(1e-5, nl * sqrt(a2 + (1.0 - a2) * nv * nv) + nv * sqrt(a2 + (1.0 - a2) * nl * nl));
  return (f0 + (1.0 - f0) * exp2((-5.55473 * vh - 6.98316) * vh)) * (a2 / (3.14159 * d * d) * g);
}
#ifdef DULL
#define SHINE(l, nl)
#else
#define SHINE(l, nl) + shine(f0, a2, rough, l, v, n, nl, nv)
#endif
vec3 haze(vec3 c, vec3 at) {
  float z = dot(at - eye.xyz, forward.xyz) * 0.0055;
  return mix(vec3(0.7, 0.7, 0.69), c, exp(-z * z));
}
vec3 lit(vec3 albedo, float rough, float metal, float open, vec3 extra, vec3 n, vec3 flat_, vec3 at) {
  vec3 v = normalize(eye.xyz - at);
  float nv = clamp(dot(n, v), 0.0, 1.0);
  rough = clamp(rough, 0.0525, 1.0);
  float a2 = rough * rough * rough * rough;
  vec3 f0 = mix(vec3(0.04), albedo, metal);
  vec3 matte = albedo * (1.0 - metal);
  vec3 c = extra + matte * skylight(n) * open;
#ifndef DULL
  // Reflected sky. The two numbers say how much a surface this rough mirrors head on and at a grazing angle.
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  vec2 fab = vec2(-1.04, 1.04) * a + r.zw;
  float hidden = clamp(pow(nv + open, exp2(-16.0 * rough - 1.0)) - 1.0 + open, 0.0, 1.0);
  c += textureLod(sky, reflect(-v, n), rough * 5.0).rgb * (f0 * fab.x + fab.y) * hidden;
#endif
  float nl = dot(n, sunDir.xyz);
  if (nl > 0.0 && dot(flat_, sunDir.xyz) > -0.05) {
    float s = sunlight(at, flat_);
    if (s > 0.0) c += sunColor.rgb * (nl * s) * (matte / 3.14159 SHINE(sunDir.xyz, nl));
  }
  if (flashColor.r > 0.0) {
    vec3 l = flashPos.xyz - at;
    float d2 = dot(l, l);
    float reach = flashPos.w;
    if (d2 < reach * reach) {
      l *= inversesqrt(d2);
      float edge = 1.0 - d2 * d2 / (reach * reach * reach * reach);
      float fl = max(0.0, dot(n, l));
      c += flashColor.rgb * (fl * pow(d2, -0.85) * edge * edge) * (matte / 3.14159 SHINE(l, fl));
    }
  }
  return haze(c, at);
}`;

const NOISE3 = `
vec3 dir3(vec3 p) {
  uvec3 q = uvec3(ivec3(p)) * uvec3(1597334673u, 3812015801u, 2798796415u);
  uint h = (q.x ^ q.y ^ q.z) * 1597334673u;
  return vec3(uvec3(h, h >> 9, h >> 18) & 255u) / 127.5 - 1.0;
}
float noise3(vec3 p) {
  vec3 i = floor(p), f = p - i, u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float s = 0.0;
  for (int k = 0; k < 8; k++) {
    vec3 o = vec3(k & 1, (k >> 1) & 1, k >> 2);
    vec3 w = mix(1.0 - u, u, o);
    s += w.x * w.y * w.z * dot(dir3(i + o), f - o);
  }
  return s;
}`;

export const SOLID_FRAGMENT = `${HEAD}${FRAME}
in vec3 vPos;
in vec3 vNormal;
in vec2 vUv;
#ifdef COLOR
in vec3 vColor;
#endif
#ifdef BAKED
in vec4 vLight;
#endif
#ifdef PBR
in vec2 vPbr;
#endif
#ifdef SHAPE
in vec3 vShape;
in vec3 vShapeNormal;
#endif
uniform vec4 tint;      // w: opacity
uniform vec4 finish;    // roughness, metalness, light from the sky, size of one repeat in metres
uniform vec2 bump;
uniform vec3 glow;
uniform float side;
uniform sampler2D map;
uniform sampler2D normalMap;
uniform sampler2D roughMap;
uniform sampler2D metalMap;
uniform sampler2D noise;
${LIGHT}
#ifdef GLOVE
${NOISE3}
#endif
layout(location = 0) out vec4 result;

void main() {
  vec3 flat_ = normalize(vNormal);
#ifdef TWO_SIDED
  if (!gl_FrontFacing) flat_ = -flat_;
#endif
  vec3 n = flat_;
#ifdef RELIEF
  // Bumps, gloss and creases in one picture.
  vec4 relief = texture(normalMap, vUv);
#endif
#ifdef NORMAL_MAP
  // Which way the picture runs over the surface, worked out from neighbouring dots.
  vec3 q0 = dFdx(vPos), q1 = dFdy(vPos);
  vec2 s0 = dFdx(vUv), s1 = dFdy(vUv);
  vec3 a = cross(q1, n), b = cross(n, q0);
  vec3 t = a * s0.x + b * s1.x, u = a * s0.y + b * s1.y;
  float big = max(dot(t, t), dot(u, u));
  if (big > 0.0) {
#ifdef RELIEF
    vec3 m = vec3(relief.xy * 2.0 - 1.0, 0.0);
    m.z = sqrt(max(0.0, 1.0 - dot(m.xy, m.xy)));
#else
    vec3 m = texture(normalMap, vUv).xyz * 2.0 - 1.0;
#endif
    m.xy *= bump;
    n = normalize((t * m.x + u * m.y) * inversesqrt(big) + n * m.z);
  }
#endif
  vec3 c = tint.rgb;
  float alpha = tint.a;
  float rough = finish.x;
  float metal = finish.y;
  float open = finish.z;
#ifdef MAP
  vec4 texel = texture(map, vUv);
  c *= texel.rgb;
#endif
#ifdef FACE
  rough = texel.a;
#endif
#ifdef ORM
#ifdef RELIEF
  vec3 orm = vec3(relief.a, relief.b, 0.0);
#else
  vec3 orm = texture(roughMap, vUv).rgb;
#endif
  rough *= orm.g;
  metal *= orm.b;
#else
#ifdef ROUGH_MAP
  rough *= texture(roughMap, vUv).g;
#endif
#ifdef METAL_MAP
  metal *= texture(metalMap, vUv).b;
#endif
#endif
#ifdef SURFACE
  open *= orm.r;
  vec2 metres = vUv * finish.w;
#if SURFACE == 1
  // Walls: variation far larger than one repeat, and rain streaks running down from the roofline.
  vec3 broad = texture(noise, metres / 19.0).rgb;
  float streak = texture(noise, metres / vec2(3.1, 38.0)).b;
  float shade = mix(1.0 - 0.2 * WALL, 1.0 + 0.13 * WALL, broad.r) * (1.0 - smoothstep(0.45, 1.0, streak) * broad.g * 0.24 * (1.0 - abs(flat_.y)));
  c *= mix(vec3(1.05, 0.99, 0.91), vec3(0.96, 1.0, 1.04), broad.g) * shade;
  rough = clamp(rough - (broad.r - 0.5) * 0.22, 0.05, 1.0);
#elif SURFACE == 2
  // Ground: packed dirt fills some areas, and dried salt sits in the joints of others.
  vec3 broad = texture(noise, metres / 27.0).rgb;
  vec3 mid = texture(noise, metres.yx / 7.3).rgb;
  float lum = dot(c, vec3(0.33));
  float dirt = smoothstep(0.55, 0.9, broad.g) * 0.55;
  float salt = smoothstep(0.6, 0.95, mid.b * 0.35 + broad.b * 0.2 + mid.r * 0.55) * smoothstep(0.24, 0.07, lum);
  c *= mix(vec3(1.08, 0.99, 0.87), vec3(0.95, 1.0, 1.05), mid.r) * (mix(0.74, 1.16, broad.r) * mix(0.86, 1.12, mid.g));
  c = mix(mix(c, vec3(0.2, 0.158, 0.112) * (lum + 0.72), dirt), vec3(0.62, 0.6, 0.55), salt * 0.75);
  rough = clamp(rough + dirt * 0.2 - (mid.g - 0.5) * 0.24, 0.05, 1.0);
#elif SURFACE == 3
  // Window glass under a film of dust: dull in patches, clear enough elsewhere to mirror the sky.
  float film = texture(noise, metres * 0.43).r * 0.5 + 0.15;
  c = mix(c, vec3(0.3, 0.27, 0.22), film * 0.55);
  rough = mix(rough * 0.6, rough + 0.45, film);
#endif
#endif
#ifdef COLOR
  c *= vColor;
#endif
#ifdef PBR
  rough = vPbr.x;
  metal = vPbr.y;
#ifdef GRAIN
  rough = clamp(rough + (texture(noise, vShape.zy * 9.0 + vShape.x * 5.0).r - 0.5) * 0.3, 0.08, 1.0);
#endif
#endif
#ifdef GLOVE
  // Knitted back, leather palm, moulded knuckle guard, all painted from the rest shape.
  float back = vShapeNormal.x * side;
  float palm = smoothstep(0.05, 0.4, -back);
  float weave = sin(vShape.y * 1500.0) * sin(vShape.z * 1500.0) * 0.5 + 0.5;
  float grain = noise3(vShape * 260.0) * 0.5 + 0.5;
  float hard = max(smoothstep(0.55, 0.8, back) * smoothstep(0.013, 0.009, abs(vShape.y + 0.03)), smoothstep(0.009, 0.007, abs(vShape.y - 0.058)));
#ifdef TAN
  vec3 knit = vec3(0.13, 0.095, 0.058), hide = vec3(0.052, 0.033, 0.019);
#else
  vec3 knit = vec3(0.028, 0.032, 0.038), hide = vec3(0.009, 0.0095, 0.011);
#endif
  c = mix(mix(knit * (weave * 0.5 + 0.6), hide * (grain * 0.7 + 0.65), palm), vec3(0.011, 0.011, 0.012), hard);
  rough = mix(mix(0.95, grain * 0.2 + 0.74, palm), 0.42, hard);
#endif
#ifdef GRIP
  c *= 0.62;
  rough = min(1.0, rough * 0.35 + 0.6);
  metal *= 0.35;
#endif
#ifdef SLIDE
  c *= 0.8;
  rough = min(1.0, rough * 0.5 + 0.3);
  metal *= 0.9;
#endif
#ifdef HELD
  open *= eye.w;
#endif
  vec3 extra = glow;
#ifdef SLIDE
  extra += vec3(0.5, 0.58, 0.68) * (pow(1.0 - clamp(dot(n, normalize(eye.xyz - vPos)), 0.0, 1.0), 3.5) * 0.42 * eye.w);
#endif
#ifdef BAKED
  open *= vLight.a;
  extra += c * vLight.rgb;
#endif
#ifdef STAIN
  // Dirt fades out softly; salt ends in a broken, grainy edge.
  float g = texture(noise, (vPos.xz + vPos.y) * 2.3).b;
  float soft = clamp(vLight.a * (vLight.a * 0.5 + 0.5) * (g * 0.5 + 0.72), 0.0, 1.0);
  c = vLight.rgb;
  alpha = mix(soft, smoothstep(0.25, 1.15, vLight.a + (g - 0.5) * 0.9) * 0.8, step(0.3, vLight.r));
  if (alpha < 0.012) discard;
  open = 1.0;
  extra = vec3(0.0);
#endif
#ifdef PLAIN
  result = vec4(c, alpha);
#else
  result = vec4(lit(c, rough, metal, open, extra, n, flat_, vPos), alpha);
#endif
}`;

/** Bullet holes, scorch and blood: pictures lying on surfaces, trimmed where the surface ends. */
export const MARK_VERTEX = `${HEAD}${FRAME}
layout(location = 0) in vec3 position;
layout(location = 2) in vec2 uv;
layout(location = 6) in vec4 crop;
layout(location = 7) in vec2 turn;
layout(location = 8) in mat4 instance;
out vec3 vPos;
out vec3 vNormal;
out vec2 vUv;
void main() {
  vec4 p = instance * vec4(position, 1.0);
  vPos = p.xyz;
  vNormal = instance[2].xyz;
  vec2 c = crop.xy + uv * crop.zw - 0.5;
  vUv = vec2(c.x * turn.x - c.y * turn.y, c.x * turn.y + c.y * turn.x) + 0.5;
  gl_Position = viewProj * p;
}`;
export const MARK_FRAGMENT = `${HEAD}${FRAME}
in vec3 vPos;
in vec3 vNormal;
in vec2 vUv;
uniform vec4 finish;
uniform sampler2D map;
${LIGHT}
layout(location = 0) out vec4 result;
void main() {
  vec4 t = texture(map, vUv);
  vec3 n = normalize(vNormal);
  result = vec4(lit(t.rgb, finish.x, 0.0, 1.0, vec3(0.0), n, n, vPos), t.a);
}`;

/** Smoke, sparks and flashes: pictures that always face the eye. */
export const PUFF_VERTEX = `${HEAD}${FRAME}
layout(location = 0) in vec3 position;
layout(location = 2) in vec2 uv;
layout(location = 3) in vec4 iCol;
layout(location = 4) in vec4 iPos;
layout(location = 5) in vec2 iMisc;
out vec4 vColor;
out vec2 vUv;
out vec3 vPos;
void main() {
  float s = sin(iMisc.x), c = cos(iMisc.x);
  vec2 k = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * iPos.w;
  vPos = iPos.xyz + right.xyz * k.x + up.xyz * k.y;
  vColor = iCol;
  vUv = vec2((uv.x + iMisc.y) / 3.0, uv.y);
  gl_Position = viewProj * vec4(vPos, 1.0);
}`;
export const PUFF_FRAGMENT = `${HEAD}${FRAME}
in vec4 vColor;
in vec2 vUv;
in vec3 vPos;
uniform sampler2D map;
uniform float hazy;
layout(location = 0) out vec4 result;
void main() {
  float z = dot(vPos - eye.xyz, forward.xyz) * 0.0055;
  result = vec4(mix(vec3(0.7, 0.7, 0.69), vColor.rgb, max(exp(-z * z), 1.0 - hazy)), vColor.a * texture(map, vUv).a);
}`;
export const STREAK_VERTEX = `${HEAD}${FRAME}
layout(location = 0) in vec3 position;
layout(location = 2) in vec2 uv;
layout(location = 3) in vec3 iC;
layout(location = 4) in vec4 iA;
layout(location = 5) in vec3 iB;
out vec3 vColor;
out vec2 vUv;
void main() {
  vec3 p = mix(iA.xyz, iB, position.y + 0.5);
  p += normalize(cross(iB - iA.xyz, eye.xyz - p)) * (position.x * iA.w);
  vColor = iC;
  vUv = uv;
  gl_Position = viewProj * vec4(p, 1.0);
}`;
export const STREAK_FRAGMENT = `${HEAD}
in vec3 vColor;
in vec2 vUv;
layout(location = 0) out vec4 result;
void main() { result = vec4(vColor, (1.0 - abs(vUv.x - 0.5) * 2.0) * vUv.y); }`;

/** One triangle that covers the whole picture. */
export const SCREEN_VERTEX = `${HEAD}
out vec2 vUv;
void main() {
  vUv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
}`;
const EQUIRECT = `vec2 around(vec3 d) { return vec2(atan(d.z, d.x) * 0.15915494 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.31830989 + 0.5); }`;
export const SKY_FRAGMENT = `${HEAD}${FRAME}
in vec2 vUv;
uniform sampler2D map;
uniform vec4 lens;   // half width and height of the view at one metre; z: whether the picture is squeezed
${EQUIRECT}
layout(location = 0) out vec4 result;
void main() {
  vec2 p = (vUv * 2.0 - 1.0) * lens.xy;
  vec3 c = textureLod(map, around(normalize(forward.xyz + right.xyz * p.x + up.xyz * p.y)), 0.0).rgb;
  // Undo the squeeze: stored = sqrt(c / (1 + c)).
  if (lens.z > 0.5) c = c * c / max(1.0 - c * c, vec3(0.008));
  result = vec4(c, 1.0);
}`;
/** Blurs the sky for reflections on rougher and rougher surfaces. Runs once, while loading. */
export const BLUR_SKY_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
uniform vec4 lens;   // face, roughness, width of the source picture, strength
${EQUIRECT}
layout(location = 0) out vec4 result;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  int face = int(lens.x);
  vec3 n = normalize(face == 0 ? vec3(1.0, -p.y, -p.x) : face == 1 ? vec3(-1.0, -p.y, p.x) : face == 2 ? vec3(p.x, 1.0, p.y) : face == 3 ? vec3(p.x, -1.0, -p.y) : face == 4 ? vec3(p.x, -p.y, 1.0) : vec3(-p.x, -p.y, -1.0));
  if (lens.y < 0.01) {
    result = vec4(min(textureLod(map, around(n), 2.0).rgb, vec3(60.0)) * lens.w, 1.0);
    return;
  }
  vec3 t = normalize(cross(abs(n.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0), n)), b = cross(n, t);
  float a = lens.y * lens.y;
  vec3 sum = vec3(0.0);
  float total = 0.0;
  const int N = 96;
  for (int i = 0; i < N; i++) {
    float u = (float(i) + 0.5) / float(N), w = float(i) * 2.399963;
    float ct = sqrt((1.0 - u) / (1.0 + (a * a - 1.0) * u)), st = sqrt(1.0 - ct * ct);
    vec3 h = t * (cos(w) * st) + b * (sin(w) * st) + n * ct;
    vec3 l = reflect(-n, h);
    float nl = dot(n, l);
    if (nl <= 0.0) continue;
    float d = ct * ct * (a * a - 1.0) + 1.0;
    float pdf = a * a / (3.14159 * d * d) * 0.25;
    // Each look covers more sky the rarer it is, so read a smaller copy of the picture for it.
    float lod = max(0.0, 0.5 * log2(lens.z * lens.z * 0.5 / (4.0 * 3.14159) / (float(N) * pdf + 1e-4)) + 1.0);
    sum += min(textureLod(map, around(l), lod).rgb, vec3(60.0)) * nl;
    total += nl;
  }
  result = vec4(sum / total * lens.w, 1.0);
}`;

/** Darkens creases: looks at eight neighbours and counts how far they rise above the surface. Also writes how far away it is. */
export const CREASE_FRAGMENT = `${HEAD}
uniform highp sampler2D map;
uniform vec4 lens;   // half width and height of the view at one metre, near, far
layout(location = 0) out vec4 result;
ivec2 size;
vec3 at(ivec2 p) {
  p = clamp(p, ivec2(0), size - 1);
  float z = lens.z * lens.w / (lens.w - texelFetch(map, p, 0).r * (lens.w - lens.z));
  return vec3(((vec2(p) + 0.5) / vec2(size) * 2.0 - 1.0) * lens.xy * z, -z);
}
void main() {
  size = textureSize(map, 0);
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec3 p = at(c);
  if (-p.z > 60.0) { result = vec4(1.0, -p.z, 0.0, 0.0); return; }
  // The nearer neighbour on each side, so edges do not smear.
  vec3 l = p - at(c - ivec2(1, 0)), r = at(c + ivec2(1, 0)) - p, d = p - at(c - ivec2(0, 1)), u = at(c + ivec2(0, 1)) - p;
  vec3 n = normalize(cross(abs(l.z) < abs(r.z) ? l : r, abs(d.z) < abs(u.z) ? d : u));
  float reach = min(0.5 * float(size.y) / (2.0 * lens.y * -p.z), float(size.y) * 0.16);
  float turn = float((c.x & 3) * 4 + (c.y & 3)) * 0.3927 + float((c.x ^ c.y) & 3) * 0.7;
  float sum = 0.0;
  for (int i = 0; i < 8; i++) {
    float k = (float(i) + 0.5) / 8.0, w = float(i) * 2.399963 + turn;
    vec3 v = at(c + ivec2(vec2(cos(w), sin(w)) * (k * reach + 1.0))) - p;
    float q = dot(v, v);
    sum += max(0.0, dot(v, n) - 0.012 - 0.002 * -p.z) / (q + 0.01) * sqrt(q) * max(0.0, 1.0 - q * 4.0);
  }
  result = vec4(pow(clamp(1.0 - sum * 0.255, 0.0, 1.0), 1.3), -p.z, 0.0, 0.0);
}`;
/** Averages the crease pattern over four dots in one direction, without crossing edges. Runs once along and once across. */
export const SMOOTH_FRAGMENT = `${HEAD}
uniform highp sampler2D map;
uniform vec4 lens;   // direction
layout(location = 0) out vec4 result;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy), top = textureSize(map, 0) - 1, way = ivec2(lens.xy);
  float z = texelFetch(map, c, 0).g, s = 0.0, t = 0.0;
  for (int i = -2; i < 2; i++) {
    vec2 p = texelFetch(map, clamp(c + way * i, ivec2(0), top), 0).rg;
    float w = max(0.02, 1.0 - abs(p.g - z) / (0.03 * z + 0.03));
    s += p.r * w;
    t += w;
  }
  result = vec4(s / t, z, 0.0, 0.0);
}`;
/** Packs the pictures for bumps, gloss and creases into one, so drawing a wall looks up one picture fewer. */
export const PACK_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
uniform sampler2D normalMap;
layout(location = 0) out vec4 result;
void main() { result = vec4(texture(map, vUv).xy, texture(normalMap, vUv).gr); }`;
/** Keeps only what is brighter than sunlit plaster: flashes, tracers, fire and the sun. */
export const BRIGHT_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
layout(location = 0) out vec4 result;
void main() {
  vec2 d = 1.0 / vec2(textureSize(map, 0));
  vec3 s = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec3 c = min(textureLod(map, vUv + d * (vec2(i & 1, i >> 1) * 2.0 - 1.0), 0.0).rgb, vec3(40.0));
    s += c * smoothstep(3.2, 3.4, dot(c, vec3(0.2126, 0.7152, 0.0722)));
  }
  result = vec4(s * 0.25, 1.0);
}`;
export const SHRINK_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
layout(location = 0) out vec4 result;
void main() {
  vec2 d = 1.0 / vec2(textureSize(map, 0));
  result = vec4((textureLod(map, vUv, 0.0).rgb * 4.0 + textureLod(map, vUv + d, 0.0).rgb + textureLod(map, vUv - d, 0.0).rgb
    + textureLod(map, vUv + vec2(d.x, -d.y), 0.0).rgb + textureLod(map, vUv + vec2(-d.x, d.y), 0.0).rgb) / 8.0, 1.0);
}`;
export const GROW_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
layout(location = 0) out vec4 result;
void main() {
  vec2 d = 1.0 / vec2(textureSize(map, 0));
  vec3 s = vec3(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) s += textureLod(map, vUv + d * vec2(i, j), 0.0).rgb * float((2 - abs(i)) * (2 - abs(j)));
  result = vec4(s / 16.0, 1.0);
}`;
/** Puts the picture together: creases, glow, colour grade, film curve and screen colours. */
export const FINISH_FRAGMENT = `${HEAD}
in vec2 vUv;
uniform sampler2D map;
#ifdef CREASES
uniform sampler2D creases;
#endif
#ifdef BLOOM
uniform sampler2D bloom;
#endif
layout(location = 0) out vec4 result;
void main() {
  vec3 c = textureLod(map, vUv, 0.0).rgb;
#ifdef CREASES
  c *= mix(1.0, textureLod(creases, vUv, 0.0).r, 0.8);
#endif
#ifdef BLOOM
  c += textureLod(bloom, vUv, 0.0).rgb * 0.2;
#endif
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  vec3 tone = mix(vec3(0.95, 0.99, 1.07), vec3(1.035, 1.005, 0.95), smoothstep(0.04, 0.9, luma));
  c = max(mix(vec3(luma), c, 1.1), 0.0) * tone * (smoothstep(0.85, 0.3, length(vUv - 0.5)) * 0.22 + 0.78) * (0.82 / 0.6);
  c = mat3(0.59719, 0.076, 0.0284, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * c;
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.432951) + 0.238081);
  c = clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * c, 0.0, 1.0);
  c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  // A trace of noise hides the steps in smooth skies.
  result = vec4(c + (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0, 1.0);
}`;
