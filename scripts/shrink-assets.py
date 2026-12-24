"""
Makes the files in public/assets smaller. Needs Python with numpy and Pillow. Run once after adding or replacing assets:

    python3 scripts/shrink-assets.py

1. Images inside models and the large surface textures are re-encoded, and only kept when that saves at least a fifth.
2. Every surface texture gets a 512 px copy in textures/small, which the game shows until the full one arrives.
3. sky/day.hdr becomes a small HDR file for lighting plus a WebP picture for the background.
"""
import glob, io, json, os, struct
import numpy as np
from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'public', 'assets')


def recode(data: bytes, quality: int) -> bytes:
    out = io.BytesIO()
    Image.open(io.BytesIO(data)).save(out, 'WEBP', quality=quality, method=6)
    return out.getvalue() if out.tell() < len(data) * 0.8 else data


def shrink_model(path: str) -> None:
    d = open(path, 'rb').read()
    n = struct.unpack('<I', d[12:16])[0]
    doc, blob = json.loads(d[20:20 + n]), d[28 + n:]
    images = {i['bufferView'] for i in doc.get('images', []) if 'bufferView' in i}
    if not images:
        return
    parts, at = [], 0
    for k, v in enumerate(doc['bufferViews']):
        ext = v.get('extensions', {}).get('EXT_meshopt_compression')
        src = ext or v
        # Compressed views live in buffer 0; their uncompressed twin points at a fallback buffer without data.
        if src.get('buffer', 0) != 0:
            continue
        start = src.get('byteOffset', 0)
        data = blob[start:start + src['byteLength']]
        if k in images:
            data = recode(data, 78)
        pad = -at % 8
        parts.append(b'\0' * pad + data)
        at += pad
        src['byteOffset'], src['byteLength'] = at, len(data)
        at += len(data)
    body = b''.join(parts)
    body += b'\0' * (-len(body) % 4)
    if len(body) > len(blob) * 0.95:
        return
    doc['buffers'][0]['byteLength'] = len(body)
    head = json.dumps(doc, separators=(',', ':')).encode()
    head += b' ' * (-len(head) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, 28 + len(head) + len(body)))
        f.write(struct.pack('<I4s', len(head), b'JSON') + head + struct.pack('<I4s', len(body), b'BIN\0') + body)
    print(os.path.basename(path), len(d) // 1024, '->', os.path.getsize(path) // 1024, 'KB')


def shrink_textures() -> None:
    os.makedirs(f'{ROOT}/textures/small', exist_ok=True)
    for path in sorted(glob.glob(f'{ROOT}/textures/*_*.webp')):
        data = open(path, 'rb').read()
        im = Image.open(io.BytesIO(data)).convert('RGB')
        im.resize((512, 512), Image.LANCZOS).save(f'{ROOT}/textures/small/{os.path.basename(path)}', 'WEBP', quality=72, method=6)
        if len(data) > 400_000:
            smaller = recode(data, 72 if 'albedo' in path else 80)
            open(path, 'wb').write(smaller)
            print(os.path.basename(path), len(data) // 1024, '->', len(smaller) // 1024, 'KB')


def read_hdr(path: str) -> np.ndarray:
    d = open(path, 'rb').read()
    at = d.index(b'\n\n') + 2
    end = d.index(b'\n', at)
    _, h, _, w = d[at:end].split()
    h, w, p = int(h), int(w), end + 1
    out = np.zeros((h, w, 4), np.uint8)
    for y in range(h):
        p += 4
        for c in range(4):
            x = 0
            while x < w:
                k = d[p]
                if k > 128:
                    out[y, x:x + k - 128, c] = d[p + 1]
                    x, p = x + k - 128, p + 2
                else:
                    out[y, x:x + k, c] = np.frombuffer(d, np.uint8, k, p + 1)
                    x, p = x + k, p + 1 + k
    return out[..., :3] * np.exp2(out[..., 3:].astype(np.float32) - 136)


def write_hdr(path: str, rgb: np.ndarray) -> None:
    h, w, _ = rgb.shape
    m, e = np.frexp(rgb.max(axis=2))
    k = np.where(m > 0, m * 256 / np.maximum(rgb.max(axis=2), 1e-30), 0)
    px = np.dstack([np.clip(rgb * k[..., None], 0, 255), np.where(m > 0, e + 128, 0)]).astype(np.uint8)
    with open(path, 'wb') as f:
        f.write(f'#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y {h} +X {w}\n'.encode())
        for row in px:
            f.write(bytes([2, 2, w >> 8, w & 255]))
            for c in range(4):
                for x in range(0, w, 128):
                    run = row[x:x + 128, c].tobytes()
                    f.write(bytes([len(run)]) + run)


def split_sky() -> None:
    src = f'{ROOT}/sky/day.hdr'
    if not os.path.exists(src):
        return
    sky = read_hdr(src)
    h, w, _ = sky.shape
    s = h // 256
    write_hdr(f'{ROOT}/sky/day_light.hdr', sky.reshape(h // s, s, w // s, s, 3).mean(axis=(1, 3)))
    # Brightness has no upper limit in an HDR, so it is squeezed into 0 to 1 here and stretched again in the shader.
    v = np.sqrt(sky / (1 + sky))
    Image.fromarray((np.clip(v, 0, 1) * 255 + 0.5).astype(np.uint8)).save(f'{ROOT}/sky/day_view.webp', 'WEBP', quality=88, method=6)
    print('sky', os.path.getsize(src) // 1024, '->', os.path.getsize(f'{ROOT}/sky/day_light.hdr') // 1024, '+', os.path.getsize(f'{ROOT}/sky/day_view.webp') // 1024, 'KB')


for f in sorted(glob.glob(f'{ROOT}/models/*.glb')):
    shrink_model(f)
shrink_textures()
split_sky()
