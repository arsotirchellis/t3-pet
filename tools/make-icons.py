"""Build T3 Pet's app and menu bar tray icons from assets/brand/logo-source.png.

The source is full-bleed 1:1 artwork (Scout Buddy, a matte ceramic & brushed-titanium
Star Wars-inspired binocular droid). This script frames it into an Apple G2 continuous
squircle with subtle specular rim and writes:
  assets/icon-1024.png  (1024x1024 macOS HIG canvas: 824px squircle + drop shadow)
  assets/icon.png       (512x512 tight squircle for README, windows, notifications, Windows tray)
  assets/icon.ico       (16-256 multi-size Windows icon)
  assets/trayTemplate.png / @2x (18x18 / 36x36 crisp macOS menu bar template silhouette)

Run: python3 tools/make-icons.py  (or: npm run icons)
"""
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "assets" / "brand" / "logo-source.png"
OUT = ROOT / "assets"

# Subtle framing zoom & center for logo-source.png inside the squircle tile.
SOURCE_ZOOM = 1.06
SOURCE_CX = 0.50
SOURCE_CY = 0.50


def apple_squircle_polygon(size, p=0.35, q=0.175, steps_per_corner=64):
    """True Apple macOS continuous-corner (G2) squircle polygon with flat straight sides."""
    def quartic(p0, p1, p2, p3, p4, t):
        u = 1.0 - t
        b0 = u * u * u * u
        b1 = 4 * u * u * u * t
        b2 = 6 * u * u * t * t
        b3 = 4 * u * t * t * t
        b4 = t * t * t * t
        return (
            b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0] + b4 * p4[0],
            b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1] + b4 * p4[1],
        )

    s = float(size - 1)
    corners = [
        ((1 - p, 0), (1 - q, 0), (1, 0), (1, q), (1, p)),
        ((1, 1 - p), (1, 1 - q), (1, 1), (1 - q, 1), (1 - p, 1)),
        ((p, 1), (q, 1), (0, 1), (0, 1 - q), (0, 1 - p)),
        ((0, p), (0, q), (0, 0), (q, 0), (p, 0)),
    ]
    pts = []
    for c in corners:
        for i in range(steps_per_corner + 1):
            x, y = quartic(*c, i / steps_per_corner)
            pts.append((x * s + 0.5, y * s + 0.5))
    return pts


def squircle_mask(size, supersample=4):
    s = size * supersample
    m = Image.new("L", (s, s), 0)
    ImageDraw.Draw(m).polygon(apple_squircle_polygon(s), fill=255)
    return m.resize((size, size), Image.LANCZOS)


def add_macos_rim(tile_rgba: Image.Image) -> Image.Image:
    """Add a refined top specular bevel highlight and crisp hairline border."""
    size = tile_rgba.size[0]
    mask = tile_rgba.getchannel("A")

    inner = mask.filter(ImageFilter.MinFilter(5))
    rim_band = ImageChops.subtract(mask, inner)

    grad = Image.new("L", (size, size), 0)
    gpx = grad.load()
    for y in range(size):
        t = y / (size - 1)
        val = int(255 * ((1.0 - t / 0.38) ** 1.35)) if t < 0.38 else int(45 * (t - 0.38) / 0.62)
        for x in range(size):
            gpx[x, y] = val

    rim_alpha = ImageChops.multiply(rim_band, grad).point(lambda v: int(v * 0.55))
    highlight = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    highlight.putalpha(rim_alpha)

    outer_rim = ImageChops.subtract(mask, mask.filter(ImageFilter.MinFilter(3)))
    stroke_alpha = outer_rim.point(lambda v: int(v * 0.14))
    stroke = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    stroke.putalpha(stroke_alpha)

    out = Image.alpha_composite(tile_rgba, highlight)
    return Image.alpha_composite(out, stroke)


def tile_from_source(src: Image.Image, size: int) -> Image.Image:
    rgb = src.convert("RGB")
    w, h = rgb.size
    side = min(w, h) / SOURCE_ZOOM
    left = max(0.0, min(w - side, SOURCE_CX * w - side / 2.0))
    top = max(0.0, min(h - side, SOURCE_CY * h - side / 2.0))
    sq = rgb.crop((left, top, left + side, top + side)).resize((size, size), Image.LANCZOS).convert("RGBA")
    sq.putalpha(squircle_mask(size))
    return add_macos_rim(sq)


def macos_hig_canvas(tile_824: Image.Image) -> Image.Image:
    """Frame an 824x824 squircle on a 1024x1024 macOS icon grid with authentic shadow."""
    canvas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    mask = tile_824.getchannel("A")

    amb = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    amb_a = Image.new("L", (1024, 1024), 0)
    amb_a.paste(mask, (100, 114))
    amb_a = amb_a.filter(ImageFilter.GaussianBlur(22)).point(lambda v: int(v * 0.34))
    amb.putalpha(amb_a)

    con = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    con_a = Image.new("L", (1024, 1024), 0)
    con_a.paste(mask, (100, 104))
    con_a = con_a.filter(ImageFilter.GaussianBlur(6)).point(lambda v: int(v * 0.20))
    con.putalpha(con_a)

    canvas = Image.alpha_composite(canvas, amb)
    canvas = Image.alpha_composite(canvas, con)
    canvas.paste(tile_824, (100, 100), tile_824)
    return canvas


def draw_scout_tray_alpha(size: int, supersample: int = 8) -> Image.Image:
    """Draw the Scout Buddy macOS menu bar template alpha mask (18x18 coordinate space)."""
    s = size * supersample
    k = s / 18.0
    m = Image.new("L", (s, s), 0)
    d = ImageDraw.Draw(m)

    # Twin swept-back antennas with rounded tips
    w_ant = max(1, int(round(1.55 * k)))
    d.line([(5.4 * k, 6.2 * k), (3.35 * k, 2.2 * k)], fill=255, width=w_ant)
    d.line([(12.6 * k, 6.2 * k), (14.65 * k, 2.2 * k)], fill=255, width=w_ant)
    for cx, cy, r in ((3.35, 2.2, 0.95), (14.65, 2.2, 0.95)):
        d.ellipse([(cx - r) * k, (cy - r) * k, (cx + r) * k, (cy + r) * k], fill=255)

    # Horizontal binocular droid head
    d.rounded_rectangle([1.8 * k, 5.7 * k, 16.2 * k, 13.8 * k], radius=2.4 * k, fill=255)

    # Articulated neck pedestal
    d.rounded_rectangle([7.4 * k, 14.55 * k, 10.6 * k, 16.3 * k], radius=0.8 * k, fill=255)

    # Asymmetric dual camera-lens cutouts (transparent holes)
    for cx, cy, r in ((6.7, 9.75, 2.1), (12.35, 9.75, 1.2)):
        d.ellipse([(cx - r) * k, (cy - r) * k, (cx + r) * k, (cy + r) * k], fill=0)

    return m.resize((size, size), Image.LANCZOS)


def write_tray_templates():
    for size, name in ((18, "trayTemplate.png"), (36, "trayTemplate@2x.png")):
        alpha = draw_scout_tray_alpha(size)
        img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        img.putalpha(alpha)
        img.save(OUT / name)


def main():
    if not SRC.exists():
        raise SystemExit(f"Missing source artwork: {SRC}")
    with Image.open(SRC) as src:
        tile_824 = tile_from_source(src, 824)
        macos_hig_canvas(tile_824).save(OUT / "icon-1024.png")

        tile_512 = tile_from_source(src, 512)
        tile_512.save(OUT / "icon.png")
        tile_512.save(OUT / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    write_tray_templates()
    print("icons written to", OUT)


if __name__ == "__main__":
    main()
