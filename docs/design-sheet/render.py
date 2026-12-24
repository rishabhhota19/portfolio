"""Draws the system design sheet of /docs/portfolio-agent.html: two pictures and a one-page PDF, from sheet.html.

    python docs/design-sheet/render.py        # needs Google Chrome (or CHROME=<path>), Pillow and PyMuPDF

The words are in sheet.html, each box at its own place: when search, memory, the gates or the models change, change them
there, run this, and look at the pictures for a line that no longer fits its box. The page itself is written by
scripts/build-docs.mjs, which names the pictures' sizes.
"""
import os
import re
import subprocess
import tempfile
from pathlib import Path

import fitz
from PIL import Image

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / "public" / "docs" / "portfolio-agent"
CHROME = os.environ.get("CHROME", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
SPLIT = 1640  # above: the system design; below: the pipelines

page = HERE / "sheet.html"
width, height = map(int, re.search(r"@page\{size:(\d+)px (\d+)px", page.read_text(encoding="utf-8")).groups())
with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    png, pdf = Path(tmp) / "sheet.png", Path(tmp) / "sheet.pdf"
    chrome = [CHROME, "--headless=new", "--disable-gpu", f"--user-data-dir={tmp}/profile", "--virtual-time-budget=8000"]
    subprocess.run([*chrome, "--hide-scrollbars", f"--window-size={width},{height}", f"--screenshot={png}", page.as_uri()],
                   capture_output=True, timeout=60, check=True)
    subprocess.run([*chrome, "--no-pdf-header-footer", f"--print-to-pdf={pdf}", page.as_uri()],
                   capture_output=True, timeout=60, check=True)
    with Image.open(png) as shot:
        sheet = shot.convert("RGB")
    sheet.crop((0, 0, width, SPLIT)).save(OUT / "system-design.webp", quality=88, method=6)
    sheet.crop((0, SPLIT, width, height)).save(OUT / "pipelines.webp", quality=88, method=6)
    with fitz.open(pdf) as doc:
        doc.set_metadata({"title": "Portfolio and Dumbledore: system design and pipelines", "author": "Rishabh Hota"})
        doc.save(OUT / "dumbledore-system-design.pdf", garbage=4, deflate=True)
print(f"{width}x{height}: {', '.join(p.name for p in sorted(OUT.iterdir()))}")
