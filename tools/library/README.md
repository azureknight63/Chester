# Chester's Library: the build

`library/<Title>/` holds each book in three bindings, all generated from Project Gutenberg's HTML edition:

| file | what it is |
| --- | --- |
| `<Title>.epub` | typeset EPUB 3 (with an NCX for older readers), bookcloth cover, drop caps, hanging-indent verse, illustrations |
| `<Title>.pdf`  | typeset 5.5 x 8.5in book: cover, half-title, title page, colophon, contents, running heads, folios |
| `<Title>.txt`  | the Project Gutenberg plain text, untouched (licence included) |

The `/library` command (`commands/library.js`) serves whichever the reader asks for with its `format` option.

## Rebuilding

```powershell
node tools/library/build.js                 # every book in catalog.json
node tools/library/build.js --only 130,204  # just those Gutenberg ids
node tools/library/build.js --out C:\temp\preview --no-pdf
node tools/library/build.js --report        # also count what each conversion dropped (contents tables etc.)
```

* An unknown or misspelt option stops the run before anything is written.
* Sources are downloaded once from gutenberg.org into `tools/library/.cache/` (git-ignored).
* An illustration Gutenberg does not have (404) is named in a warning, left out, and makes the run exit with status 1.
  Any other download failure fails that book, and its files in `library/` are left as they were.
* PDFs and covers are rendered by a locally installed Chrome, Chromium or Edge; set `CHROME_PATH` if it is not found.
* Output is reproducible: the EPUB timestamp is fixed (override with `LIBRARY_BUILD_DATE`).
* Every EPUB is checked for well-formed XML and missing files before it is written.

## Adding a book

1. Add `{ "id": <gutenberg id>, "folder": "Folder_Name", "title": "Title", "subtitle": "optional" }` to `catalog.json`.
2. Run `node tools/library/build.js --only <id>` and look at the result.
3. Gutenberg's HTML is hand-marked-up and varies book to book. If the front matter or the back-of-book adverts leak in,
   add per-book overrides to the catalogue entry:

| key | effect |
| --- | --- |
| `dropTo` | regex; drop everything before the first heading that matches |
| `cutTail` | regex; drop the first matching block and everything after it |
| `dropSections` | regexes matched against section titles; those sections are removed |
| `rename` | `{ "regex": "New title" }` applied to section titles |
| `fold` | regex; matching headings are demoted to sub-headings instead of starting a chapter |
| `cut` | regexes; blocks whose text matches are removed |
| `level` | force the heading level (1-4) that starts a chapter |
| `keepFront` | keep all front matter before the first chapter (default: keep only a dedication/epigraph) |

## Layout

* `convert.js`: Gutenberg HTML to a neutral block model (paragraphs, verse, quotes, images ...), reading indentation, small caps
  and centring from each book's own stylesheet.
* `structure.js`: front-matter trimming, chapter splitting, "CHAPTER IV" + title joining, title-casing of ALL-CAPS headings.
* `render.js`: block model to XHTML, shared by the EPUB and the PDF.
* `epub.js`, `pdf.js`, `cover.js`, `chrome.js`: the three outputs and the headless-Chrome helper.
* `style/epub.css`, `style/print.css`: the Edwardian trade-book look.

Fonts for the PDF are looked up on the machine that builds it (Goudy Old Style, then Garamond, Palatino, Georgia).
