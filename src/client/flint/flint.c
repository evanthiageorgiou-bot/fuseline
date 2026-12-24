// Flint: Fuseline's own renderer. Draws the whole picture on the processor, so it needs no graphics card, driver or WebGL.
//
// The level is a list of flat, four-cornered faces with light and shadows worked out ahead of time. They are drawn nearest
// first, eight pixels at a time: the depth test comes before any texture is read, so hidden walls cost next to nothing.
// Texture coordinates and light are exact every eighth pixel and blended in between, the way Quake did it. Textures are
// smoothed between texels like on a graphics card.
// Everything that moves is drawn as small triangles lit per corner.
//
// Build with `npm run flint`. There is no C library here: only what is in this file.
#include <wasm_simd128.h>

#define EXPORT(name) __attribute__((export_name(#name))) name
#define MAX_W 1920
#define MAX_H 1088
#define PAD 16
#define MAX_POLYS 32768
#define MAX_VERTS 32768
#define MAX_TEX 256
#define NEAR 0.03f

typedef unsigned int u32;
typedef unsigned char u8;
typedef unsigned short u16;

extern u8 __heap_base;
static u32 heap = 0;

/** Memory that is never given back, except all at once by `rewind_to`. */
u8 *EXPORT(alloc)(u32 bytes) {
  if (!heap) heap = (u32)&__heap_base;
  heap = (heap + 63) & ~63u;
  u32 at = heap;
  heap += bytes;
  u32 have = __builtin_wasm_memory_size(0) << 16;
  if (heap > have) __builtin_wasm_memory_grow(0, (heap - have + 65535) >> 16);
  return (u8 *)at;
}
u32 EXPORT(mark)(void) { return (u32)alloc(0); }
void EXPORT(rewind_to)(u32 at) { heap = at; }

static inline float minf(float a, float b) { return a < b ? a : b; }
static inline float maxf(float a, float b) { return a > b ? a : b; }
static inline float absf(float a) { return __builtin_fabsf(a); }
static inline int mini(int a, int b) { return a < b ? a : b; }
static inline int maxi(int a, int b) { return a > b ? a : b; }
/** First pixel whose centre is at or after x. */
static inline int first(float x) { return (int)__builtin_ceilf(x - 0.5f); }
/** Whole part of log2, zero for anything below 2. */
static inline int lod(float x) {
  if (!(x > 2.0f)) return 0;
  union { float f; u32 i; } k = { x };
  return (int)(k.i >> 23) - 127;
}

// --- Picture -------------------------------------------------------------------------------------------------------------

static u32 *color;
/** One over distance: larger is nearer, zero is empty. */
static float *depth;
static int W, H, stride;
static struct { int faces, tris, pixels; } stats;

u32 *EXPORT(init)(void) {
  u32 n = (MAX_W + PAD) * MAX_H;
  color = (u32 *)alloc(n * 4);
  depth = (float *)alloc(n * 4);
  return color;
}
/** The picture is packed without gaps, so the page can show it straight from memory. Width must be a multiple of 8. */
void EXPORT(resize)(int w, int h) {
  W = stride = mini(w, MAX_W);
  H = mini(h, MAX_H);
}
void *EXPORT(counters)(void) { return &stats; }

static struct { float r[3], u[3], f[3], p[3], fx, fy, cx, cy; float side[4][3]; } cam;
float *EXPORT(camera)(void) { return cam.r; }

/** Starts a picture. The page has filled in `camera` first. */
void EXPORT(begin)(void) {
  __builtin_memset(depth, 0, (u32)(stride * H) * 4);
  stats.faces = stats.tris = stats.pixels = 0;
  // Inward normals of the four sides of the view, for skipping what is off screen.
  float l = cam.cx / cam.fx, r = (W - cam.cx) / cam.fx, t = cam.cy / cam.fy, b = (H - cam.cy) / cam.fy;
  float k[4][3] = { { 1, 0, l }, { -1, 0, r }, { 0, -1, t }, { 0, 1, b } };
  for (int i = 0; i < 4; i++) {
    float len = 1 / __builtin_sqrtf(1 + k[i][2] * k[i][2]);
    for (int j = 0; j < 3; j++) cam.side[i][j] = (cam.r[j] * k[i][0] + cam.u[j] * k[i][1] + cam.f[j] * k[i][2]) * len;
  }
}
/**
 * For every block of 8 by 8 pixels, how far away its furthest pixel is. Anything further than that everywhere it would
 * show is hidden, and is skipped without looking at a single pixel. Brought up to date now and then while drawing.
 */
static float furthest[(MAX_W / 8) * (MAX_H / 8 + 1)];
static void updateFurthest(void) {
  int n = 0;
  for (int y = 0; y < H; y += 8) {
    int rows = mini(8, H - y);
    for (int x = 0; x < W; x += 8) {
      const float *z = depth + y * stride + x;
      v128_t a = wasm_v128_load(z), b = wasm_v128_load(z + 4);
      for (int i = 1; i < rows; i++) {
        a = wasm_f32x4_pmin(a, wasm_v128_load(z + i * stride));
        b = wasm_f32x4_pmin(b, wasm_v128_load(z + i * stride + 4));
      }
      a = wasm_f32x4_pmin(a, b);
      a = wasm_f32x4_pmin(a, wasm_i32x4_shuffle(a, a, 2, 3, 0, 1));
      furthest[n++] = minf(wasm_f32x4_extract_lane(a, 0), wasm_f32x4_extract_lane(a, 1));
    }
  }
}
/** Whether something this near could show anywhere in a part of the picture. */
static int uncovered(float x0, float y0, float x1, float y1, float iz) {
  int a = maxi(0, (int)x0 >> 3), b = mini(W - 1, (int)x1) >> 3, c = maxi(0, (int)y0 >> 3), d = mini(H - 1, (int)y1) >> 3;
  for (int y = c; y <= d; y++) for (int x = a; x <= b; x++) if (furthest[y * (W >> 3) + x] < iz) return 1;
  return 0;
}

int EXPORT(sees)(float x, float y, float z, float r) {
  x -= cam.p[0]; y -= cam.p[1]; z -= cam.p[2];
  if (x * cam.f[0] + y * cam.f[1] + z * cam.f[2] < -r) return 0;
  for (int i = 0; i < 4; i++) if (x * cam.side[i][0] + y * cam.side[i][1] + z * cam.side[i][2] < -r) return 0;
  return 1;
}
/** Like `sees`, but also false for what the level hides. Only right once the level is drawn. */
int EXPORT(shows)(float x, float y, float z, float r) {
  if (!sees(x, y, z, r)) return 0;
  x -= cam.p[0]; y -= cam.p[1]; z -= cam.p[2];
  float w = x * cam.f[0] + y * cam.f[1] + z * cam.f[2] - r;
  if (w < 0.1f) return 1;
  // Measured at its near side, which only ever makes it look larger than it is.
  float iz = 1 / w, sx = (x * cam.r[0] + y * cam.r[1] + z * cam.r[2]) * iz, sy = (x * cam.u[0] + y * cam.u[1] + z * cam.u[2]) * iz, k = r * iz;
  float far = 1 / (w + 2 * r) / iz;
  return uncovered(cam.cx + (minf(sx, sx * far) - k) * cam.fx, cam.cy - (maxf(sy, sy * far) + k) * cam.fy, cam.cx + (maxf(sx, sx * far) + k) * cam.fx, cam.cy - (minf(sy, sy * far) - k) * cam.fy, iz);
}

// --- Textures ------------------------------------------------------------------------------------------------------------

typedef struct { u32 *mip[12]; int lw, lh, levels; } Tex;
static Tex tex[MAX_TEX];
static int texCount = 0;

/** Sides must be powers of two. Returns the texture's number; its pixels go to `texture_data`. */
int EXPORT(texture)(int lw, int lh) {
  if (texCount == MAX_TEX) return 0;
  Tex *t = &tex[texCount];
  t->lw = lw;
  t->lh = lh;
  t->levels = maxi(1, mini(lw, lh) - 1);
  for (int l = 0; l < t->levels; l++) t->mip[l] = (u32 *)alloc(4u << (lw - l + lh - l));
  return texCount++;
}
u32 *EXPORT(texture_data)(int id) { return tex[id].mip[0]; }
int EXPORT(textures)(int keep) {
  if (keep >= 0) texCount = keep;
  return texCount;
}
/** Makes the smaller versions once the full one is filled in. */
void EXPORT(shrink)(int id) {
  Tex *t = &tex[id];
  for (int l = 1; l < t->levels; l++) {
    const u32 *s = t->mip[l - 1];
    int w = 1 << (t->lw - l), h = 1 << (t->lh - l), sw = w * 2;
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      u32 a = s[y * 2 * sw + x * 2], b = s[y * 2 * sw + x * 2 + 1], c = s[(y * 2 + 1) * sw + x * 2], d = s[(y * 2 + 1) * sw + x * 2 + 1], o = 0;
      for (int k = 0; k < 32; k += 8) o |= ((((a >> k) & 255) + ((b >> k) & 255) + ((c >> k) & 255) + ((d >> k) & 255) + 2) >> 2) << k;
      t->mip[l][y * w + x] = o;
    }
  }
}

// --- Level ---------------------------------------------------------------------------------------------------------------

/** Corners hold x, y, z, texture u and v in texels, and a place in the light picture. */
typedef struct { float v[4][7]; float n[3], d, c[3], r; int tex, pad[3]; } Face;
static Face *faces;
static int faceCount = 0;
static u32 *lightmap;
static int lightW;
/** What culling needs of each face, kept together, and a ball around every 32 faces in a row. */
static struct { float n[3], d, c[3], r; } brief[MAX_POLYS];
static float group[MAX_POLYS / 32 + 1][4];
static u16 order[MAX_POLYS], bucketOf[MAX_POLYS];

Face *EXPORT(level)(int count, int w, int h) {
  faceCount = mini(count, MAX_POLYS);
  faces = (Face *)alloc((u32)faceCount * sizeof(Face));
  lightW = w;
  lightmap = (u32 *)alloc((u32)(w * (h + 1) + 1) * 4);
  return faces;
}
/** Call once the faces are filled in. Works best when faces that are near each other follow each other. */
void EXPORT(seal_level)(void) {
  for (int i = 0; i < faceCount; i++) __builtin_memcpy(&brief[i], faces[i].n, 32);
  for (int g = 0; g * 32 < faceCount; g++) {
    int from = g * 32, to = mini(faceCount, from + 32);
    float *b = group[g];
    b[0] = b[1] = b[2] = b[3] = 0;
    for (int i = from; i < to; i++) for (int k = 0; k < 3; k++) b[k] += brief[i].c[k] / (to - from);
    for (int i = from; i < to; i++) {
      float x = brief[i].c[0] - b[0], y = brief[i].c[1] - b[1], z = brief[i].c[2] - b[2];
      b[3] = maxf(b[3], __builtin_sqrtf(x * x + y * y + z * z) + brief[i].r);
    }
  }
}
u32 *EXPORT(light_data)(void) { return lightmap; }

/** Smoothly blended light, 128 meaning unchanged, in 16 bit lanes. Twice over, for two pixels. */
static inline v128_t lightAt(float u, float v) {
  int x = (int)(u * 128), y = (int)(v * 128);
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  const u32 *p = lightmap + (y >> 7) * lightW + (x >> 7);
  int fx = x & 127, fy = y & 127;
  v128_t top = wasm_u16x8_load8x8(p), bottom = wasm_u16x8_load8x8(p + lightW);
  v128_t m = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_mul(top, wasm_i16x8_splat(128 - fy)), wasm_i16x8_mul(bottom, wasm_i16x8_splat(fy))), 7);
  v128_t right = wasm_i64x2_shuffle(m, m, 1, 1);
  m = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_mul(m, wasm_i16x8_splat(128 - fx)), wasm_i16x8_mul(right, wasm_i16x8_splat(fx))), 7);
  return wasm_i64x2_shuffle(m, m, 0, 0);
}

static float left[MAX_H], right[MAX_H];
/** Notes where one edge crosses each row. Corners run counter-clockwise, so an edge going down bounds the left and one going up the right. */
static inline void edge(float x0, float y0, float x1, float y1) {
  float *side = left;
  if (y0 > y1) {
    float t = x0; x0 = x1; x1 = t;
    t = y0; y0 = y1; y1 = t;
    side = right;
  }
  int a = maxi(0, first(y0)), b = mini(H, first(y1));
  if (a >= b) return;
  float k = (x1 - x0) / (y1 - y0), x = x0 + (a + 0.5f - y0) * k;
  for (int y = a; y < b; y++, x += k) side[y] = x;
}

static const float PART[9] = { 0, 1, 1 / 2.f, 1 / 3.f, 1 / 4.f, 1 / 5.f, 1 / 6.f, 1 / 7.f, 1 / 8.f };

static inline v128_t gather(const u32 *src, v128_t at) {
  v128_t p = wasm_v128_load32_zero(src + wasm_i32x4_extract_lane(at, 0));
  p = wasm_v128_load32_lane(src + wasm_i32x4_extract_lane(at, 1), p, 1);
  p = wasm_v128_load32_lane(src + wasm_i32x4_extract_lane(at, 2), p, 2);
  return wasm_v128_load32_lane(src + wasm_i32x4_extract_lane(at, 3), p, 3);
}

static void drawFace(const Face *f) {
  float in[4][7], c[8][7];
  int behind = 0;
  for (int i = 0; i < 4; i++) {
    float x = f->v[i][0] - cam.p[0], y = f->v[i][1] - cam.p[1], z = f->v[i][2] - cam.p[2];
    in[i][0] = x * cam.r[0] + y * cam.r[1] + z * cam.r[2];
    in[i][1] = x * cam.u[0] + y * cam.u[1] + z * cam.u[2];
    in[i][2] = x * cam.f[0] + y * cam.f[1] + z * cam.f[2];
    for (int k = 3; k < 7; k++) in[i][k] = f->v[i][k];
    behind += in[i][2] < NEAR;
  }
  if (behind == 4) return;
  int n = 0;
  for (int i = 0; i < 4; i++) {
    const float *a = in[i], *b = in[(i + 1) & 3];
    if (a[2] >= NEAR) { __builtin_memcpy(c[n++], a, 28); }
    if ((a[2] < NEAR) != (b[2] < NEAR)) {
      float t = (NEAR - a[2]) / (b[2] - a[2]);
      for (int k = 0; k < 7; k++) c[n][k] = a[k] + (b[k] - a[k]) * t;
      c[n++][2] = NEAR;
    }
  }
  float x0 = 1e9f, x1 = -1e9f, y0 = 1e9f, y1 = -1e9f, nearest = 0;
  for (int i = 0; i < n; i++) {
    float iz = 1 / c[i][2];
    c[i][0] = cam.cx + c[i][0] * iz * cam.fx;
    c[i][1] = cam.cy - c[i][1] * iz * cam.fy;
    c[i][2] = iz;
    nearest = maxf(nearest, iz);
    x0 = minf(x0, c[i][0]); x1 = maxf(x1, c[i][0]);
    y0 = minf(y0, c[i][1]); y1 = maxf(y1, c[i][1]);
  }
  int top = maxi(0, first(y0)), bottom = mini(H, first(y1));
  if (top >= bottom || first(x0) >= W || first(x1) <= 0 || first(x0) == first(x1) || !uncovered(x0, y0, x1, y1, nearest)) return;
  for (int i = 0; i < n; i++) for (int k = 3; k < 7; k++) c[i][k] *= c[i][2];
  // Everything over distance is a flat slope across the picture. Take it from the largest triangle, which is the most exact.
  float det = 0;
  int bi = 1;
  for (int i = 1; i + 1 < n; i++) {
    float d = (c[i][0] - c[0][0]) * (c[i + 1][1] - c[0][1]) - (c[i + 1][0] - c[0][0]) * (c[i][1] - c[0][1]);
    if (absf(d) > absf(det)) { det = d; bi = i; }
  }
  if (absf(det) < 1e-4f) return;
  const float *A = c[0], *B = c[bi], *C = c[bi + 1];
  float inv = 1 / det, e1x = (B[0] - A[0]) * inv, e1y = (B[1] - A[1]) * inv, e2x = (C[0] - A[0]) * inv, e2y = (C[1] - A[1]) * inv;
  float zx = (B[2] - A[2]) * e2y - (C[2] - A[2]) * e1y, zy = (C[2] - A[2]) * e1x - (B[2] - A[2]) * e2x;
  v128_t a0 = wasm_v128_load(A + 3), b0 = wasm_f32x4_sub(wasm_v128_load(B + 3), a0), c0 = wasm_f32x4_sub(wasm_v128_load(C + 3), a0);
  v128_t ax = wasm_f32x4_sub(wasm_f32x4_mul(b0, wasm_f32x4_splat(e2y)), wasm_f32x4_mul(c0, wasm_f32x4_splat(e1y)));
  v128_t ay = wasm_f32x4_sub(wasm_f32x4_mul(c0, wasm_f32x4_splat(e1x)), wasm_f32x4_mul(b0, wasm_f32x4_splat(e2x)));
  for (int y = top; y < bottom; y++) { left[y] = 1e9f; right[y] = -1e9f; }
  for (int i = 0; i < n; i++) { int j = i + 1 == n ? 0 : i + 1; edge(c[i][0], c[i][1], c[j][0], c[j][1]); }

  // Reads past the ends of a row must stay on this face.
  v128_t lo4 = wasm_v128_load(f->v[0] + 3), hi4 = lo4;
  for (int i = 1; i < 4; i++) {
    lo4 = wasm_f32x4_pmin(lo4, wasm_v128_load(f->v[i] + 3));
    hi4 = wasm_f32x4_pmax(hi4, wasm_v128_load(f->v[i] + 3));
  }
#define KEEP(x) wasm_f32x4_pmin(hi4, wasm_f32x4_pmax(lo4, x))

  const Tex *t = &tex[f->tex];
  stats.faces++;
  const v128_t ramp = wasm_f32x4_make(0, 1, 2, 3), opaque = wasm_i32x4_splat((int)0xff000000u);
  const v128_t zstep = wasm_f32x4_splat(zx), z4 = wasm_f32x4_splat(zx * 4);
  const v128_t zramp = wasm_f32x4_mul(ramp, zstep);
  for (int y = top; y < bottom; y++) {
    int xs = maxi(0, first(left[y])), xe = mini(W, first(right[y]));
    if (xs >= xe) continue;
    float dx = xs + 0.5f - A[0], dy = y + 0.5f - A[1];
    float z = A[2] + dx * zx + dy * zy;
    u32 *out = color + y * stride + xs;
    float *zb = depth + y * stride + xs;
    int fresh = 1;
    v128_t uv0, l0;
    for (int x = xs; x < xe; x += 8, out += 8, zb += 8) {
      int m = mini(8, xe - x);
      float zn = z + zx * m;
      v128_t za = wasm_f32x4_add(wasm_f32x4_splat(z), zramp), zc = wasm_f32x4_add(za, z4);
      v128_t olda = wasm_v128_load(zb), oldc = wasm_v128_load(zb + 4);
      v128_t ma = wasm_f32x4_gt(za, olda), mc = wasm_f32x4_gt(zc, oldc);
      if (m < 8) {
        const v128_t lane = wasm_i32x4_make(0, 1, 2, 3);
        ma = wasm_v128_and(ma, wasm_i32x4_lt(lane, wasm_i32x4_splat(m)));
        mc = wasm_v128_and(mc, wasm_i32x4_lt(lane, wasm_i32x4_splat(m - 4)));
      }
      if (!wasm_v128_any_true(wasm_v128_or(ma, mc))) { z = zn; fresh = 1; continue; }
      if (fresh) {
        uv0 = KEEP(wasm_f32x4_mul(wasm_f32x4_add(a0, wasm_f32x4_add(wasm_f32x4_mul(ax, wasm_f32x4_splat(x + 0.5f - A[0])), wasm_f32x4_mul(ay, wasm_f32x4_splat(dy)))), wasm_f32x4_splat(1 / z)));
        l0 = lightAt(wasm_f32x4_extract_lane(uv0, 2), wasm_f32x4_extract_lane(uv0, 3));
      }
      float w1 = 1 / maxf(zn, 1e-6f);
      v128_t uv1 = KEEP(wasm_f32x4_mul(wasm_f32x4_add(a0, wasm_f32x4_add(wasm_f32x4_mul(ax, wasm_f32x4_splat(x + m + 0.5f - A[0])), wasm_f32x4_mul(ay, wasm_f32x4_splat(dy)))), wasm_f32x4_splat(w1)));
      v128_t l1 = lightAt(wasm_f32x4_extract_lane(uv1, 2), wasm_f32x4_extract_lane(uv1, 3));
      v128_t across = wasm_f32x4_mul(wasm_f32x4_sub(uv1, uv0), wasm_f32x4_splat(PART[m]));
      v128_t down = wasm_f32x4_mul(wasm_f32x4_sub(ay, wasm_f32x4_mul(uv0, wasm_f32x4_splat(zy))), wasm_f32x4_splat(w1));
      float gx = maxf(absf(wasm_f32x4_extract_lane(across, 0)), absf(wasm_f32x4_extract_lane(across, 1)));
      float gy = maxf(absf(wasm_f32x4_extract_lane(down, 0)), absf(wasm_f32x4_extract_lane(down, 1)));
      int l = mini(t->levels - 1, lod(maxf(gx, gy) * 0.75f + minf(gx, gy) * 0.75f));
      const u32 *src = t->mip[l];
      int sh = t->lw - l, um = (1 << sh) - 1, vm = (1 << (t->lh - l)) - 1;
      // 16.16 fixed point, wrapped first so that large coordinates cannot overflow.
      float k = 65536.f / (1 << l), span = (float)(1 << t->lw), us = wasm_f32x4_extract_lane(uv0, 0), vs = wasm_f32x4_extract_lane(uv0, 1), vspan = (float)(1 << t->lh);
      us -= __builtin_floorf(us / span) * span;
      vs -= __builtin_floorf(vs / vspan) * vspan;
      int u = (int)(us * k), v = (int)(vs * k), ui = (int)(wasm_f32x4_extract_lane(across, 0) * k), vi = (int)(wasm_f32x4_extract_lane(across, 1) * k);
      u -= 32768;
      v -= 32768;
      // Four pixels at a time, four texels each, blended across and then down.
      v128_t px[4];
      v128_t U = wasm_i32x4_make(u, u + ui, u + ui * 2, u + ui * 3), V = wasm_i32x4_make(v, v + vi, v + vi * 2, v + vi * 3);
      const v128_t mu = wasm_i32x4_splat(um), mv = wasm_i32x4_splat(vm), one = wasm_i32x4_splat(1), part = wasm_i32x4_splat(127);
      for (int h = 0; h < 2; h++) {
        if (h * 4 >= m) {
          px[2] = px[3] = wasm_i16x8_splat(0);
          break;
        }
        v128_t X = wasm_i32x4_shr(U, 16), Y = wasm_i32x4_shr(V, 16);
        v128_t c0 = wasm_v128_and(X, mu), c1 = wasm_v128_and(wasm_i32x4_add(X, one), mu);
        v128_t r0 = wasm_i32x4_shl(wasm_v128_and(Y, mv), sh), r1 = wasm_i32x4_shl(wasm_v128_and(wasm_i32x4_add(Y, one), mv), sh);
        v128_t t00 = gather(src, wasm_i32x4_add(r0, c0)), t01 = gather(src, wasm_i32x4_add(r0, c1));
        v128_t t10 = gather(src, wasm_i32x4_add(r1, c0)), t11 = gather(src, wasm_i32x4_add(r1, c1));
        v128_t fx = wasm_v128_and(wasm_i32x4_shr(U, 9), part), fy = wasm_v128_and(wasm_i32x4_shr(V, 9), part);
        fx = wasm_v128_or(fx, wasm_i32x4_shl(fx, 16));
        fy = wasm_v128_or(fy, wasm_i32x4_shl(fy, 16));
#define BLEND2(half, x, y) ({ \
        v128_t p = wasm_u16x8_extend_##half##_u8x16(t00), q = wasm_u16x8_extend_##half##_u8x16(t10); \
        p = wasm_i16x8_add(p, wasm_i16x8_shr(wasm_i16x8_mul(wasm_i16x8_sub(wasm_u16x8_extend_##half##_u8x16(t01), p), wasm_i32x4_shuffle(fx, fx, x, x, y, y)), 7)); \
        q = wasm_i16x8_add(q, wasm_i16x8_shr(wasm_i16x8_mul(wasm_i16x8_sub(wasm_u16x8_extend_##half##_u8x16(t11), q), wasm_i32x4_shuffle(fx, fx, x, x, y, y)), 7)); \
        wasm_i16x8_add(p, wasm_i16x8_shr(wasm_i16x8_mul(wasm_i16x8_sub(q, p), wasm_i32x4_shuffle(fy, fy, x, x, y, y)), 7)); })
        px[h * 2] = BLEND2(low, 0, 1);
        px[h * 2 + 1] = BLEND2(high, 2, 3);
        U = wasm_i32x4_add(U, wasm_i32x4_splat(ui * 4));
        V = wasm_i32x4_add(V, wasm_i32x4_splat(vi * 4));
      }
      // Light: 8.7 values, eight steps.
      v128_t dl = wasm_i16x8_sub(l1, l0);
      v128_t la = wasm_i16x8_shl(l0, 3);
      v128_t ls = m == 8 ? dl : wasm_i16x8_shr(wasm_i16x8_mul(dl, wasm_i16x8_splat((short)(8 * 16 * PART[m]))), 4);
      v128_t pair = wasm_i16x8_add(la, wasm_i64x2_shuffle(wasm_i16x8_splat(0), ls, 0, 2)), two = wasm_i16x8_shl(ls, 1);
      v128_t o[2];
      for (int h = 0; h < 2; h++) {
        v128_t lo = wasm_u16x8_shr(wasm_i16x8_mul(px[h * 2], wasm_u16x8_shr(pair, 3)), 7);
        pair = wasm_i16x8_add(pair, two);
        v128_t hi = wasm_u16x8_shr(wasm_i16x8_mul(px[h * 2 + 1], wasm_u16x8_shr(pair, 3)), 7);
        pair = wasm_i16x8_add(pair, two);
        o[h] = wasm_v128_or(wasm_u8x16_narrow_i16x8(lo, hi), opaque);
      }
      wasm_v128_store(zb, wasm_v128_bitselect(za, olda, ma));
      wasm_v128_store(zb + 4, wasm_v128_bitselect(zc, oldc, mc));
      wasm_v128_store(out, wasm_v128_bitselect(o[0], wasm_v128_load(out), ma));
      wasm_v128_store(out + 4, wasm_v128_bitselect(o[1], wasm_v128_load(out + 4), mc));
      stats.pixels += m;
      uv0 = uv1;
      l0 = l1;
      z = zn;
      fresh = 0;
    }
  }
}

void EXPORT(draw_level)(void) {
  static int start[258];
  __builtin_memset(start, 0, sizeof start);
  static u16 seen[MAX_POLYS];
  int n = 0;
  for (int i = 0; i < faceCount; i++) {
    if (!(i & 31) && !sees(group[i >> 5][0], group[i >> 5][1], group[i >> 5][2], group[i >> 5][3])) {
      i += 31;
      continue;
    }
    __typeof__(brief[0]) *f = &brief[i];
    if (cam.p[0] * f->n[0] + cam.p[1] * f->n[1] + cam.p[2] * f->n[2] <= f->d) continue;
    if (!sees(f->c[0], f->c[1], f->c[2], f->r)) continue;
    float x = f->c[0] - cam.p[0], y = f->c[1] - cam.p[1], z = f->c[2] - cam.p[2];
    float dist = __builtin_sqrtf(x * x + y * y + z * z);
    // Too small to make out: bolts and brackets across the street.
    if (f->r * cam.fy < dist * 0.8f) continue;
    int b = maxi(0, mini(255, (int)((dist - f->r * 0.7f) * 4)));
    seen[n] = (u16)i;
    bucketOf[n++] = (u16)b;
    start[b + 1]++;
  }
  for (int i = 1; i < 257; i++) start[i] += start[i - 1];
  for (int i = 0; i < n; i++) order[start[bucketOf[i]]++] = seen[i];
  __builtin_memset(furthest, 0, (u32)((W >> 3) * ((H + 7) >> 3)) * 4);
  int next = W * H / 5;
  for (int i = 0; i < n; i++) {
    drawFace(&faces[order[i]]);
    if (stats.pixels > next) {
      updateFurthest();
      next = stats.pixels + W * H / 12;
    }
  }
  updateFurthest();
}

// --- Things that move ----------------------------------------------------------------------------------------------------

/** Brightness on screen, times 128, for light from 0 to 8. Filled in by the page with the same film curve as the main renderer. */
static u8 curve[1024];
u8 *EXPORT(tone)(void) { return curve; }
static inline float shown(float e) { return curve[mini(1023, (int)(__builtin_sqrtf(maxf(e, 0) * 0.125f) * 1023))]; }

/** Light on whatever is drawn next: from above, from below, and from the sun. */
static struct { float up[3], down[3], sun[3], dir[3]; } lamp;
float *EXPORT(lighting)(void) { return lamp.up; }

typedef struct { float x, y, z, u, v; float l[3]; } Point;
static Point pt[MAX_VERTS];
static float bones[256][12];
float *EXPORT(bone_data)(void) { return bones[0]; }

enum { TWO_SIDED = 1, BLEND = 2 };

static void rasterTri(const Point *a, const Point *b, const Point *c, const Tex *t, int flags) {
  float area = (b->x - a->x) * (c->y - a->y) - (c->x - a->x) * (b->y - a->y);
  if (area >= 0) {
    if (!(flags & TWO_SIDED) || area == 0) return;
    const Point *s = b; b = c; c = s;
    area = -area;
  }
  float x0 = minf(a->x, minf(b->x, c->x)), x1 = maxf(a->x, maxf(b->x, c->x)), y0 = minf(a->y, minf(b->y, c->y)), y1 = maxf(a->y, maxf(b->y, c->y));
  int top = maxi(0, first(y0)), bottom = mini(H, first(y1));
  if (top >= bottom || first(x0) >= W || first(x1) <= 0 || first(x0) == first(x1)) return;
  float inv = 1 / area, e1x = (b->x - a->x) * inv, e1y = (b->y - a->y) * inv, e2x = (c->x - a->x) * inv, e2y = (c->y - a->y) * inv;
#define SLOPE(A, B, C, gx, gy) float gx = ((B) - (A)) * e2y - ((C) - (A)) * e1y, gy = ((C) - (A)) * e1x - ((B) - (A)) * e2x
  SLOPE(a->z, b->z, c->z, zx, zy);
  float ua = a->u * a->z, va = a->v * a->z;
  SLOPE(ua, b->u * b->z, c->u * c->z, ux, uy);
  SLOPE(va, b->v * b->z, c->v * c->z, vx, vy);
  int l = mini(t->levels - 1, lod(absf(((b->u - a->u) * (c->v - a->v) - (c->u - a->u) * (b->v - a->v)) * inv)) >> 1);
  const u32 *src = t->mip[l];
  int sh = t->lw - l, um = (1 << sh) - 1, vm = (1 << (t->lh - l)) - 1;
  float k = 1.f / (1 << l);
  v128_t la = wasm_f32x4_make(a->l[0], a->l[1], a->l[2], 128), lb = wasm_f32x4_sub(wasm_f32x4_make(b->l[0], b->l[1], b->l[2], 128), la), lc = wasm_f32x4_sub(wasm_f32x4_make(c->l[0], c->l[1], c->l[2], 128), la);
  v128_t lx = wasm_f32x4_sub(wasm_f32x4_mul(lb, wasm_f32x4_splat(e2y)), wasm_f32x4_mul(lc, wasm_f32x4_splat(e1y)));
  v128_t ly = wasm_f32x4_sub(wasm_f32x4_mul(lc, wasm_f32x4_splat(e1x)), wasm_f32x4_mul(lb, wasm_f32x4_splat(e2x)));
  for (int y = top; y < bottom; y++) { left[y] = 1e9f; right[y] = -1e9f; }
  edge(a->x, a->y, b->x, b->y);
  edge(b->x, b->y, c->x, c->y);
  edge(c->x, c->y, a->x, a->y);
  stats.tris++;
  float bias = flags & BLEND ? 1.004f : 1;
  for (int y = top; y < bottom; y++) {
    int xs = maxi(0, first(left[y])), xe = mini(W, first(right[y]));
    if (xs >= xe) continue;
    float dx = xs + 0.5f - a->x, dy = y + 0.5f - a->y;
    float z = a->z + dx * zx + dy * zy, u = ua + dx * ux + dy * uy, v = va + dx * vx + dy * vy;
    v128_t light = wasm_f32x4_add(la, wasm_f32x4_add(wasm_f32x4_mul(lx, wasm_f32x4_splat(dx)), wasm_f32x4_mul(ly, wasm_f32x4_splat(dy))));
    u32 *out = color + y * stride + xs;
    float *zb = depth + y * stride + xs;
    for (int x = xs; x < xe; x++, out++, zb++, z += zx, u += ux, v += vx, light = wasm_f32x4_add(light, lx)) {
      if (z * bias <= *zb) continue;
      float w = k / z;
      u32 p = src[(((int)__builtin_floorf(v * w) & vm) << sh) + ((int)__builtin_floorf(u * w) & um)];
      v128_t q = wasm_u32x4_shr(wasm_i32x4_mul(wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_i32x4_splat((int)p))), wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_max(light, wasm_f32x4_splat(0)))), 7);
      if (flags & BLEND) {
        int al = (int)(p >> 24);
        if (al < 4) continue;
        v128_t under = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_i32x4_splat((int)*out)));
        q = wasm_u32x4_shr(wasm_i32x4_add(wasm_i32x4_mul(q, wasm_i32x4_splat(al)), wasm_i32x4_mul(under, wasm_i32x4_splat(256 - al))), 8);
      } else *zb = z;
      v128_t n = wasm_i16x8_narrow_i32x4(q, q);
      *out = (u32)wasm_i32x4_extract_lane(wasm_u8x16_narrow_i16x8(n, n), 0) | 0xff000000u;
    }
  }
}

/** Corners arrive in view space: right, up, distance. Cuts off what is behind the eye, then draws. */
static inline void project(Point *p) {
  float iz = 1 / p->z;
  p->x = cam.cx + p->x * iz * cam.fx;
  p->y = cam.cy - p->y * iz * cam.fy;
  p->z = iz;
}
static void cutTri(const Point *a, const Point *b, const Point *c, const Tex *t, int flags) {
  const Point *in[3] = { a, b, c };
  Point o[4];
  int n = 0;
  for (int i = 0; i < 3; i++) {
    const Point *p = in[i], *q = in[i == 2 ? 0 : i + 1];
    if (p->z >= NEAR) o[n++] = *p;
    if ((p->z < NEAR) != (q->z < NEAR)) {
      float k = (NEAR - p->z) / (q->z - p->z);
      const float *f = &p->x, *g = &q->x;
      float *h = &o[n++].x;
      for (int j = 0; j < 8; j++) h[j] = f[j] + (g[j] - f[j]) * k;
      h[2] = NEAR;
    }
  }
  if (n < 3) return;
  for (int i = 0; i < n; i++) project(&o[i]);
  rasterTri(&o[0], &o[1], &o[2], t, flags);
  if (n == 4) rasterTri(&o[0], &o[2], &o[3], t, flags);
}

/** Position, normal, texture place in texels, own colour. */
typedef struct { float p[3], n[3], uv[2], c[3], pad; } Vert;
typedef struct { u8 bone[4]; float w[4]; } Skin;
/** Which corners lie behind the eye, and the triangles' corners before projection. */
static u8 cut[MAX_VERTS];
static Point raw[MAX_VERTS];

/**
 * Draws a model. `m` holds its place as three rows of four. With `skin`, `bone_data` holds the bones' places instead.
 * `lit` says light is already in the corner colours, as shown on screen times 128.
 */
void EXPORT(draw_mesh)(const Vert *v, int count, const u16 *index, int indices, const Skin *skin, const float *m, int texture_id, int flags, int textured, int lit) {
  const Tex *t = &tex[texture_id];
  if (count > MAX_VERTS) return;
  for (int i = 0; i < count; i++) {
    float blend[12];
    const float *k = m;
    if (skin) {
      const Skin *s = &skin[i];
      v128_t r0 = wasm_f32x4_splat(0), r1 = r0, r2 = r0;
      for (int j = 0; j < 4 && s->w[j] > 0; j++) {
        v128_t w = wasm_f32x4_splat(s->w[j]);
        const float *b = bones[s->bone[j]];
        r0 = wasm_f32x4_add(r0, wasm_f32x4_mul(wasm_v128_load(b), w));
        r1 = wasm_f32x4_add(r1, wasm_f32x4_mul(wasm_v128_load(b + 4), w));
        r2 = wasm_f32x4_add(r2, wasm_f32x4_mul(wasm_v128_load(b + 8), w));
      }
      wasm_v128_store(blend, r0);
      wasm_v128_store(blend + 4, r1);
      wasm_v128_store(blend + 8, r2);
      k = blend;
    }
    const float *p = v[i].p, *n = v[i].n;
    float x = k[0] * p[0] + k[1] * p[1] + k[2] * p[2] + k[3] - cam.p[0];
    float y = k[4] * p[0] + k[5] * p[1] + k[6] * p[2] + k[7] - cam.p[1];
    float z = k[8] * p[0] + k[9] * p[1] + k[10] * p[2] + k[11] - cam.p[2];
    Point *o = &raw[i];
    o->x = x * cam.r[0] + y * cam.r[1] + z * cam.r[2];
    o->y = x * cam.u[0] + y * cam.u[1] + z * cam.u[2];
    o->z = x * cam.f[0] + y * cam.f[1] + z * cam.f[2];
    o->u = v[i].uv[0];
    o->v = v[i].uv[1];
    if (lit) for (int j = 0; j < 3; j++) o->l[j] = v[i].c[j];
    else {
      float nx = k[0] * n[0] + k[1] * n[1] + k[2] * n[2], ny = k[4] * n[0] + k[5] * n[1] + k[6] * n[2], nz = k[8] * n[0] + k[9] * n[1] + k[10] * n[2];
      float len = 1 / __builtin_sqrtf(nx * nx + ny * ny + nz * nz + 1e-12f);
      float s = maxf(0, (nx * lamp.dir[0] + ny * lamp.dir[1] + nz * lamp.dir[2]) * len), h = ny * len * 0.5f + 0.5f;
      for (int j = 0; j < 3; j++) {
        float e = (lamp.down[j] + (lamp.up[j] - lamp.down[j]) * h + lamp.sun[j] * s) * v[i].c[j];
        // Light on a middling surface, relative to how bright that surface's picture already is.
        o->l[j] = textured ? shown(e * 0.2f) * 2.064f : shown(e);
      }
    }
    cut[i] = o->z < NEAR;
    pt[i] = *o;
    if (!cut[i]) project(&pt[i]);
  }
  for (int i = 0; i < indices; i += 3) {
    int a = index[i], b = index[i + 1], c = index[i + 2], n = cut[a] + cut[b] + cut[c];
    if (!n) rasterTri(&pt[a], &pt[b], &pt[c], t, flags);
    else if (n < 3) cutTri(&raw[a], &raw[b], &raw[c], t, flags);
  }
}

/** A flat mark on a surface: four corners of x, y, z, u, v. `k` is the light on it. */
void EXPORT(draw_mark)(const float *q, int texture_id, float k) {
  Point p[4];
  for (int i = 0; i < 4; i++, q += 5) {
    float x = q[0] - cam.p[0], y = q[1] - cam.p[1], z = q[2] - cam.p[2];
    p[i].x = x * cam.r[0] + y * cam.r[1] + z * cam.r[2];
    p[i].y = x * cam.u[0] + y * cam.u[1] + z * cam.u[2];
    p[i].z = x * cam.f[0] + y * cam.f[1] + z * cam.f[2];
    p[i].u = q[3];
    p[i].v = q[4];
    p[i].l[0] = p[i].l[1] = p[i].l[2] = k * 128;
  }
  cutTri(&p[0], &p[1], &p[2], &tex[texture_id], TWO_SIDED | BLEND);
  cutTri(&p[0], &p[2], &p[3], &tex[texture_id], TWO_SIDED | BLEND);
}

// --- Sky -----------------------------------------------------------------------------------------------------------------

/** Five pictures in one texture-sized strip: +X, -X, +Z, -Z, up. `size` is one side. */
static u32 *sky;
static int skySize = 0;
u32 *EXPORT(sky_data)(int size) {
  skySize = size;
  return sky = (u32 *)alloc((u32)(size * size * 5) * 4);
}
void EXPORT(draw_sky)(void) {
  if (!skySize) return;
  float half = skySize * 0.5f, top = skySize - 1.f;
  for (int y = 0; y < H; y++) {
    float *zb = depth + y * stride;
    u32 *out = color + y * stride;
    float v = (cam.cy - y - 0.5f) / cam.fy;
    float bx = cam.f[0] + cam.u[0] * v, by = cam.f[1] + cam.u[1] * v, bz = cam.f[2] + cam.u[2] * v;
    for (int x = 0; x < W; x += 8) {
      v128_t e = wasm_v128_or(wasm_f32x4_eq(wasm_v128_load(zb + x), wasm_f32x4_splat(0)), wasm_f32x4_eq(wasm_v128_load(zb + x + 4), wasm_f32x4_splat(0)));
      if (!wasm_v128_any_true(e)) continue;
      float s0 = (x + 0.5f - cam.cx) / cam.fx, s1 = (x + 8.5f - cam.cx) / cam.fx, sm = (s0 + s1) * 0.5f;
      float mx = bx + cam.r[0] * sm, my = by + cam.r[1] * sm, mz = bz + cam.r[2] * sm;
      int face = absf(my) > absf(mx) && absf(my) > absf(mz) ? 4 : absf(mx) > absf(mz) ? (mx > 0 ? 0 : 1) : mz > 0 ? 2 : 3;
      float c[2][2];
      for (int i = 0; i < 2; i++) {
        float s = i ? s1 : s0, dx = bx + cam.r[0] * s, dy = by + cam.r[1] * s, dz = bz + cam.r[2] * s, a, b, m;
        if (face == 0) { a = dz; b = -dy; m = dx; }
        else if (face == 1) { a = -dz; b = -dy; m = -dx; }
        else if (face == 2) { a = -dx; b = -dy; m = dz; }
        else if (face == 3) { a = dx; b = -dy; m = -dz; }
        else { a = dx; b = -dz; m = absf(dy); if (dy < 0) b = a = 0; }
        m = half / maxf(m, 1e-3f);
        c[i][0] = a * m + half;
        c[i][1] = b * m + half;
      }
      const u32 *src = sky + face * skySize * skySize;
      float u = c[0][0], w = c[0][1], ui = (c[1][0] - u) / 8, wi = (c[1][1] - w) / 8;
      for (int i = 0; i < 8; i++, u += ui, w += wi) if (zb[x + i] == 0) out[x + i] = src[(int)maxf(0, minf(top, w)) * skySize + (int)maxf(0, minf(top, u))];
    }
  }
}

// --- Smoke, sparks and tracers -------------------------------------------------------------------------------------------

/** Three soft shapes of 64 by 64, as transparency only. */
static u8 shapes[3][64 * 64];
u8 *EXPORT(shape_data)(void) { return shapes[0]; }

static inline u32 mixPixel(u32 under, v128_t c, int a, int add) {
  v128_t d = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_i32x4_splat((int)under)));
  v128_t o = wasm_i32x4_add(wasm_i32x4_mul(c, wasm_i32x4_splat(a)), wasm_i32x4_mul(d, wasm_i32x4_splat(add ? 256 : 256 - a)));
  o = wasm_u32x4_shr(o, 8);
  v128_t n = wasm_i16x8_narrow_i32x4(o, o);
  return (u32)wasm_i32x4_extract_lane(wasm_u8x16_narrow_i16x8(n, n), 0) | 0xff000000u;
}

/** `pos` holds x, y, z, size; `col` red, green, blue as shown on screen (0 to 255 or beyond) and alpha; `misc` turn and shape. */
void EXPORT(draw_sprites)(const float *pos, const float *col, const float *misc, int count, int add) {
  for (int i = 0; i < count; i++, pos += 4, col += 4, misc += 2) {
    float x = pos[0] - cam.p[0], y = pos[1] - cam.p[1], z = pos[2] - cam.p[2];
    float w = x * cam.f[0] + y * cam.f[1] + z * cam.f[2];
    if (w < 0.12f || col[3] < 0.01f) continue;
    float iz = 1 / w, r = pos[3] * 0.5f * iz * cam.fy;
    float sx = cam.cx + (x * cam.r[0] + y * cam.r[1] + z * cam.r[2]) * iz * cam.fx, sy = cam.cy - (x * cam.u[0] + y * cam.u[1] + z * cam.u[2]) * iz * cam.fy;
    if (r < 0.5f) r = 0.5f;
    float reach = r < 2 ? r : r * 1.05f;
    int x0 = maxi(0, first(sx - reach)), x1 = mini(W, first(sx + reach)), y0 = maxi(0, first(sy - reach)), y1 = mini(H, first(sy + reach));
    if (x0 >= x1 || y0 >= y1) continue;
    float s = 0, c = 1;
    {
      // Sine and cosine good to a percent, which is plenty for turning a puff.
      float a = misc[0] * 0.15915494f;
      a -= __builtin_floorf(a);
      float b = a + 0.25f;
      b -= __builtin_floorf(b);
      s = a < 0.5f ? 16 * a * (0.5f - a) : -16 * (a - 0.5f) * (1 - a);
      c = b < 0.5f ? 16 * b * (0.5f - b) : -16 * (b - 0.5f) * (1 - b);
    }
    const u8 *shape = shapes[maxi(0, mini(2, (int)misc[1]))];
    float k = 32 / r, near = minf(1, (w - 0.12f) * 1.6f);
    int alpha = (int)(minf(1, col[3]) * near * 256);
    v128_t cv = wasm_i32x4_make((int)col[0], (int)col[1], (int)col[2], 0);
    // Large puffs are worked out for blocks of pixels. They are too soft for anyone to see it.
    int step = r > 90 ? 4 : r > 28 ? 2 : 1;
    x0 -= x0 % step;
    y0 -= y0 % step;
    float du = c * k * step, dv = -s * k * step;
    for (int py = y0; py < y1; py += step) {
      float ox = x0 + step * 0.5f - sx, oy = py + step * 0.5f - sy, u = (ox * c + oy * s) * k + 32, v = (oy * c - ox * s) * k + 32;
      int rows = mini(step, H - py);
      for (int px = x0; px < x1; px += step, u += du, v += dv) {
        if (!(u >= 0 && u < 64 && v >= 0 && v < 64)) continue;
        int a = (shape[(int)v * 64 + (int)u] * alpha) >> 8;
        if (a < 2) continue;
        for (int yy = 0; yy < rows; yy++) {
          float *zb = depth + (py + yy) * stride + px;
          u32 *out = color + (py + yy) * stride + px;
          if (step == 4) {
            // Four at once.
            v128_t near4 = wasm_f32x4_lt(wasm_v128_load(zb), wasm_f32x4_splat(iz));
            if (!wasm_v128_any_true(near4)) continue;
            v128_t d = wasm_v128_load(out), ca = wasm_i16x8_splat((short)(add ? 256 : 256 - a));
            v128_t c8 = wasm_i32x4_shr(wasm_i32x4_mul(wasm_i32x4_min(cv, wasm_i32x4_splat(255)), wasm_i32x4_splat(a)), 8);
            c8 = wasm_i16x8_narrow_i32x4(c8, c8);
            v128_t lo = wasm_i16x8_add(wasm_u16x8_shr(wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(d), ca), 8), c8);
            v128_t hi = wasm_i16x8_add(wasm_u16x8_shr(wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(d), ca), 8), c8);
            if (add) {
              lo = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(d), c8);
              hi = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(d), c8);
            }
            v128_t o = wasm_v128_or(wasm_u8x16_narrow_i16x8(lo, hi), wasm_i32x4_splat((int)0xff000000u));
            wasm_v128_store(out, wasm_v128_bitselect(o, d, near4));
          } else for (int xx = 0; xx < step && px + xx < W; xx++) if (zb[xx] < iz) out[xx] = mixPixel(out[xx], cv, a, add);
        }
      }
    }
  }
}

/** A glowing line between two points of the world, `width` metres thick. */
void EXPORT(draw_streak)(float ax, float ay, float az, float bx, float by, float bz, float width, float r, float g, float b) {
  float p[2][3], in[2][3] = { { ax, ay, az }, { bx, by, bz } };
  for (int i = 0; i < 2; i++) {
    float x = in[i][0] - cam.p[0], y = in[i][1] - cam.p[1], z = in[i][2] - cam.p[2];
    p[i][0] = x * cam.r[0] + y * cam.r[1] + z * cam.r[2];
    p[i][1] = x * cam.u[0] + y * cam.u[1] + z * cam.u[2];
    p[i][2] = x * cam.f[0] + y * cam.f[1] + z * cam.f[2];
  }
  if (p[0][2] < 0.1f && p[1][2] < 0.1f) return;
  for (int i = 0; i < 2; i++) if (p[i][2] < 0.1f) {
    float t = (0.1f - p[i][2]) / (p[1 - i][2] - p[i][2]);
    for (int k = 0; k < 3; k++) p[i][k] += (p[1 - i][k] - p[i][k]) * t;
  }
  for (int i = 0; i < 2; i++) {
    float iz = 1 / p[i][2];
    p[i][0] = cam.cx + p[i][0] * iz * cam.fx;
    p[i][1] = cam.cy - p[i][1] * iz * cam.fy;
    p[i][2] = iz;
  }
  float dx = p[1][0] - p[0][0], dy = p[1][1] - p[0][1], len = maxf(absf(dx), absf(dy));
  if (len > 8000) return;
  int n = (int)len + 1, flat = absf(dx) > absf(dy);
  v128_t c = wasm_i32x4_make((int)r, (int)g, (int)b, 0);
  for (int i = 0; i <= n; i++) {
    float t = (float)i / n, x = p[0][0] + dx * t, y = p[0][1] + dy * t, iz = p[0][2] + (p[1][2] - p[0][2]) * t;
    float px = width * iz * cam.fy;
    int wide = maxi(1, mini(12, (int)(px + 0.5f))), a = (int)(minf(1, px) * t * 255);
    for (int k = 0; k < wide; k++) {
      int xx = (int)x + (flat ? 0 : k - wide / 2), yy = (int)y + (flat ? k - wide / 2 : 0);
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      int at = yy * stride + xx;
      if (depth[at] < iz) color[at] = mixPixel(color[at], c, a, 1);
    }
  }
}
