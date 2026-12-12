---
name: xberg
description: "Extract text, tables, metadata, and OCR from non-plain-text documents (PDF, Office, EPUB, email, archives, scanned images) using the local xberg CLI. Use when reading or converting binary/rich documents into text or Markdown; use pandoc or typst when generating or exporting documents."
---

# xberg

Prefer `xberg` over ad-hoc Python scripts or `pandoc` when reading/extracting PDFs, Office files (`.docx`, `.xlsx`, `.pptx`, `.pages`, `.numbers`, `.key`), e-books, emails, archives, or scanned images.

## Common commands

```bash
# Single file to Markdown (stdout)
xberg extract doc.pdf --content-format markdown

# Write to file (never overwrites existing files)
xberg extract doc.pdf --content-format markdown -o out.md

# Structured JSON envelope (content, tables, metadata, pages)
xberg extract doc.pdf --format json --content-format markdown

# Batch multiple files concurrently
xberg batch a.pdf b.docx --content-format markdown
```

## Key flags & pitfalls

- `--format` vs `--content-format`:
  - `-f, --format <text|json>` controls the CLI output wrapper (default `text`).
  - `--content-format <plain|markdown|djot|html|json|doc-tags>` controls how extracted document content is rendered.
- **OCR**:
  - Mixed PDFs (some scanned pages, some native text): `--ocr-scanned-pages` keeps native text and OCRs only scanned pages.
  - Force OCR on everything or images: `--ocr true` (add `--force-ocr true` to override bad text layers).
  - Language codes differ by backend: Tesseract (`--ocr-backend tesseract`, default) uses ISO 639-3 (`eng`, `chi_sim`); PaddleOCR (`--ocr-backend paddle-ocr`) uses short codes (`en`, `ch`).
  - Non-Tesseract backends and layout/table models download on first use.
- **PDF helpers**: `--page-markers true`, `--extract-pages true`, `--pdf-password <pw>`, `--extract-images true --output-dir <existing-dir>`.
- For full options run `xberg extract -h` or `xberg batch -h`; run `xberg doctor` to check local backends.
