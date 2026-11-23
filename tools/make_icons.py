"""Draw the extension icons (rounded orange square, play triangle, three bullet lines)."""

from pathlib import Path

from PIL import Image, ImageDraw

ICON_DIR = Path(__file__).resolve().parent.parent / "extension" / "icons"
SIZES = (16, 32, 48, 128)
SCALE = 8  # draw large, downsample for smooth edges
ORANGE = (194, 65, 12, 255)
WHITE = (255, 255, 255, 255)


def draw_icon(size: int) -> Image.Image:
    big = size * SCALE
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, big - 1, big - 1], radius=big * 0.22, fill=ORANGE)
    u = big / 16
    d.polygon([(3 * u, 3.5 * u), (3 * u, 9.5 * u), (8 * u, 6.5 * u)], fill=WHITE)
    for row, width in ((11.0, 10.0), (13.2, 7.0)):
        d.rounded_rectangle([3 * u, row * u, (3 + width) * u, (row + 1.2) * u], radius=0.6 * u, fill=WHITE)
    d.rounded_rectangle([9.5 * u, 4.4 * u, 13 * u, 5.6 * u], radius=0.6 * u, fill=WHITE)
    d.rounded_rectangle([9.5 * u, 7.4 * u, 13 * u, 8.6 * u], radius=0.6 * u, fill=WHITE)
    return img.resize((size, size), Image.LANCZOS)


ICON_DIR.mkdir(parents=True, exist_ok=True)
for SIZE in SIZES:
    draw_icon(SIZE).save(ICON_DIR / f"icon{SIZE}.png")
print(sorted(p.name for p in ICON_DIR.glob("*.png")))
