#!/usr/bin/env python3
"""Recompute the ?v=<hash> of every card/help image in public/cards.json from the files in public/cards/.

The game keeps a versioned art URL (cards/main_Aak.webp?v=e9fb6482) in the browser for good, so when you REPLACE an image the hash must change, or players keep seeing the old picture.
The hash is the first 8 hex digits of the SHA-1 of the file. A card whose image file is missing keeps its URL without a version (and is reported).

    python3 refresh_art_versions.py            # run next to the public/ folder; rewrites public/cards.json in place
    python3 refresh_art_versions.py --check    # only report what would change
"""
import hashlib, json, os, sys

PUBLIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'public')
CARDS = os.path.join(PUBLIC, 'cards.json')


def version(path):
    with open(path, 'rb') as f:
        return hashlib.sha1(f.read()).hexdigest()[:8]


def resolve(rel):
    """the file the URL means: the extension written in the table if it exists, else the other of .webp/.png"""
    base, ext = os.path.splitext(rel)
    for e in [ext] + [x for x in ('.webp', '.png') if x != ext]:
        if os.path.isfile(os.path.join(PUBLIC, base + e)):
            return base + e
    return None


def refresh(entries, report):
    for e in entries:
        img = e.get('img')
        if not img:
            continue
        rel = img.split('?')[0]
        found = resolve(rel)
        if not found:
            report['missing'].append(rel)
            e['img'] = rel
            continue
        new = f'{found}?v={version(os.path.join(PUBLIC, found))}'
        if new != img:
            report['changed'].append((img, new))
        e['img'] = new


def main():
    check = '--check' in sys.argv
    with open(CARDS, encoding='utf-8') as f:
        raw = f.read()
    data = json.loads(raw)
    report = {'changed': [], 'missing': []}
    refresh(data['cards'], report)
    refresh(data.get('help', []), report)
    compact = lambda o: json.dumps(o, ensure_ascii=False, separators=(',', ':'))
    text = '{"cards":[\n' + ',\n'.join(compact(c) for c in data['cards']) + '\n],"help":' + compact(data.get('help', [])) + ',"packs":' + compact(data.get('packs', [])) + '}\n'
    for old, new in report['changed']:
        print('changed ', old, '->', new)
    for rel in report['missing']:
        print('MISSING ', rel, '(no file in public/cards/)')
    print(f"{len(report['changed'])} changed, {len(report['missing'])} missing")
    if not check and text != raw:
        with open(CARDS, 'w', encoding='utf-8', newline='') as f:
            f.write(text)
        print('public/cards.json written')


if __name__ == '__main__':
    main()
