<div align="center">

# SpellChecked

**A fast, private spell checker with its engine written in C.**

![Language: C11](https://img.shields.io/badge/C-C11-00599C?logo=c&logoColor=white)
![WebAssembly](https://img.shields.io/badge/WebAssembly-ready-654FF0?logo=webassembly&logoColor=white)
![Frontend](https://img.shields.io/badge/frontend-vanilla%20JS-F7DF1E?logo=javascript&logoColor=black)
![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Dictionary](https://img.shields.io/badge/dictionary-85%2C000%2B%20words-blue)
![Hosting](https://img.shields.io/badge/hosted%20on-Vercel-000000?logo=vercel)

</div>

SpellChecked finds misspelled words, ranks up to five suggestions for each using **Levenshtein edit distance**,
and lets you fix them in one click. All spell-checking logic is in C. The website (HTML, CSS, JavaScript) only
draws the interface and shows what the engine returns.

The same C code runs in two ways: as a small local web server, or compiled to **WebAssembly** so it runs directly
in the visitor's browser. The WebAssembly build is how the site is hosted as a static page.

- No account, no paid API, no tracking.
- Text is processed on your own machine or in your own browser tab and is never sent to a third party.
- The only optional external request is loading the Inter and JetBrains Mono fonts from Google Fonts. Without
  them the page falls back to system fonts.

## Table of contents

- [Features](#features)
- [Quick start](#quick-start)
- [Using the website](#using-the-website)
- [Architecture](#architecture)
- [HTTP API](#http-api)
- [How the engine works](#how-the-engine-works)
- [Frontend and design](#frontend-and-design)
- [Project structure](#project-structure)
- [The dictionary](#the-dictionary)
- [Deployment](#deployment)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Acknowledgements](#acknowledgements)

---

## Features

**Engine (C11)**

- 85,000+ word dictionary in a hash table, giving O(1) average lookups.
- Suggestions ranked by edit distance, letter position and word frequency (the best five are returned).
- Case-aware: `teh` becomes `the`, `Teh` becomes `The`, `TEH` becomes `THE`.
- Understands contractions and possessives (`it's`, `John's`, `they'll`). Numbers, web addresses and e-mail
  addresses are skipped instead of flagged.
- A swap of two neighbouring letters (`recieve`) counts as a single edit.
- Hardened input handling: invalid UTF-8, oversized bodies, malformed HTTP and path traversal all return a clear
  error and never crash the server.

**Website**

- **Input and Output panes.** After you press **Check Spelling**, mistakes are underlined in the Input and the
  Output shows the corrected sentence.
- **Manual checking only.** Text is checked when you press **Check Spelling**, never while you type.
- **Issues list** with one-click suggestions, **Fix all**, **Ignore** and **Add to dictionary**. Choosing a
  suggestion changes the Output only; your Input is never modified.
- **Results dashboard:** words checked, mistakes, correct words, accuracy and corrections made.
- **Levenshtein explorer** that shows the real distance table computed by the C engine.
- **Auto, Light and Dark themes** with a liquid-glass design, switched by one button in the header.
- **Responsive** layout for phones, tablets and desktops.

---

## Quick start

You need a C compiler (`gcc` or `clang`). Nothing else.

### Linux and macOS

```bash
make              # builds ./spellcheck
./spellcheck      # starts the website
```

Open <http://localhost:8080>. Without `make`:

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

```console
$ ./spellcheck --check "Teh quick brwon fox"
{"ok":true,"stats":{"words":4,"correct":2,"errors":2,"accuracy":50.0,...},
 "segments":[{"pre":"","word":"Teh","sug":["The","Ten","Tech","Tea","Ted"]}, ...],
 "corrected":"The quick brown fox"}
```

---

## Using the website

1. Type or paste text into **Input**, then press **Check Spelling**. Nothing is checked until you do.
2. Mistakes are underlined in the Input. Click a highlighted word to see its suggestions.
3. The **Output** shows the corrected sentence. Pick another suggestion for any word and the Output changes; the
   Input stays as you typed it. **Copy Sentence** copies the Output.
4. The **Issues** list appears first below the editor, followed by the results dashboard. It offers **Fix all**,
   **Ignore** and **Add to dictionary**.
5. If you edit the Input after a check, press **Check Spelling** again to update the results.
6. The header button cycles the theme: **Auto** (default, follows your device) → **Light** → **Dark** → Auto.

The status pill above the editor shows which engine is running: *C engine online* (local server) or
*C engine · WebAssembly* (static hosting).

---

## Architecture

`web/js/engine.js` picks the mode automatically. It calls `/api/info` first; if a C server answers it uses that,
otherwise it loads `engine.wasm`.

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

- **Server mode.** `main.c` is a small HTTP server built on sockets. It serves the `web/` folder and answers a few
  `/api/` routes. Each connection runs in its own thread; a mutex protects the shared dictionary.
- **WebAssembly mode.** `wasm_api.c` exposes the engine as WebAssembly exports. Words you add are kept in the
  visitor's `localStorage`; "Ignore" lasts until the page is reloaded.
- **No spelling logic in JavaScript.** The browser sends text and renders the JSON the C engine returns.

---

## HTTP API

All routes are implemented in `main.c` (server mode only).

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

The text is split around the errors (`pre` + `word` … `tail`), so the browser can rebuild it exactly whatever
characters it contains. Errors return `{"ok":false,"error":"…"}` with a matching HTTP status.

---

## How the engine works

### Dictionary (`dictionary.c`)

`dict_load()` reads `dictionary.txt`, normalises each line (lower-case; letters and apostrophes only) and stores it
in a growing array of `WordEntry` structures (`word`, `len`, `rank`, letter mask). A hash table (open addressing,
linear probing, FNV-1a, load factor at most 50 %) stores each word's index, so `dict_contains()` needs about one
probe on average. `rank` is the line number, so words near the top of the file are the most common; it feeds the
suggestion ranking.

### Tokeniser (`spell_checker.c`)

A single pass over the bytes classifies each character as a letter, digit, apostrophe, separator or non-ASCII letter.

- A word is a run of letters. An apostrophe inside a word stays (`don't`, including the curly `’`).
- Tokens containing digits, non-ASCII letters, web addresses or e-mail addresses are skipped, not flagged.
- Matching is case-insensitive; suggestions copy the capitalisation of the typed word.
- Contractions and possessives are accepted when the base word exists.

### Levenshtein distance (`suggestion.c`)

The minimum number of single-character insertions, deletions and substitutions needed to turn word *a* into word *b*,
computed with dynamic programming:

```
D[i][0] = i            D[0][j] = j
D[i][j] = min( D[i-1][j]   + 1,                         (delete)
               D[i][j-1]   + 1,                         (insert)
               D[i-1][j-1] + (a[i] == b[j] ? 0 : 1) )   (substitute or match)
```

`kitten → sitting` is **3** (k→s, e→i, insert g). Time is O(|a|·|b|); `levenshtein()` keeps only two rows, so
space is O(|b|). `levenshtein_matrix()` keeps the whole table for the website's explorer.

### Finding and ranking suggestions

Each candidate passes cheap filters before the full computation:

1. **Length filter.** Skip words whose length differs by more than the allowed distance.
2. **Letter-set filter.** Every letter one word has and the other lacks costs at least one edit, so a 26-bit letter
   mask per word, compared with bit operations, rejects hopeless candidates immediately.
3. **Bounded Levenshtein.** The DP stops as soon as every value in a row exceeds the limit.

The allowed distance grows with word length (1 for up to 4 letters, 2 for up to 8, 3 for longer) and widens by one if
nothing is found. Survivors are scored (lower is better) and the best five are kept in a small sorted array:

```
score = 4 × distance
      + 1.5 if the first letter differs     + 0.5 if the last letter differs
      − 0.3 if the length is the same
      + 0.25 × log2(rank)                   (rare words are penalised)
```

Swapping neighbouring letters counts as one edit (the Damerau extension), and a missing apostrophe
(`dont` → `don't`) is treated as the best match.

### Performance and limits

- Short sentences are checked in a few milliseconds; a 6,000-word document with about 10 % typos took roughly half
  a second in testing.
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

A single static page with no build step and no frameworks.

- **Liquid glass.** Translucent, blurred panes (`backdrop-filter`) with bright edges float over softly moving colour.
  A fine 56 px grid runs behind the page and continues inside the glass boxes. Browsers without `backdrop-filter`
  get solid panels, and `prefers-reduced-motion` and `prefers-contrast` are respected.
- **Themes.** One header button cycles **Auto** (default) → **Light** → **Dark**. Auto follows
  `prefers-color-scheme` and updates live when the device switches. Light and Dark are stored in `localStorage`
  (Auto stores nothing), and an inline script applies the theme before first paint, so there is no flash.
- **Pointer effects.** On devices with a mouse, a soft light follows the cursor over glass panes.
- **Responsive layout.** Type and spacing scale fluidly with `clamp()`.

  | Screen | Behaviour |
  |---|---|
  | Desktop, 861 px and wider | Floating glass menu bar; Input and Output side by side; feature cards in three columns from 1061 px, two below that |
  | Tablet, 641 to 860 px | Menu collapses into a glass dropdown; feature cards in two columns; Input and Output side by side from 820 px, stacked below that |
  | Phone, 640 px and narrower | Single column, full-width buttons, lighter blur, larger touch targets |

- **Engine bridge.** `js/engine.js` is the only file that talks to the C engine, in either server or WebAssembly mode.

Edit `web/css/style.css` and reload; there is nothing to compile for the frontend.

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
    ├── css/style.css      dark and light themes, glass effects, responsive rules
    ├── js/app.js          user interface and the theme button
    ├── js/engine.js       connects the page to the C engine (server or WebAssembly)
    ├── engine.wasm        the C engine compiled to WebAssembly
    ├── dictionary.txt     copy of ../dictionary.txt for the WebAssembly build
    └── favicon.svg
```

Created at run time: `user_words.txt` (words saved with "Add to dictionary" in server mode; git-ignored).

---

## The dictionary

`dictionary.txt` holds one lower-case word per line, from most to least common. Lines beginning with `#` are comments.

- **Add words for everyone:** add lines to `dictionary.txt` and restart. For the WebAssembly build, also run
  `./build-wasm.sh` (or copy the file to `web/dictionary.txt`).
- **Add a word from the website:** click a highlighted word and choose **Add to dictionary**. In server mode it is
  saved to `user_words.txt` (delete the file to reset); in WebAssembly mode it is saved in the browser.
- **Use another word list:** any file in the same format works with `--dict`.

---

## Deployment

### Static hosting on Vercel

Vercel hosts static files, not the `./spellcheck` server, so the site uses the WebAssembly build of the same C code.
No build step is needed.

1. Push the repository to GitHub. Make sure `web/engine.wasm` and `web/dictionary.txt` are included.
2. In Vercel choose **Add New → Project**, import the repository and set **Framework Preset** to **Other**.
3. Point Vercel at the site folder, either way:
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
| Theme choice is forgotten | The browser is blocking `localStorage` (for example private mode); the button still works for the current visit. |

---

## Roadmap

- BK-tree or SymSpell index for faster suggestions on very large dictionaries.
- Bigram frequencies to choose suggestions by sentence context.
- Simple grammar checks (repeated words, a/an).

---

## Contributing

Issues and pull requests are welcome. Please:

1. Keep the engine in plain C11 with no external libraries, and the frontend free of frameworks and build steps.
2. Check that the C code compiles without warnings (`make`).
3. If you change a `.c` file, rebuild `web/engine.wasm` with `./build-wasm.sh` and include it in the same commit.
4. Describe what you changed and how you tested it.

---

## Acknowledgements

The dictionary was built from the open `word-list` English word list (MIT licence), ordered by word frequency from
`wordfreq`, plus a small supplement of contractions, technical terms, months, countries and common names.

## Tests

The engine tests run the real C engine (compiled to `web/engine.wasm`) in Node, with no extra packages:

```
node --test tests/engine.test.mjs
```
