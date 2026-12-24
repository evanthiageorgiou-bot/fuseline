/**
 * Turns the raw downloads into the compact GLBs in public/assets/models. Only needed when you change a model.
 *
 *   npm i --no-save @gltf-transform/core @gltf-transform/extensions @gltf-transform/functions meshoptimizer sharp
 *   node scripts/prepare-models.mjs <folder with the raw downloads>      (needs ffmpeg for the .tga textures)
 *
 * Sources and licences: public/assets/models/CREDITS.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const RAW = path.resolve(process.argv[2] ?? 'raw-models');
const OUT = path.resolve(process.argv[3] ?? 'public/assets/models');
// Resolve helper packages from the current folder, so they can live outside the project.
const req = createRequire(path.join(process.cwd(), 'x.js'));
const load = (name) => import(pathToFileURL(req.resolve(name)).href);
const { Document, NodeIO } = await load('@gltf-transform/core');
const { ALL_EXTENSIONS, EXTTextureWebP } = await load('@gltf-transform/extensions');
const { meshopt, prune, dedup } = await load('@gltf-transform/functions');
const { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier } = await load('meshoptimizer');
const { default: sharp } = await load('sharp');
await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
// FBXLoader expects a browser; it only needs these two names because textures are loaded separately below.
globalThis.window ??= globalThis;
globalThis.document ??= { createElementNS: () => ({ addEventListener() {}, removeEventListener() {} }) };
const three = path.dirname(req.resolve('three'));
const THREE = await import(pathToFileURL(path.join(three, 'three.module.js')).href);
const { FBXLoader } = await import(pathToFileURL(path.join(three, '../examples/jsm/loaders/FBXLoader.js')).href);

fs.mkdirSync(OUT, { recursive: true });
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });

// --- Geometry helpers: a "soup" is { attrs: { NAME: { size, array } }, index } ------------------------------------------
const weld = (attrs, count) => {
  const seen = new Map();
  const remap = new Uint32Array(count);
  const keep = [];
  for (let i = 0; i < count; i++) {
    let key = '';
    for (const a of Object.values(attrs)) for (let k = 0; k < a.size; k++) key += `${Math.round(a.array[i * a.size + k] * 1e5)},`;
    let j = seen.get(key);
    if (j === undefined) {
      seen.set(key, (j = keep.length));
      keep.push(i);
    }
    remap[i] = j;
  }
  return { index: remap, attrs: pick(attrs, keep) };
};
const pick = (attrs, rows) =>
  Object.fromEntries(Object.entries(attrs).map(([n, a]) => {
    const array = new a.array.constructor(rows.length * a.size);
    rows.forEach((r, i) => array.set(a.array.subarray(r * a.size, (r + 1) * a.size), i * a.size));
    return [n, { size: a.size, array }];
  }));
const subset = (s, index) => {
  const map = new Map();
  const rows = [];
  const out = index.map((v) => {
    if (!map.has(v)) {
      map.set(v, rows.length);
      rows.push(v);
    }
    return map.get(v);
  });
  return { attrs: pick(s.attrs, rows), index: Uint32Array.from(out) };
};
/** `loose` may merge across texture seams: fine far away, visible up close. */
const simplify = (s, tris, error = 0.02, loose = false) => {
  if (s.index.length / 3 <= tris) return s;
  const [index, err] = MeshoptSimplifier.simplifyWithAttributes(
    s.index, s.attrs.POSITION.array, 3, new Float32Array(joinAttrs(s)), 5, [0.4, 0.4, 0.4, 0.6, 0.6], null, tris * 3, error, loose ? ['Prune', 'Permissive'] : ['Prune'],
  );
  console.log(`  ${s.index.length / 3} -> ${index.length / 3} tris (error ${err.toFixed(4)})`);
  return subset(s, Array.from(index));
};
const joinAttrs = (s) => {
  const n = s.attrs.POSITION.array.length / 3;
  const out = new Float32Array(n * 5);
  for (let i = 0; i < n; i++) {
    out.set(s.attrs.NORMAL.array.subarray(i * 3, i * 3 + 3), i * 5);
    out.set(s.attrs.TEXCOORD_0.array.subarray(i * 2, i * 2 + 2), i * 5 + 3);
  }
  return out;
};
const addPrim = (doc, s, material) => {
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const prim = doc.createPrimitive().setMaterial(material);
  const type = { 2: 'VEC2', 3: 'VEC3', 4: 'VEC4' };
  for (const [n, a] of Object.entries(s.attrs)) prim.setAttribute(n, doc.createAccessor().setType(type[a.size]).setArray(a.array).setBuffer(buffer));
  prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(s.attrs.POSITION.array.length / 3 > 65535 ? s.index : Uint16Array.from(s.index)).setBuffer(buffer));
  return prim;
};

// --- Textures ------------------------------------------------------------------------------------------------------------
const raw = async (file, size) => {
  let input = file;
  if (typeof file === 'string' && /\.tga$/i.test(file)) input = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${size}:${size}:flags=area`, '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 28 });
  const { data } = await sharp(input).removeAlpha().toColourspace('srgb').resize(size, size).raw().toBuffer({ resolveWithObject: true });
  return data;
};
const webp = (data, size, quality) => sharp(data, { raw: { width: size, height: size, channels: 3 } }).webp({ quality, smartSubsample: true }).toBuffer();
const material = async (doc, name, { base, normal, orm }, size, small = size) => {
  doc.createExtension(EXTTextureWebP).setRequired(true);
  const tex = async (n, data, s, q) => doc.createTexture(`${name}_${n}`).setMimeType('image/webp').setImage(await webp(data, s, q));
  const o = await tex('orm', orm, small, 88);
  return doc.createMaterial(name).setBaseColorTexture(await tex('base', base, size, 86)).setNormalTexture(await tex('normal', normal, small, 92))
    .setMetallicRoughnessTexture(o).setMetallicFactor(1).setRoughnessFactor(1);
};
const save = async (doc, file) => {
  await doc.transform(dedup(), prune({ keepLeaves: true, keepAttributes: false }), meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  await io.write(path.join(OUT, file), doc);
  console.log(`${file}: ${(fs.statSync(path.join(OUT, file)).size / 1024).toFixed(0)} KB`);
};

// --- Weapons -------------------------------------------------------------------------------------------------------------
/** Weapon space: metres, muzzle toward -Z, origin at the top of the pistol grip. */
const weapon = async (file, name, parts, maps, points, lod, size) => {
  console.log(name);
  const doc = new Document();
  const mat = await material(doc, name, maps, size, size === 2048 ? 1024 : size);
  const scene = doc.createScene();
  const view = doc.createNode('view');
  scene.addChild(view);
  const all = [];
  for (const [part, soup] of Object.entries(parts)) {
    all.push(soup);
    view.addChild(doc.createNode(part).setMesh(doc.createMesh(part).addPrimitive(addPrim(doc, soup, mat))));
  }
  for (const [n, p] of Object.entries(points)) view.addChild(doc.createNode(n).setTranslation(p));
  // One merged, simplified mesh for guns seen in other players' hands.
  const world = doc.createNode('world').setMesh(doc.createMesh('world').addPrimitive(addPrim(doc, simplify(merge(all), lod, 0.03), mat)));
  world.addChild(doc.createNode('worldMuzzle').setTranslation(points.muzzle));
  scene.addChild(world);
  await save(doc, file);
};
const merge = (list) => {
  const attrs = {};
  const index = [];
  let base = 0;
  for (const s of list) {
    for (const i of s.index) index.push(i + base);
    base += s.attrs.POSITION.array.length / 3;
  }
  for (const [n, a] of Object.entries(list[0].attrs)) attrs[n] = { size: a.size, array: Float32Array.from(list.flatMap((s) => Array.from(s.attrs[n].array))) };
  return { attrs, index: Uint32Array.from(index) };
};
const fromThree = (mesh, matrix) => {
  const g = (mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone()).applyMatrix4(mesh.matrixWorld).applyMatrix4(matrix);
  const uv = Float32Array.from(g.attributes.uv.array);
  for (let i = 1; i < uv.length; i += 2) uv[i] = 1 - uv[i];
  return weld({
    POSITION: { size: 3, array: Float32Array.from(g.attributes.position.array) }, NORMAL: { size: 3, array: Float32Array.from(g.attributes.normal.array) }, TEXCOORD_0: { size: 2, array: uv },
  }, g.attributes.position.count);
};
const fbxParts = (file, matrix, rule) => {
  const b = fs.readFileSync(file);
  const g = new FBXLoader().parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), '');
  g.updateMatrixWorld(true);
  const groups = {};
  g.traverse((o) => {
    if (o.isMesh) (groups[rule[o.name] ?? 'body'] ??= []).push(fromThree(o, matrix));
  });
  delete groups.skip;
  return Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, merge(v)]));
};
const M = (scale, rotY, x, y, z) => new THREE.Matrix4().makeTranslation(x, y, z).multiply(new THREE.Matrix4().makeRotationY(rotY)).multiply(new THREE.Matrix4().makeScale(scale, scale, scale));

const rifle = async () => {
  const dir = path.join(RAW, 'rifle/x/M4A1');
  const S = 2048;
  const [base, rough, metal, normal] = await Promise.all(['Base_Color', 'Roughness', 'Metallic', 'Normal'].map((n) => raw(path.join(dir, `M4A1_${n}.png`), n === 'Base_Color' ? S : 1024)));
  // The source is almost black; lift it so detail survives in shade.
  for (let i = 0; i < base.length; i++) base[i] = Math.min(255, base[i] * 1.3 + 6);
  const orm = Buffer.alloc(rough.length);
  for (let i = 0; i < orm.length; i += 3) orm.set([255, rough[i], metal[i]], i);
  await weapon('rifle.glb', 'rifle', fbxParts(path.join(dir, 'M4A1.fbx'), M(0.01, 0, 0, 0.035, -0.027), { Magazine: 'magazine', Ejector_2: 'bolt' }), { base, normal, orm },
    { muzzle: [0, 0.056, -0.565], eject: [0.026, 0.056, -0.07] }, 2600, S);
};
const smg = async () => {
  const dir = path.join(RAW, 'smg/x');
  const S = 2048;
  const [diff, spec, specS, glossS, normal] = await Promise.all([['D', S], ['S', S], ['S', 1024], ['G', 1024], ['N', 1024]].map(([n, s]) => raw(path.join(dir, `${n}.tga`), s)));
  // Specular/gloss to metal/rough: strong specular means metal, whose colour lives in the specular map.
  const lin = (v) => (v / 255) ** 2.2;
  const metalness = (a, i) => {
    const t = Math.min(1, Math.max(0, (lin(Math.max(a[i], a[i + 1], a[i + 2])) - 0.035) / 0.05));
    return t * t * (3 - 2 * t);
  };
  const base = Buffer.alloc(diff.length);
  for (let i = 0; i < base.length; i += 3) {
    const m = metalness(spec, i);
    for (let k = 0; k < 3; k++) base[i + k] = Math.min(255, diff[i + k] * (1 - m) + spec[i + k] * m);
  }
  const orm = Buffer.alloc(glossS.length);
  for (let i = 0; i < orm.length; i += 3) orm.set([255, 255 - glossS[i], 255 * metalness(specS, i)], i);
  await weapon('smg.glb', 'smg', fbxParts(path.join(dir, 'smg.FBX'), M(0.025, Math.PI, 0, -0.015, -0.067), { magazine: 'magazine', bullet: 'magazine', bullet001: 'magazine', bullet002: 'magazine', bolt: 'bolt' }), { base, normal, orm },
    { muzzle: [0, 0.037, -0.205], eject: [0, 0.066, -0.05] }, 1800, S);
};
const pistol = async () => {
  const doc = await io.read(path.join(RAW, 'pistol/service_pistol.gltf'));
  const S = 2048;
  const img = (n, s) => raw(path.join(RAW, `pistol/textures/service_pistol_${n}_2k.jpg`), s);
  const [base, normal, orm] = await Promise.all([img('diff', S), img('nor_gl', 1024), img('arm', 1024)]);
  const m = M(1, Math.PI / 2, 0, -0.04, 0.03);
  const get = (node, at) => {
    const n = doc.getRoot().listNodes().find((x) => x.getName() === `service_pistol_${node}`);
    const p = n.getMesh().listPrimitives()[0];
    const t = at ?? n.getTranslation();
    const g = new THREE.BufferGeometry();
    for (const [a, b, s] of [['POSITION', 'position', 3], ['NORMAL', 'normal', 3]]) g.setAttribute(b, new THREE.BufferAttribute(Float32Array.from(p.getAttribute(a).getArray()), s));
    g.applyMatrix4(new THREE.Matrix4().makeTranslation(...t)).applyMatrix4(m);
    return {
      attrs: { POSITION: { size: 3, array: g.attributes.position.array }, NORMAL: { size: 3, array: g.attributes.normal.array }, TEXCOORD_0: { size: 2, array: Float32Array.from(p.getAttribute('TEXCOORD_0').getArray()) } },
      index: Uint32Array.from(p.getIndices().getArray()),
    };
  };
  await weapon('pistol.glb', 'pistol', { body: merge([get('pistol_a'), get('hammer_a'), get('trigger_a')]), magazine: get('magazine_loaded', [-0.004, 0, 0]), bolt: get('slide_a') }, { base, normal, orm },
    { muzzle: [0, 0.024, -0.146], eject: [0.012, 0.036, 0.0] }, 1500, S);
};

/** The source hands are flat and open. Bend everything past the knuckles toward the palm, so they close around a weapon. */
const curlHand = (s, owner, bone, wrist) => {
  const P = s.attrs.POSITION.array;
  const N = s.attrs.NORMAL.array;
  const rows = owner.flatMap((o, i) => (o === bone ? [i] : []));
  const v = (i) => new THREE.Vector3().fromArray(P, i * 3);
  const centre = rows.reduce((a, i) => a.add(v(i)), new THREE.Vector3()).divideScalar(rows.length);
  const along = centre.clone().sub(wrist).normalize();
  // Palm normal: the direction, square to the hand, in which the hand is thinnest.
  const u = along.clone().cross(new THREE.Vector3(0, 0, 1)).normalize();
  const w = along.clone().cross(u);
  let best = { spread: Infinity };
  for (let a = 0; a < 180; a += 3) {
    const d = u.clone().multiplyScalar(Math.cos((a * Math.PI) / 180)).addScaledVector(w, Math.sin((a * Math.PI) / 180));
    const spread = rows.reduce((q, i) => q + v(i).sub(centre).dot(d) ** 2, 0);
    if (spread < best.spread) best = { spread, d };
  }
  // The palm faces the body in a relaxed stance.
  const palm = best.d;
  if (palm.dot(new THREE.Vector3(-Math.sign(wrist.x), 0, 0)) < 0) palm.negate();
  const hinge = along.clone().cross(palm).normalize();
  const reach = Math.max(...rows.map((i) => v(i).sub(wrist).dot(along)));
  const joints = [[0.5, 65], [0.72, 80]];
  for (const [at, deg] of joints.toReversed()) {
    const pivot = wrist.clone().addScaledVector(along, reach * at).addScaledVector(palm, 0.004);
    for (const i of rows) {
      const p = v(i);
      const t = Math.min(1, Math.max(0, (p.clone().sub(pivot).dot(along) + 0.008) / 0.016));
      if (!t) continue;
      const q = new THREE.Quaternion().setFromAxisAngle(hinge, (t * deg * Math.PI) / 180);
      p.sub(pivot).applyQuaternion(q).add(pivot).toArray(P, i * 3);
      new THREE.Vector3().fromArray(N, i * 3).applyQuaternion(q).toArray(N, i * 3);
    }
  }
};

// --- Characters ----------------------------------------------------------------------------------------------------------
const soldier = async () => {
  console.log('soldier');
  const src = await io.read(path.join(RAW, 'soldier/soldier-rigged.glb'));
  const root = src.getRoot();
  const skin = root.listSkins()[0];
  const joints = skin.listJoints().map((j) => j.getName());
  const prim = root.listMeshes()[0].listPrimitives()[0];
  const n = prim.getAttribute('POSITION').getCount();
  const read = (sem, size, Ctor) => {
    const a = prim.getAttribute(sem);
    const out = new Ctor(n * size);
    const e = [];
    for (let i = 0; i < n; i++) out.set(a.getElement(i, e), i * size);
    return { size, array: out };
  };
  const full = { attrs: { POSITION: read('POSITION', 3, Float32Array), NORMAL: read('NORMAL', 3, Float32Array), TEXCOORD_0: read('TEXCOORD_0', 2, Float32Array), JOINTS_0: read('JOINTS_0', 4, Uint8Array), WEIGHTS_0: read('WEIGHTS_0', 4, Float32Array) }, index: Uint32Array.from(prim.getIndices().getArray()) };
  const main = (v) => {
    const w = full.attrs.WEIGHTS_0.array.subarray(v * 4, v * 4 + 4);
    return joints[full.attrs.JOINTS_0.array[v * 4 + w.indexOf(Math.max(...w))]];
  };
  const owner = Array.from({ length: n }, (_, v) => main(v));
  const at = (name) => {
    const m = new THREE.Matrix4().fromArray(skin.getInverseBindMatrices().getArray(), joints.indexOf(name) * 16).invert();
    return new THREE.Vector3().setFromMatrixPosition(m);
  };
  for (const side of ['Right', 'Left']) curlHand(full, owner, `${side}Hand`, at(`${side}Hand`));
  const body = simplify(full, 13000, 0.05);
  const far = simplify(full, 3600, 0.12, true);
  // First-person sleeves: the arm between shoulder and wrist, kept dense, in the rig's rest pose.
  const sleeve = (side) => {
    const keep = [];
    for (let i = 0; i < full.index.length; i += 3) {
      const t = Array.from(full.index.subarray(i, i + 3));
      if (t.every((v) => owner[v] === `${side}ForeArm` || owner[v] === `${side}Arm`)) keep.push(...t);
    }
    const s = subset(full, keep);
    delete s.attrs.JOINTS_0;
    delete s.attrs.WEIGHTS_0;
    return simplify(s, 3500, 0.02);
  };
  const sleeves = { sleeveR: sleeve('Right'), sleeveL: sleeve('Left') };

  const S = 2048;
  const image = (key) => Buffer.from(root.listTextures().find((t) => t.getName().includes(key)).getImage());
  const [colour, normal, mr] = await Promise.all([raw(image('basecolor'), S), raw(image('normal'), 1024), raw(image('metallic'), 1024)]);
  const teams = {
    // Dyes for the camouflage; skin and dark webbing keep their own colour.
    soldier_ct: (l) => [l * 0.55 + 8, l * 0.65 + 11, l * 0.78 + 17],
    soldier_t: (l) => [l * 1.5 + 16, l * 1.24 + 11, l * 0.86 + 6],
  };
  for (const [name, dye] of Object.entries(teams)) {
    const base = Buffer.alloc(colour.length);
    for (let i = 0; i < base.length; i += 3) {
      const [r, g, b] = colour.subarray(i, i + 3);
      const isSkin = Math.min(1, Math.max(0, (r - g * 1.12 - 6) / 14)) * Math.min(1, Math.max(0, (r - 60) / 40));
      const d = dye(0.3 * r + 0.59 * g + 0.11 * b);
      for (let k = 0; k < 3; k++) base[i + k] = Math.max(0, Math.min(255, d[k] * (1 - isSkin) + colour[i + k] * isSkin));
    }
    const doc = new Document();
    const mat = await material(doc, name, { base, normal, orm: mr }, S, 1024);
    const scene = doc.createScene();
    const arm = doc.createNode('rig');
    scene.addChild(arm);
    // Copy the skeleton as plain nodes.
    const copy = new Map();
    const clone = (node, parent) => {
      const c = doc.createNode(node.getName()).setTranslation(node.getTranslation()).setRotation(node.getRotation()).setScale(node.getScale());
      parent.addChild(c);
      copy.set(node.getName(), c);
      node.listChildren().filter((x) => !x.getMesh()).forEach((x) => clone(x, c));
    };
    const armature = root.listNodes().find((x) => x.getName() === 'Armature');
    clone(armature, arm);
    const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
    const sk = doc.createSkin('soldier').setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(Float32Array.from(skin.getInverseBindMatrices().getArray())).setBuffer(buffer));
    joints.forEach((j) => sk.addJoint(copy.get(j)));
    for (const [id, soup] of [['body', body], ['far', far]]) arm.addChild(doc.createNode(id).setMesh(doc.createMesh(id).addPrimitive(addPrim(doc, soup, mat))).setSkin(sk));
    for (const [id, soup] of Object.entries(sleeves)) scene.addChild(doc.createNode(id).setMesh(doc.createMesh(id).addPrimitive(addPrim(doc, soup, mat))));
    await save(doc, `${name}.glb`);
  }
};

const jobs = { rifle, smg, pistol, soldier };
for (const k of process.argv[4] ? process.argv[4].split(',') : Object.keys(jobs)) await jobs[k]();
if (OUT.includes(path.join('assets', 'models'))) for (const s of ['left', 'right']) fs.copyFileSync(path.join(RAW, `hands/${s}.glb`), path.join(OUT, `hand_${s}.glb`));
