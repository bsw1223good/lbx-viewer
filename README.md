# LBX Viewer — open Brother P-touch .lbx labels in the browser

**https://bsw1223good.github.io/lbx-viewer/**

Open a Brother P-touch Editor `.lbx` label file without P-touch Editor, see a preview, and save it as PNG or SVG, or save all of its text as CSV. Useful when P-touch Editor no longer runs (for example older 5.x versions on Apple Silicon Macs), on Linux or a Chromebook, or when the current P-touch Editor no longer supports your printer.

The file is read in your browser and is not uploaded.

## What is drawn

- Text, with per-character font, size, weight and colour runs, alignment and shrink-to-fit for fixed text boxes (using the fonts installed on your computer — a missing font is replaced by a similar one)
- Embedded images: BMP, PNG, JPEG (decoded by the browser) and TIFF (own decoder: uncompressed, PackBits, LZW; 1-bit, grey, RGB, RGBA)
- Lines/polylines, rectangles, ellipses and table grid lines
- Decorative frames from P-touch Editor's built-in frame library are drawn as a plain outline
- Barcodes and other unsupported objects are not drawn; the page lists them

Files from P-touch Editor 4 or older (`.lbl`, OLE format) are not supported.

## Many files at once

This free viewer opens one file at a time.

For a folder of labels, [LBX Batch Export](https://bswizzle0.gumroad.com/l/fyqpen?utm_source=github&utm_medium=readme&utm_campaign=lbx_viewer) is a separate paid offline HTML tool by the same author. It converts multiple .lbx files to PNG images in one batch and returns a ZIP containing the images, a report.csv and an all-text.csv with the extracted label text.

The viewer itself remains free and open source.

## Development

No build step and no dependencies. `core.js` (ZIP, XML, label model, layout, SVG) and `tiff.js` run in the browser and in Node.

```
node test.mjs                     # synthetic tests
SAMPLES=/path/to/lbx node test.mjs  # also reads every .lbx under a folder
```

Not affiliated with Brother Industries. P-touch is a trademark of Brother Industries, Ltd.

License: MIT
