#!/usr/bin/env python3
"""Rebuild the Material Symbols subsets in src/app/fonts/.

The stock font is 3.87 MB: gvar carries variable deltas for 6587 glyphs across
4 axes (8.8 MB raw). globals.css hardcodes wght 400 / GRAD 0 / opsz 24 and only
toggles FILL 0/1 (.fill-1 on the active sidebar item), so we ship two static
instances subset to the icon names the source actually renders.

Run after adding/removing an icon:

    python3 -m venv /tmp/fontenv && /tmp/fontenv/bin/pip install fonttools brotli
    # full.woff2 = material-symbols/outlined.woff2 from the npm package, or
    # https://fonts.gstatic.com/s/materialsymbolsoutlined/...woff2
    /tmp/fontenv/bin/python scripts/fonts/build_subset.py /path/to/full.woff2

A missing icon is not silent: the ligature name renders as plain text, so it is
visible in the UI (and the element is wider than 24px).
"""
import json
import pathlib
import re
import sys

from fontTools.ttLib import TTFont
from fontTools.subset import Options, Subsetter
from fontTools.varLib import instancer

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
OUT = str(ROOT / "src/app/fonts/material-symbols-subset{suffix}.woff2")


def ligature_names(font):
    """Every glyph reachable as a ligature target - i.e. every icon name."""
    names = set()

    def collect(subs):
        for st in subs:
            ligs = getattr(st, "ligatures", None)
            if not ligs:
                continue
            for _, arr in ligs.items():
                for lg in arr:
                    names.add(lg.LigGlyph)

    gs = font["GSUB"].table
    for lk in gs.LookupList.Lookup:
        collect([e.ExtSubTable for e in lk.SubTable] if lk.LookupType == 7 else lk.SubTable)
    return {n for n in names if re.fullmatch(r"[a-z][a-z0-9_]{1,40}", n or "")}


def used_icons(all_names):
    texts = []
    for p in SRC.rglob("*"):
        if p.suffix in {".js", ".jsx", ".ts", ".tsx"}:
            try:
                texts.append(p.read_text(errors="ignore"))
            except OSError:
                pass
    used = set()
    for name in all_names:
        pat = re.compile(r'["\'`>]' + re.escape(name) + r'["\'`<\s}]')
        if any(pat.search(t) for t in texts):
            used.add(name)
    return used


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    full = sys.argv[1]

    probe = TTFont(full)
    all_names = ligature_names(probe)
    used = used_icons(all_names)
    print(f"font ligatures: {len(all_names)} | used in src: {len(used)}")
    (ROOT / ".tmp-font").mkdir(exist_ok=True)
    json.dump(sorted(used), open(ROOT / ".tmp-font/used.json", "w"), indent=0)

    text = " ".join(sorted(used)) + " abcdefghijklmnopqrstuvwxyz0123456789_"

    for fill, suffix in ((0, ""), (1, "-fill")):
        f = TTFont(full)
        gs = f["GSUB"].table

        # Prune liga first: leaving every rule in makes --text closure pull the
        # whole 6587-glyph set back in, and the subset stays ~3.8 MB.
        def prune(subs):
            for st in subs:
                ligs = getattr(st, "ligatures", None)
                if not ligs:
                    continue
                for first in list(ligs.keys()):
                    arr = [lg for lg in ligs[first] if lg.LigGlyph in used]
                    if arr:
                        ligs[first] = arr
                    else:
                        del ligs[first]

        for lk in gs.LookupList.Lookup:
            prune([e.ExtSubTable for e in lk.SubTable] if lk.LookupType == 7 else lk.SubTable)

        # Pin every axis: a static font has no gvar, which also avoids the
        # KeyError '<glyph>.fill' that subsetting a pruned variable font hits.
        f = instancer.instantiateVariableFont(f, {"wght": 400, "GRAD": 0, "opsz": 24, "FILL": fill})

        opts = Options()
        opts.layout_features = ["*"]
        sub = Subsetter(options=opts)
        sub.populate(text=text)
        sub.subset(f)

        f.flavor = "woff2"
        dest = OUT.format(suffix=suffix)
        f.save(dest)
        print(f"wrote {dest} ({pathlib.Path(dest).stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
