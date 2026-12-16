#!/usr/bin/env python3
"""DiskForge icon by A.R.J: flat 2D, no white, transparent outside a glossy
black frame inset to ~75% of the canvas so launcher masks never crop it."""
from PIL import Image, ImageDraw
import math, os

ROOT = os.path.join(os.path.dirname(__file__), "..")
S = 4  # supersample
N = 1024 * S
BLACK = (10, 10, 12, 255)
PANEL = (20, 20, 24, 255)
GOLD = (232, 185, 62, 255)
GOLD2 = (255, 217, 112, 255)
RED = (224, 35, 46, 255)
DARK = (16, 16, 20, 255)


def draw_icon(size=1024):
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # Frame inset: 128..896 of 1024 = 75% of canvas.
    d.rounded_rectangle([128*S, 128*S, 896*S, 896*S], radius=180*S,
                        fill=BLACK, outline=GOLD, width=14*S)
    d.rounded_rectangle([160*S, 160*S, 864*S, 864*S], radius=152*S, fill=PANEL)
    cx = cy = 512 * S
    # Platter: gold disc, dark inner disc, gold track rings.
    d.ellipse([cx-252*S, cy-252*S, cx+252*S, cy+252*S], fill=GOLD)
    d.ellipse([cx-208*S, cy-208*S, cx+208*S, cy+208*S], fill=DARK)
    for r in (188, 152, 116):
        d.ellipse([cx-r*S, cy-r*S, cx+r*S, cy+r*S], outline=GOLD, width=10*S)
    # Red usage arc on the outer track.
    d.arc([cx-230*S, cy-230*S, cx+230*S, cy+230*S], start=-90, end=38,
          fill=RED, width=34*S)
    # Read arm from lower-right pivot to the platter.
    px, py = 742*S, 742*S
    d.line([px, py, cx+96*S, cy+150*S], fill=GOLD2, width=30*S)
    d.ellipse([px-46*S, py-46*S, px+46*S, py+46*S], fill=RED)
    d.ellipse([px-18*S, py-18*S, px+18*S, py+18*S], fill=BLACK)
    # Spindle.
    d.ellipse([cx-58*S, cy-58*S, cx+58*S, cy+58*S], fill=GOLD2)
    d.ellipse([cx-24*S, cy-24*S, cx+24*S, cy+24*S], fill=BLACK)
    return img.resize((size, size), Image.LANCZOS)


def masked(icon, shape, size=256):
    base = icon.resize((size, size), Image.LANCZOS)
    mask = Image.new("L", (size*S, size*S), 0)
    md = ImageDraw.Draw(mask)
    if shape == "circle":
        md.ellipse([0, 0, size*S, size*S], fill=255)
    elif shape == "squircle":
        md.rounded_rectangle([0, 0, size*S, size*S], radius=int(size*S*0.36), fill=255)
    else:
        md.rounded_rectangle([0, 0, size*S, size*S], radius=int(size*S*0.22), fill=255)
    mask = mask.resize((size, size), Image.LANCZOS)
    out = Image.new("RGBA", (size, size), (24, 24, 28, 255))
    out.paste(base, (0, 0), Image.composite(base.split()[3], Image.new("L", (size, size), 0), mask))
    return out


def main():
    icon = draw_icon(1024)
    for name, size in [("icon-1024.png", 1024), ("icon-512.png", 512),
                       ("icon-192.png", 192), ("apple-touch-icon.png", 180),
                       ("icon-maskable-512.png", 512)]:
        icon.resize((size, size), Image.LANCZOS).save(os.path.join(ROOT, name))
    # Contact sheet: masks + small sizes on dark ground (no white anywhere).
    sheet = Image.new("RGBA", (1024, 640), (18, 18, 22, 255))
    for i, shape in enumerate(["circle", "squircle", "rounded"]):
        sheet.paste(masked(icon, shape, 256), (24 + i * 280, 24))
    x = 24
    for size in (128, 96, 64, 48, 32, 24, 16):
        small = icon.resize((size, size), Image.LANCZOS)
        sheet.paste(small, (x, 640 - size - 24), small)
        x += size + 36
    sheet.save(os.path.join(ROOT, "icon-contact-sheet.png"))
    # Verify: no white/off-white pixels, transparent corners.
    px = icon.load()
    assert px[4, 4][3] == 0, "corner must be transparent"
    for y in range(0, 1024, 3):
        for x in range(0, 1024, 3):
            r, g, b, a = px[x, y]
            assert not (a > 200 and r > 235 and g > 235 and b > 235), f"white at {x},{y}"
    print("icon ok: transparent outside, no white, frame inset 75%")


if __name__ == "__main__":
    main()
