#!/usr/bin/env python3
"""Generate WebP low-quality card images in public/low_quality_cards/ for the game client,
leaving public/cards/ and public/cards.json untouched so tacg_web continues using the original high-quality art.

Writes:
  - public/low_quality_cards/<stem>.webp   (same 750x1050 resolution, lossy WebP)
  - public/low_quality_cards.json          (cards/help manifest with ?v=<sha1_8> hashes)

Usage:
    python build_low_quality_cards.py          # convert missing/changed cards & rebuild manifest
    python build_low_quality_cards.py --force  # reconvert all cards
"""
import hashlib
import json
import os
import sys
from PIL import Image

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, 'public')
SRC_DIR = os.path.join(PUBLIC, 'cards')
DST_DIR = os.path.join(PUBLIC, 'low_quality_cards')
CARDS_JSON = os.path.join(PUBLIC, 'cards.json')
OUT_JSON = os.path.join(PUBLIC, 'low_quality_cards.json')

CARD_QUALITY = 80
HELP_QUALITY = 82
WEBP_METHOD = 6


def sha8(path):
    with open(path, 'rb') as f:
        return hashlib.sha1(f.read()).hexdigest()[:8]


def has_transparency(im):
    if im.mode in ('RGBA', 'LA'):
        extrema = im.getextrema()
        return extrema[-1][0] < 255
    if im.mode == 'P' and 'transparency' in im.info:
        return True
    return False


def convert_one(src_path, dst_path, quality):
    with Image.open(src_path) as im:
        if has_transparency(im):
            out = im.convert('RGBA')
        else:
            out = im.convert('RGB')
        out.save(dst_path, 'WEBP', quality=quality, method=WEBP_METHOD)


def main():
    force = '--force' in sys.argv
    os.makedirs(DST_DIR, exist_ok=True)

    src_files = sorted(
        f for f in os.listdir(SRC_DIR)
        if os.path.isfile(os.path.join(SRC_DIR, f)) and f.lower().endswith(('.png', '.webp'))
    )

    converted = 0
    skipped = 0
    total_src = 0
    total_dst = 0
    hashes = {}

    for fname in src_files:
        stem, _ = os.path.splitext(fname)
        src_path = os.path.join(SRC_DIR, fname)
        dst_name = stem + '.webp'
        dst_path = os.path.join(DST_DIR, dst_name)
        src_size = os.path.getsize(src_path)
        total_src += src_size

        need = force or not os.path.isfile(dst_path) or os.path.getmtime(src_path) > os.path.getmtime(dst_path)
        if need:
            q = HELP_QUALITY if stem.startswith('help_') else CARD_QUALITY
            convert_one(src_path, dst_path, q)
            converted += 1
        else:
            skipped += 1

        total_dst += os.path.getsize(dst_path)
        hashes[stem] = f'low_quality_cards/{dst_name}?v={sha8(dst_path)}'

    # Build manifest mirroring public/cards.json (cards + help only, with versioned low_quality_cards URLs)
    with open(CARDS_JSON, encoding='utf-8') as f:
        data = json.load(f)

    def remap(entries, keep_key=False):
        out = []
        for e in entries:
            img = e.get('img')
            if not img:
                continue
            rel = img.split('?')[0]
            stem = os.path.splitext(os.path.basename(rel))[0]
            if os.path.dirname(rel) != 'cards' or stem not in hashes:
                continue
            item = {'img': hashes[stem]}
            if keep_key and isinstance(e.get('key'), str) and e['key']:
                item['key'] = e['key']
            if not keep_key and isinstance(e.get('name'), str) and e['name']:
                item['name'] = e['name']
            out.append(item)
        return out

    manifest = {
        'cards': remap(data.get('cards', []), keep_key=True),
        'help': remap(data.get('help', []), keep_key=False),
    }

    compact = lambda o: json.dumps(o, ensure_ascii=False, separators=(',', ':'))
    text = (
        '{"cards":[\n'
        + ',\n'.join(compact(c) for c in manifest['cards'])
        + '\n],"help":'
        + compact(manifest['help'])
        + '}\n'
    )
    with open(OUT_JSON, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)

    src_mb = total_src / (1024 * 1024)
    dst_mb = total_dst / (1024 * 1024)
    ratio = (total_src / total_dst) if total_dst else 0
    print(f'Converted: {converted}, skipped (up to date): {skipped}, total: {len(src_files)}')
    print(f'Size: {src_mb:.2f} MB (PNG) -> {dst_mb:.2f} MB (WebP), {ratio:.1f}x smaller')
    print(f'Manifest written: {OUT_JSON} ({len(manifest["cards"])} cards, {len(manifest["help"])} help sheets)')


if __name__ == '__main__':
    main()
