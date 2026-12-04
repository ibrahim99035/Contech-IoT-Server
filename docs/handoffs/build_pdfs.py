#!/usr/bin/env python3
"""Build the mobile-app and ESP-firmware handoff PDFs.

The Markdown files are the editable source. This script renders them to
print-styled HTML and uses the locally installed LibreOffice to produce PDFs.
No network access or extra dependencies are required beyond `markdown`.

Usage:
    python3 docs/handoffs/build_pdfs.py
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

import markdown


ROOT = Path(__file__).resolve().parent

DOCUMENTS = [
    (
        "mobile-app-room-credentials.md",
        "ConTech Mobile App Handoff - Room Secret and Per-Board MQTT Credentials",
    ),
    (
        "esp-firmware-room-credentials.md",
        "ConTech ESP Firmware Handoff - Room Secret and Per-Board MQTT Credentials",
    ),
]

CSS = """
@page {
  size: A4;
  margin: 17mm 15mm 17mm 15mm;
}
body {
  font-family: "DejaVu Sans", Arial, sans-serif;
  color: #1f2937;
  font-size: 10pt;
  line-height: 1.45;
}
h1 {
  color: #0f766e;
  font-size: 22pt;
  margin: 0 0 8pt 0;
}
h2 {
  color: #0f766e;
  font-size: 14pt;
  border-bottom: 1.2pt solid #99f6e4;
  padding-bottom: 2pt;
  margin: 16pt 0 6pt 0;
  page-break-after: avoid;
}
h3 {
  color: #134e4a;
  font-size: 11pt;
  margin: 12pt 0 4pt 0;
  page-break-after: avoid;
}
p {
  margin: 4pt 0 6pt 0;
}
ul, ol {
  margin: 2pt 0 7pt 18pt;
  padding: 0;
}
li {
  margin: 0 0 2pt 0;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 7pt 0 9pt 0;
  page-break-inside: avoid;
}
table.keep {
  width: 100%;
  border-collapse: collapse;
  margin: 0;
  page-break-inside: avoid;
}
table.keep td {
  border: none;
  padding: 0;
  vertical-align: top;
}
tr {
  page-break-inside: avoid;
}
th {
  background: #ccfbf1;
  color: #134e4a;
  text-align: left;
  padding: 5pt;
  border: 0.8pt solid #99f6e4;
  font-size: 9.5pt;
}
td {
  padding: 5pt;
  border: 0.8pt solid #d1d5db;
  vertical-align: top;
  font-size: 9.5pt;
}
code {
  font-family: "DejaVu Sans Mono", monospace;
  background: #f3f4f6;
  color: #111827;
  padding: 1pt 3pt;
  font-size: 8.8pt;
}
pre {
  font-family: "DejaVu Sans Mono", monospace;
  background: #111827;
  color: #e5e7eb;
  padding: 8pt;
  border-radius: 4pt;
  font-size: 8.2pt;
  line-height: 1.3;
  white-space: pre-wrap;
  word-wrap: break-word;
  margin: 6pt 0 9pt 0;
}
pre code {
  background: transparent;
  color: inherit;
  padding: 0;
  font-size: 8.2pt;
}
b {
  color: #111827;
}
a {
  color: #0f766e;
  text-decoration: none;
}
.page-break {
  page-break-before: always;
  height: 0;
  margin: 0;
  padding: 0;
}
"""

HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>{title}</title>
<style>{css}</style>
</head>
<body>
{body}
</body>
</html>
"""


def add_print_table_attributes(html: str) -> str:
    """Add attributes LibreOffice's HTML import needs for full-width tables."""
    html = html.replace("<table>", '<table width="100%" cellspacing="0" cellpadding="5">')
    html = html.replace("<th>", '<th bgcolor="#ccfbf1" align="left">')
    return html


def keep_code_blocks_together(html: str) -> str:
    """Wrap pre blocks in a table so LibreOffice does not split them mid-page."""
    return re.sub(
        r"(<pre>.*?</pre>)",
        r'<table class="keep" width="100%" cellspacing="0" cellpadding="0"><tr><td width="100%">\1</td></tr></table>',
        html,
        flags=re.DOTALL,
    )


def build_one(md_name: str, title: str) -> Path:
    source = ROOT / md_name
    html_path = source.with_suffix(".html")
    pdf_path = source.with_suffix(".pdf")

    text = source.read_text(encoding="utf-8")
    body = markdown.markdown(
        text,
        extensions=["tables", "fenced_code", "sane_lists"],
    )
    body = add_print_table_attributes(body)
    body = keep_code_blocks_together(body)

    html = HTML_TEMPLATE.format(title=title, css=CSS, body=body)
    html_path.write_text(html, encoding="utf-8")

    print(f"Rendering {pdf_path.name} ...")
    result = subprocess.run(
        [
            "libreoffice",
            "--headless",
            "--convert-to",
            "pdf",
            "--outdir",
            str(ROOT),
            str(html_path),
        ],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        sys.stderr.write(result.stdout)
        sys.stderr.write(result.stderr)
        raise SystemExit(f"LibreOffice failed for {html_path}")

    if not pdf_path.exists():
        raise SystemExit(f"PDF was not created: {pdf_path}")

    info = subprocess.run(
        ["pdfinfo", str(pdf_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    pages = "unknown"
    for line in info.stdout.splitlines():
        if line.startswith("Pages:"):
            pages = line.split(":", 1)[1].strip()
            break

    print(f"  -> {pdf_path} ({pages} pages)")
    return pdf_path


def main() -> int:
    if not shutil_which("libreoffice"):
        raise SystemExit("libreoffice is required to build the PDFs")

    built = [build_one(md_name, title) for md_name, title in DOCUMENTS]
    print("\nBuilt:")
    for path in built:
        print(f"  {path}")
    return 0


def shutil_which(command: str) -> str | None:
    import shutil

    return shutil.which(command)


if __name__ == "__main__":
    raise SystemExit(main())
