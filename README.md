# figma-design-export

A Figma plugin that exports a whole design file, or the current selection, as one zip:
layout, styles, typography, text, components and variants, variables (all modes),
styles, prototype reactions, icon SVGs, screen PNGs and image fills. The output is
made for scripts and AI agents that rebuild the UI in code.

It exists because Figma's REST API and MCP server have small monthly call limits on
free plans. The Plugin API, which runs inside the Figma desktop app, has no such limit.

## Install

1. Clone this repository.
2. In the **Figma desktop app**: Plugins → Development → **Import plugin from manifest…**
   and choose `manifest.json`.
3. Run it from Plugins → Development → **Design Export**.

No build step, no dependencies.

## Use

1. Pick the scope: **Whole file**, or **Selection** (enabled when layers are selected;
   selected sections are expanded into their screens).
2. Pick the assets: screens as PNG (1× or 2×), icons as SVG, image fills.
3. Click **Export**, wait for the progress bar, then **Download zip**.

Warnings (an asset that failed, a library variable that could not be read) are shown
in the plugin and saved in `export.json`; the export carries on past them. For very
large files, export a selection, use 1×, or turn PNG off.

If something fails, Plugins → Development → Show/Hide console shows the details.

## Output

```
<file-slug>-<YYYY-MM-DD>.zip
├── README.md          format description, including every property default
├── export.json        metadata, counts, fonts, warnings
├── document.json      pages → sections → screens index
├── components.json    component masters and sets
├── variables.json     collections, modes, variables, resolved values
├── styles.json        paint / text / effect / grid styles
├── assets.json        SVG and image index
├── screens/<page>/<screen>--<id>.json   full node tree per screen
├── png/<page>/<screen>--<id>.png        (+ <screen>--<id>/<part>--<id>.png for huge screens)
├── svg/<name>--<id>.svg
└── images/<hash>.<png|jpg|gif|webp|bin>
```

Key conventions (the full description is the `README.md` written into every zip):

- A property that is missing has its default value; `"MIXED"` means `figma.mixed`.
- Non-integer numbers are rounded to 3 decimals; every colour also has `hex`.
- `children` are in layer order (first = bottom-most).
- Variable aliases are kept in `valuesByMode` and followed in `resolvedValuesByMode`.

## Privacy

The plugin is read-only and has no network access (`"allowedDomains": ["none"]`).
Nothing leaves your machine except the zip you download.

## Development

```
npm run check   # syntax check of code.js
npm test        # runs code.js against a fake Plugin API, and validates the zip writer
```

The zip test uses Python's `zipfile` when Python 3 is installed, and is skipped otherwise.

- `code.js`: runs in Figma's sandbox, walks the document and streams files to the UI.
- `ui.html`: the plugin window; collects the files and builds the zip
  (the zip writer sits between `// ZIP-START` and `// ZIP-END`).
- `test/`: fake Figma API with a sample document, export tests, zip tests.

## License

MIT
