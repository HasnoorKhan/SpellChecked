# SpellChecked

**A fast, private spell checker whose engine is written in C.**

![C11](https://img.shields.io/badge/C-C11-00599C?logo=c&logoColor=white)
![WebAssembly](https://img.shields.io/badge/WebAssembly-ready-654FF0?logo=webassembly&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Dictionary](https://img.shields.io/badge/dictionary-85%2C000%2B%20words-blue)

SpellChecked finds misspelled words, ranks up to five suggestions for each using
**Levenshtein edit distance**, and lets you fix them with one click. The spell-checking
logic lives entirely in C; the website (HTML, CSS and JavaScript) only draws the interface.
The same C code runs either as a small local web server or, compiled to WebAssembly,
directly in the visitor's browser, which is how the site is hosted as a static page.

- No account, no paid API, no tracking.
- Your text is processed on your own machine (or in your own browser tab) and never sent to a third party.
- The only optional external request is loading the Inter and JetBrains Mono fonts from Google Fonts; the page falls back to system fonts when offline.

## Table of contents

1. [Features](#features)
2. [Quick start](#quick-start)
3. [Using the website](#using-the-website)
4. [Architecture](#architecture)
5. [HTTP API](#http-api)
6. [How the engine works](#how-the-engine-works)
7. [Frontend and design](#frontend-and-design)
8. [Project structure](#project-structure)
9. [The dictionary](#the-dictionary)
10. [Deployment](#deployment)
11. [Troubleshooting](#troubleshooting)
12. [Roadmap](#roadmap)
13. [Acknowledgements](#acknowledgements)

---

## Features

**Engine (C11)**

- Dictionary of 85,000+ words loaded into a hash table for O(1) average lookups.
- Suggestions ranked by edit distance, letter position and word frequency (best five returned).
- Case-aware: `teh` → `the`, `Teh` → `The`, `TEH` → `THE`.
- Understands contractions and possessives (`it's`, `John's`, `they'll`) and ignores numbers,
  web addresses and e-mail addresses instead of flagging them.
- Treats a swap of two neighbouring letters (`recieve`) as a single edit.
- Hardened input handling: invalid UTF-8, oversized bodies, malformed HTTP and path traversal
  all return a clear error and never crash the server.

**Website**

- Input and Output panes: after you press **Check Spelling**, mistakes are underlined in the Input and the Output pane shows the corrected sentence (the best suggestion for every mistake).
- Click any highlighted word for suggestions, or use the **Issues** list with **Ignore** and **Add to dictionary**. Picking a different suggestion changes the word in the Output pane only; your Input text is never modified.
- **Fix all** puts the best suggestion back on every mistake in the Output pane.
- Text is checked only when you press **Check Spelling**, never while you type.
- Results dashboard: words checked, mistakes, correct words, accuracy and corrections made.
- Interactive Levenshtein explorer that shows the real distance table computed by the C engine.
- **Auto, Light and Dark themes** with a liquid-glass look. Auto (the default) follows your device setting and changes with it; the choice is switchable from the header menu and remembered between visits.
- Soft pointer-following light and hover effects on desktop.
- Fully responsive layout for phones, tablets and desktops.

---

## Quick start

You need a C compiler (`gcc` or `clang`). Nothing else.

### Linux and macOS

```bash
make              # builds ./spellcheck
./spellcheck      # starts the website
```

Open <http://localhost:8080>.

Without `make`:

```bash
gcc -O2 -std=c11 -D_POSIX_C_SOURCE=200809L -o spellcheck \
    main.c spell_checker.c dictionary.c suggestion.c -pthread
```

### Windows (MinGW-w64 or MSYS2)

```bat
build.bat         :: builds spellcheck.exe
spellcheck.exe
```

Open <http://localhost:8080>. Manual build:

```bat
gcc -O2 -std=gnu11 -o spellcheck.exe main.c spell_checker.c dictionary.c suggestion.c -lws2_32
```

> Always start the program from the project folder, the one that contains `dictionary.txt` and `web/`.

### Command-line options

| Command | Description |
|---|---|
| `./spellcheck` | Start the website on port 8080 |
| `./spellcheck --port 9000` | Use a different port |
| `./spellcheck --host 0.0.0.0` | Allow other devices on your network (default: this computer only) |
| `./spellcheck --check "Teh quick brwon fox"` | Spell-check text and print JSON (use `-` to read from stdin) |
| `./spellcheck --distance kitten sitting` | Print the Levenshtein table and path for two words |
| `./spellcheck --dict words.txt --web site/` | Use a custom dictionary file and website folder |
| `./spellcheck --help` | Show all options |

Example:

```console
$ ./spellcheck --check "Teh quick brwon fox"
{"ok":true,"stats":{"words":4,"correct":2,"errors":2,"accuracy":50.0,...},
 "segments":[{"pre":"","word":"Teh","sug":["The","Ten","Tech","Tea","Ted"]}, ...],
 "corrected":"The quick brown fox"}
```

---

## Using the website

1. Type or paste text into **Input**, then press **Check Spelling**. Nothing is checked until you do.
2. Mistakes are underlined in the Input. Click a highlighted word to open its suggestions and click one to use it.
3. The **Output** pane shows the corrected sentence. Pick another suggestion for any word and it changes here (the Input stays as you typed it). Use **Copy Sentence** to copy the Output.
4. The **Issues** list appears first below the editor, followed by the results dashboard. It offers one-click suggestions, **Fix all**, **Ignore** and **Add to dictionary**.
5. If you edit the Input after a check, press **Check Spelling** again to update the results.
6. Choose **Auto**, **Light** or **Dark** in the header menu. Auto matches your device and is the default.

The status pill above the editor shows which engine is running: *C engine online* (local server) or
*C engine · WebAssembly* (static hosting).

---

## Architecture

The same C sources are used in two deployment modes. `web/js/engine.js` picks the mode automatically:
it first calls `/api/info`; if a C server answers it uses that, otherwise it loads `engine.wasm`.

```
                       ┌───────────────────────────── server mode ─────────────────────────────┐
 Browser (HTML/CSS/JS) │  HTTP/JSON  main.c  ──calls──▶  spell_checker.c ─┬─ dictionary.c      │
   draws the UI        ├─────────────────▶ web server                      └─ suggestion.c      │
   sends text, shows   │                                                        │               │
   the JSON result     └────────────────────────────────────────────────  dictionary.txt ──────┘
                       ┌──────────────────────────── WebAssembly mode ─────────────────────────┐
                       │  engine.wasm  =  wasm_api.c + spell_checker.c + dictionary.c +         │
                       │  suggestion.c, running inside the page (no server needed)              │
                       └────────────────────────────────────────────────────────────────────────┘
```

- **Server mode.** `main.c` is a small HTTP server built on sockets. It serves the `web/` folder and
  answers a few `/api/` routes. Each connection runs in its own thread; a mutex protects the shared dictionary.
- **WebAssembly mode.** `wasm_api.c` exposes the engine as WebAssembly exports. Words you add are kept
  in the visitor's `localStorage`; "Ignore" lasts until the page is reloaded.
- **No spelling logic in JavaScript.** The browser sends text and renders the JSON the C engine returns.

---

## HTTP API

All routes are implemented in `main.c`.

| Route | Input | Response |
|---|---|---|
| `POST /api/check` | Request body: the text (UTF-8, up to 4 MB) | Stats, error segments with suggestions, corrected text |
| `POST /api/add?persist=0\|1` | Request body: one word | Adds it for this session (`0`, "Ignore") or permanently (`1`, "Add to dictionary") |
| `GET /api/distance?a=…&b=…` | Two words | Distance, full DP matrix and the optimal path |
| `GET /api/info` | none | Engine name, version, dictionary size, custom word count |

Example response from `POST /api/check` (shortened):

```json
{
  "ok": true,
  "stats": { "words": 3, "correct": 1, "errors": 2, "accuracy": 33.3, "ms": 3.4, "skipped": 0 },
  "segments": [
    { "pre": "", "word": "Writng", "sug": ["Writing", "Wring", "Wrong", "Waiting", "Writer"] },
    { "pre": " with ", "word": "confidnce", "sug": ["confidence", "convince", "confine", "confide", "confidante"] }
  ],
  "tail": "",
  "corrected": "Writing with confidence"
}
```

The text is split around the errors (`pre` + `word` … `tail`), so the browser can rebuild it exactly
regardless of which characters it contains. Errors return `{"ok":false,"error":"…"}` with a matching HTTP status.

---

## How the engine works

### Dictionary: `dictionary.c`

`dict_load()` reads `dictionary.txt` with `fopen`/`fgets`, normalises each line (lower-case; letters and
apostrophes only) and stores it in a growing array of `WordEntry` structures (`word`, `len`, `rank`, letter mask).
A hash table (open addressing, linear probing, FNV-1a, load factor ≤ 50 %) stores the index of each word, so
`dict_contains()` needs about one probe on average instead of scanning 85,000 lines. `rank` is the line number,
so words near the top of the file are the most common; it feeds the suggestion ranking.

### Tokeniser: `spell_checker.c`

A single pass over the bytes classifies each character as a letter, digit, apostrophe, separator or non-ASCII letter.

- A word is a run of letters. An apostrophe inside a word stays (`don't`, including the curly `’`).
- Tokens containing digits, non-ASCII letters, web addresses or e-mail addresses are skipped, not flagged.
- Matching is case-insensitive; suggestions copy the capitalisation of the typed word.
- Contractions and possessives are accepted when the base word exists.

### Levenshtein distance: `suggestion.c`

The minimum number of single-character insertions, deletions and substitutions needed to turn word *a* into word *b*,
computed with dynamic programming:

```
D[i][0] = i            D[0][j] = j
D[i][j] = min( D[i-1][j]   + 1,                         (delete)
               D[i][j-1]   + 1,                         (insert)
               D[i-1][j-1] + (a[i] == b[j] ? 0 : 1) )   (substitute or match)
```

`kitten → sitting` is **3** (k→s, e→i, insert g). Time is O(|a|·|b|); `levenshtein()` keeps only two rows, so space is O(|b|).
`levenshtein_matrix()` keeps the whole table for the website's explorer.

### Finding and ranking suggestions

Comparing a typo with every word must be fast, so each candidate passes cheap filters first:

1. **Length filter.** Skip words whose length differs by more than the allowed distance.
2. **Letter-set filter.** Every letter one word has and the other lacks costs at least one edit, so a 26-bit letter mask per word, compared with bit operations, rejects hopeless candidates immediately.
3. **Bounded Levenshtein.** The DP stops as soon as every value in a row exceeds the limit.

The allowed distance grows with word length (1 for up to 4 letters, 2 for up to 8, 3 for longer) and widens by one if
nothing is found. Survivors are scored (lower is better) and the best five are kept in a small sorted array:

```
score = 4 × distance
      + 1.5 if the first letter differs     + 0.5 if the last letter differs
      − 0.3 if the length is the same
      + 0.25 × log2(rank)                   (rare words are penalised)
```

Two refinements: swapping neighbouring letters counts as one edit (the Damerau extension), and a missing apostrophe
(`dont` → `don't`) is treated as the best match.

### Performance and limits

- Short sentences are checked in a few milliseconds; a 6,000-word document with about 10 % typos took roughly half a second in testing.
- Each distinct misspelling is searched once per request (small cache). On extremely large inputs the engine stops
  searching for suggestions after 4 seconds; errors are still reported and the page says so.
- Request bodies are limited to 4 MB (HTTP 413 above that). Empty text, invalid UTF-8, extremely long "words",
  malformed requests, path traversal and unsupported methods all produce a clear JSON error.

### C concepts demonstrated

| Concept | Where |
|---|---|
| File handling | `dict_load()` (`fopen`, `fgets`), `dict_add()` appends to `user_words.txt`, static file serving in `main.c` |
| Arrays | DP rows in `levenshtein()`, suggestion array, cache table |
| Structures | `WordEntry`, `Dictionary`, `Misspelling`, `CheckResult`, `Suggestion`, `Request` |
| Pointers and dynamic memory | `malloc` / `realloc` / `free`, pointer walking in the tokeniser, `const char *` into the dictionary |
| Modules | Four `.c` files with headers; the shared dictionary in `main.c` is the only global state |
| Algorithms | Hashing, Levenshtein dynamic programming, top-N insertion sort, text scanning |
| Strings | Normalisation, case conversion, UTF-8 classification, JSON escaping |

---

## Frontend and design

The site is a single static page with no build step and no frameworks.

- **Design language: liquid glass.** Translucent, blurred panes (`backdrop-filter`) with bright specular edges
  float over softly moving colour. Browsers without `backdrop-filter` get solid panels, and
  `prefers-reduced-motion` and `prefers-contrast` are respected.
- **Themes.** Three modes, switched by one header button that cycles **Auto** (default) → **Light** → **Dark** → Auto. Auto follows `prefers-color-scheme` and updates live when the device switches.
  The light theme is a full re-skin driven by `html[data-theme="light"]`. An explicit choice is stored in `localStorage` (Auto stores nothing)
  and the theme is applied by a tiny inline script before first paint, so there is no flash.
- **Responsive layout.** Type and spacing scale fluidly with `clamp()`.

  | Screen | Behaviour |
  |---|---|
  | Desktop, 861 px and wider | The menu is a floating glass bar; Input and Output sit side by side; feature cards use three columns from 1061 px and two columns below that |
  | Tablet, 641 to 860 px | The menu collapses into a glass dropdown; feature cards use two columns; Input and Output sit side by side from 820 px and stack below that |
  | Phone, 640 px and narrower | Single column, full-width buttons, lighter blur, larger touch targets |

- **Engine bridge.** `js/engine.js` is the only file that talks to the C engine, in either server or WebAssembly mode.

Edit `web/css/style.css` (design tokens are at the top of the file and in the theme blocks near the end) and
reload; there is nothing to compile for the frontend.

---

## Project structure

```
spellchecked/
├── main.c                 HTTP server (sockets), routing, command line
├── spell_checker.c/.h     tokeniser, error detection, correction, JSON output
├── suggestion.c/.h        Levenshtein distance and suggestion ranking
├── dictionary.c/.h        file loading, struct array, hash table, user words
├── dictionary.txt         85,000+ words, one per line, most common first
├── wasm_api.c             entry points for the WebAssembly build
├── Makefile               Linux / macOS build
├── build.bat              Windows build
├── build-wasm.sh          rebuilds web/engine.wasm
└── web/                   the complete static website
    ├── index.html
    ├── css/style.css      styles: dark and light themes, glass effects, responsive rules
    ├── js/app.js          user interface only
    ├── js/engine.js       connects the page to the C engine (server or WebAssembly)
    ├── js/theme.js        Auto / Light / Dark theme button
    ├── engine.wasm        the C engine compiled to WebAssembly
    ├── dictionary.txt     copy of ../dictionary.txt for the WebAssembly build
    └── favicon.svg
```

Created at run time: `user_words.txt` (words saved with "Add to dictionary" in server mode; git-ignored).

---

## The dictionary

`dictionary.txt` contains one lower-case word per line, ordered from most to least common; lines beginning with `#` are comments.

- To add words for everyone, add lines to `dictionary.txt` and restart. If you use the WebAssembly build, also run `./build-wasm.sh` (or copy the file to `web/dictionary.txt`).
- To add a word from the website, click a highlighted word and choose **Add to dictionary**. In server mode it is saved to `user_words.txt` (delete the file to reset); in WebAssembly mode it is saved in the browser.
- Any word list in the same format can be used with `--dict`.

---

## Deployment

### Static hosting on Vercel

Vercel hosts static files, not the `./spellcheck` server, so the site uses the WebAssembly build of the same C code.
No build step is needed.

1. Push the repository to GitHub. Make sure `web/engine.wasm` and `web/dictionary.txt` are included.
2. In Vercel choose **Add New → Project**, import the GitHub repository and set **Framework Preset** to **Other**.
3. Point Vercel at the site folder, either way works:
   - set **Root Directory** to `web` and leave the build command empty, or
   - keep the root and set **Output Directory** to `web`, with the build command empty.
4. Deploy. Every push to the main branch redeploys automatically.

### Rebuilding the WebAssembly engine

Only needed after changing a `.c` file:

```bash
pip install ziglang     # or use any clang with a wasm32-wasi target
./build-wasm.sh         # writes web/engine.wasm and copies dictionary.txt into web/
```

### Testing the static site locally

```bash
cd web && python3 -m http.server 8000
```

Open <http://localhost:8000>. The status pill should read *C engine · WebAssembly*.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Red banner "The C engine couldn't be loaded" | Start `./spellcheck` and open `http://localhost:8080`, or serve the `web/` folder over HTTP. Do not open `index.html` by double-clicking it. |
| "Cannot open dictionary file" | Run the program from the folder that contains `dictionary.txt`, or pass `--dict`. |
| "Could not use port 8080" | Another program is using it; start with `./spellcheck --port 8081`. |
| `gcc: command not found` on Windows | Install MSYS2 or MinGW-w64 and add its `bin` folder to `PATH`. |
| A correct name is underlined | Click it and choose **Add to dictionary**. |
| Theme choice is forgotten | The browser is blocking `localStorage` (for example private mode); the switch still works for the current visit. |

---

## Roadmap

- BK-tree or SymSpell index for faster suggestions on very large dictionaries.
- Bigram frequencies to choose suggestions by sentence context.
- Simple grammar checks (repeated words, a/an).

---

## Acknowledgements

The dictionary was built from the open `word-list` English word list (MIT licence), ordered by word frequency
from `wordfreq`, plus a small supplement of contractions, technical terms, months, countries and common names.
