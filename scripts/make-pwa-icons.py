"""Generate matching PWA icons (run once; requires Pillow)."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "pwa" / "icons"
OUT.mkdir(parents=True, exist_ok=True)
INK = (23, 32, 29, 255)
CREAM = (244, 239, 229, 255)
TEAL = (82, 143, 118, 255)


def font(size):
    for candidate in (
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    ):
        try:
            return ImageFont.truetype(candidate, size)
        except OSError:
            continue
    return ImageFont.load_default()


def make(size, maskable=False):
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    radius = 0 if maskable else int(size * 0.22)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=INK)
    scale = 0.72 if maskable else 0.82
    box = size * scale
    left = (size - box) / 2
    top = (size - box) / 2
    draw.ellipse((left, top, left + box, top + box), outline=TEAL, width=max(2, size // 90))
    glyph = font(int(size * 0.42))
    text = "词"
    bbox = draw.textbbox((0, 0), text, font=glyph)
    tx = (size - (bbox[2] - bbox[0])) / 2 - bbox[0]
    ty = (size - (bbox[3] - bbox[1])) / 2 - bbox[1] - size * 0.01
    draw.text((tx, ty), text, font=glyph, fill=CREAM)
    draw.rounded_rectangle(
        (size * 0.39, size * 0.72, size * 0.61, size * 0.72 + max(3, size * 0.012)),
        radius=max(2, size // 100),
        fill=TEAL,
    )
    return image


for name, size, maskable in (
    ("icon-192.png", 192, False),
    ("icon-512.png", 512, False),
    ("maskable-512.png", 512, True),
    ("apple-touch-icon.png", 180, False),
):
    make(size, maskable).save(OUT / name)
    print(name)
