"""Make the extension icons from tools/icon_source.png: a gavel coming down on a play button.

tools/icon_source.png is tools/icon.svg rendered at 1024 px (rsvg-convert -w 1024 -h 1024).
The toolbar sizes (16 and 32 px) come from tools/icon_small_source.png instead, a render of
tools/icon_small.svg: the same gavel and play button without the motion lines and the base,
which merge into one dark shape that small. Each size is scaled down and cut to a rounded
square, and the two smallest get a little extra contrast.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "tools" / "icon_source.png"
SMALL_SOURCE = ROOT / "tools" / "icon_small_source.png"
SMALL_SIZES = (16, 32)
ICON_DIR = ROOT / "extension" / "icons"
SIZES = (16, 32, 48, 128)
MASTER = 1024
INSET = 0.012
RADIUS = 0.22
ZOOM = {}
BOOST = {16: 1.1, 32: 1.05}


def rounded_mask(size: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    pad = size * INSET
    ImageDraw.Draw(mask).rounded_rectangle([pad, pad, size - 1 - pad, size - 1 - pad], radius=size * RADIUS, fill=255)
    return mask


def make_icon(source: Image.Image, size: int) -> Image.Image:
    art = source
    keep = ZOOM.get(size)
    if keep:
        side = MASTER * keep
        lo = (MASTER - side) / 2
        art = source.crop((round(lo), round(lo), round(lo + side), round(lo + side))).resize((MASTER, MASTER), Image.LANCZOS)
    icon = art.resize((size, size), Image.LANCZOS)
    boost = BOOST.get(size)
    if boost:
        icon = ImageEnhance.Contrast(ImageEnhance.Color(icon).enhance(boost)).enhance(boost)
        icon = icon.filter(ImageFilter.UnsharpMask(radius=1, percent=60, threshold=0))
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    big_mask = rounded_mask(MASTER).resize((size, size), Image.LANCZOS)
    out.paste(icon.convert("RGBA"), (0, 0), big_mask)
    return out


source = Image.open(SOURCE).convert("RGB").resize((MASTER, MASTER), Image.LANCZOS)
small_source = Image.open(SMALL_SOURCE).convert("RGB").resize((MASTER, MASTER), Image.LANCZOS)
ICON_DIR.mkdir(parents=True, exist_ok=True)
for SIZE in SIZES:
    make_icon(small_source if SIZE in SMALL_SIZES else source, SIZE).save(ICON_DIR / f"icon{SIZE}.png", optimize=True)
print(sorted(p.name for p in ICON_DIR.glob("*.png")))
