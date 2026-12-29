"""Nova Cloud Computer — logo generator.

The mark is a single fancy letter: a bold geometric "N" (for Nova)
with word-art energy in the spirit of modern geometric monograms —
the whole letterform is sheared so it leans forward, and its diagonal
is a separate accent-coloured slash, detached from both stems by a
clean gap. Recognisable as "N" at a glance, with no tile, caption,
border or decoration.

Construction (1024px master canvas, mark centred):
  * two vertical stems, 160px wide, x=150..310 and x=714..874,
    y=230..794
  * diagonal slash, 160px wide (horizontal measure), from the top of
    the left stem to the bottom of the right stem, in the theme accent
  * a 28px horizontal gap erased around the slash, so it reads as a
    separate piece cutting across the letter
  * the assembled letter is sheared (top leans right by 12% of height)

One colourway per theme — stems in the theme foreground ink, slash in
the theme accent:
  daylight   ink #2A211C, slash ember #D2622C
  midnight   warm off-white #F6EDE3, slash sunrise #F08A3C
  leafy      deep green #14532D, slash leafy green #2F7A1E
  evergreen  mint-white #EAFBEF, slash bright green #7ED39B
  moonlight  pale silver #E8EEF7, slash silver-blue #9DB8DD

Transparent background throughout (apple-touch-icon is the daylight
colourway flattened on the daylight page colour #FCF8F3, as iOS
requires an opaque icon). Every size is the identical master
downscaled with Lanczos, so the mark is consistent from 1024px down
to an 18px header icon.

Run:  python3 brand/generate-logo.py
"""
from PIL import Image, ImageDraw, ImageChops
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'brand/logo'
PUB = ROOT / 'client/public'
PREV = pathlib.Path('/home/ubuntu/work/ncc-preview')
MASTER = 1024

def hx(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i+2], 16) for i in (0, 2, 4))

# name -> (stem ink, slash accent)
VARIANTS = {
    'daylight':  ('#2A211C', '#D2622C'),
    'midnight':  ('#F6EDE3', '#F08A3C'),
    'leafy':     ('#14532D', '#2F7A1E'),
    'evergreen': ('#EAFBEF', '#7ED39B'),
    'moonlight': ('#E8EEF7', '#9DB8DD'),
}

def erase(img, pts):
    mask = Image.new('L', img.size, 0)
    ImageDraw.Draw(mask).polygon(pts, fill=255)
    img.putalpha(ImageChops.multiply(img.split()[3], mask.point(lambda v: 255 - v)))
    return img

def draw_master(ink_hex, accent_hex):
    S = MASTER
    ink, accent = hx(ink_hex), hx(accent_hex)
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rectangle([150, 230, 310, 794], fill=ink)
    d.rectangle([714, 230, 874, 794], fill=ink)
    # Detach the diagonal: erase a slightly wider band, then draw the slash.
    img = erase(img, [(282, 230), (498, 230), (742, 794), (526, 794)])
    d = ImageDraw.Draw(img)
    d.polygon([(310, 230), (470, 230), (714, 794), (554, 794)], fill=accent)
    # Shear: top leans right. PIL AFFINE maps output->input, so
    # input_x = x + amount*y - amount*794 shifts the top rightwards.
    amount = 0.12
    return img.transform((S, S), Image.AFFINE, (1, amount, -amount * 794, 0, 1, 0), resample=Image.BICUBIC)

def save(img, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, optimize=True)
    print('wrote', path, img.size)

def main():
    masters = {name: draw_master(i, a) for name, (i, a) in VARIANTS.items()}
    file_for = {'daylight': 'brand-icon-1024.png', 'midnight': 'brand-icon-dark-1024.png',
                'leafy': 'brand-icon-leafy-1024.png', 'evergreen': 'brand-icon-evergreen-1024.png',
                'moonlight': 'brand-icon-moonlight-1024.png'}
    for name, fname in file_for.items():
        save(masters[name], OUT / fname)
        save(masters[name], PUB / fname)

    name_map = {'daylight': 'logo-96.png', 'midnight': 'logo-dark-96.png',
                'leafy': 'logo-leafy-96.png', 'evergreen': 'logo-evergreen-96.png',
                'moonlight': 'logo-moonlight-96.png'}
    for name, fname in name_map.items():
        img = masters[name].resize((96, 96), Image.LANCZOS)
        save(img, PUB / fname)
        save(img, OUT / fname)

    for name, fname in [('daylight', 'favicon-32.png'), ('midnight', 'favicon-dark-32.png')]:
        img = masters[name].resize((32, 32), Image.LANCZOS)
        save(img, OUT / fname)
        save(img, PUB / fname)

    # Apple touch icon must be opaque: flatten daylight on its page colour.
    touch = Image.new('RGBA', (180, 180), hx('#FCF8F3') + (255,))
    touch.alpha_composite(masters['daylight'].resize((180, 180), Image.LANCZOS))
    save(touch.convert('RGB'), OUT / 'apple-touch-icon.png')
    save(touch.convert('RGB'), PUB / 'apple-touch-icon.png')

    # Previews (not part of the repo)
    PREV.mkdir(parents=True, exist_ok=True)
    page_bg = {'daylight': '#FCF8F3', 'midnight': '#17130F', 'leafy': '#EEF3E6',
               'evergreen': '#122A1C', 'moonlight': '#101826'}
    for name, m in masters.items():
        cell = Image.new('RGBA', (512, 512), hx(page_bg[name]) + (255,))
        cell.alpha_composite(m.resize((512, 512), Image.LANCZOS))
        cell.convert('RGB').save(PREV / f'fancy-{name}-512.png')
    sheet = Image.new('RGB', (1100, 1120), 'white')
    for name, (px, py) in {'daylight': (20, 20), 'midnight': (560, 20),
                           'leafy': (20, 560), 'evergreen': (560, 560)}.items():
        cell = Image.new('RGBA', (512, 512), hx(page_bg[name]) + (255,))
        cell.alpha_composite(masters[name].resize((512, 512), Image.LANCZOS))
        sheet.paste(cell.convert('RGB'), (px, py))
    sheet.save(PREV / 'fancy-contact.png')
    strip = Image.new('RGB', (1100, 260), 'white')
    sd = ImageDraw.Draw(strip)
    from PIL import ImageFont
    try:
        sd.text((20, 12), 'Fancy N at native sizes on page background (44 32 27 24 18px)', font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 20), fill='black')
    except Exception:
        pass
    x = 20
    for name in ['daylight', 'midnight']:
        for sz in [44, 32, 27, 24, 18]:
            cell = Image.new('RGBA', (sz, sz), hx(page_bg[name]) + (255,))
            cell.alpha_composite(masters[name].resize((sz, sz), Image.LANCZOS))
            strip.paste(cell.convert('RGB'), (x, 70))
            x += sz + 28
        x += 50
    strip.save(PREV / 'fancy-small-strip.png')
    print('done')

if __name__ == '__main__':
    main()
