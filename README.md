# SpellCheck — a spell checker with its engine written in C

A web-based spell checker.
Paste text → the **C engine** finds the mistakes, ranks up to five suggestions with
**Levenshtein distance**, and the browser shows the result. No login, no paid API, no internet needed
(the page only *optionally* loads the Inter font from Google; it falls back to system fonts offline).

```
Write Better. Spell Smarter.
```

---

## 1. Quick start

You need a C compiler (`gcc` or `clang`). Nothing else.

### Linux / macOS

```bash
cd spellcheck
make            # builds ./spellcheck
./spellcheck    # starts the website
```

Open **http://localhost:8080** in your browser.

### Windows (MinGW-w64 / MSYS2)

```bat
cd spellcheck
build.bat       :: builds spellcheck.exe
spellcheck.exe
```

Open **http://localhost:8080**.
(No `make` needed. The one-line manual build is
`gcc -O2 -std=gnu11 -o spellcheck.exe main.c spell_checker.c dictionary.c suggestion.c -lws2_32`.)

### Manual build on Linux/macOS (without make)

```bash
gcc -O2 -std=c11 -D_POSIX_C_SOURCE=200809L -o spellcheck main.c spell_checker.c dictionary.c suggestion.c -pthread
```

> Always start the program **from the project folder** (the one that contains `dictionary.txt` and `web/`).

### Useful options

| Command | What it does |
|---|---|
| `./spellcheck --port 9000` | use another port |
| `./spellcheck --host 0.0.0.0` | let other devices on your Wi-Fi open the site (default is this computer only) |
| `./spellcheck --check "Teh quick brown fox"` | spell-check from the terminal and print JSON (`-` reads stdin) |
| `./spellcheck --distance kitten sitting` | print the Levenshtein table for two words |
| `./spellcheck --help` | all options |

The `--check` and `--distance` modes are handy for a live demonstration of "the C code really does this".

---

## 2. Project structure

```
spellcheck/
├── main.c             HTTP server (sockets), routing, command line
├── spell_checker.c/h  tokenizer, error detection, correction, JSON output
├── suggestion.c/h     Levenshtein distance + suggestion ranking
├── dictionary.c/h     file loading, array of structs, hash table, user words
├── dictionary.txt     85,000+ words, one per line, most common first
├── wasm_api.c         entry points for the WebAssembly build
├── Makefile           Linux / macOS build
├── build.bat          Windows build
├── build-wasm.sh      rebuilds web/engine.wasm (only needed if you change the C code)
├── netlify.toml       Netlify settings (publish the "web" folder)
└── web/               frontend = the complete static website
    ├── index.html
    ├── css/style.css
    ├── js/app.js      user interface only
    ├── js/engine.js   connects the page to the C engine (server or WebAssembly)
    ├── engine.wasm    the C engine compiled to WebAssembly
    └── dictionary.txt copy of ../dictionary.txt for the WebAssembly build
```

Created at run time: `user_words.txt` (words you chose "Add to dictionary" for).

---

## 3. Architecture

```
 Browser (HTML/CSS/JS)  ──HTTP──▶  main.c  ──function calls──▶  spell_checker.c
   draws the UI                  tiny web server                  ├─ dictionary.c  (hash table)
   sends text, shows JSON        serves /web files                └─ suggestion.c  (Levenshtein)
                                 answers /api/...                         │
                                                                   dictionary.txt (fopen/fgets)
```

* The same C program is the **web server** and the **spell-checking engine**.
  It serves the files in `web/` and answers a few `/api/` routes.
* JavaScript contains **no dictionary and no spelling logic**. It sends text with
  `fetch('/api/check')` and renders the JSON the C engine returns.
* Each connection runs in its own thread; one mutex protects the shared dictionary.

### API (all handled in `main.c`)

| Route | Body / query | Answer |
|---|---|---|
| `POST /api/check` | the text (UTF-8) | stats, error positions, suggestions, corrected text |
| `POST /api/add?persist=0\|1` | a word | adds it for this session (`0`, "Ignore") or permanently (`1`, "Add to dictionary") |
| `GET /api/distance?a=..&b=..` | two words | Levenshtein table + optimal path (used by the "How it works" demo) |
| `GET /api/info` | – | engine version, number of dictionary words |

Response of `/api/check` (shortened):

```json
{"ok":true,
 "stats":{"words":33,"correct":24,"errors":9,"accuracy":72.7,"ms":1.2,"skipped":0},
 "segments":[{"pre":"","word":"Writng","sug":["Writing","Wring","Wrong","Waiting","Writer"]}],
 "tail":"…","corrected":"Writing with confidence …"}
```

The text is split around the errors (`pre` + `word` … `tail`), so the browser can rebuild it
exactly, whatever characters it contains.

---

## 4. Algorithms (how it works)

### 4.1 Dictionary loading and lookup — `dictionary.c`

* `dict_load()` reads `dictionary.txt` with `fopen` / `fgets`, cleans each line (lower-case,
  letters and apostrophes only) and stores it in a growing **array of `WordEntry` structures**
  (`word`, `len`, `rank`, letter `mask`). Memory is managed with `malloc` / `realloc` / `free`.
* A **hash table** (open addressing, linear probing, FNV-1a hash, load ≤ 50 %) stores the *index* of each
  word. `dict_contains()` therefore needs ~1 probe on average instead of scanning 85,000 lines:
  **O(1) average** instead of O(n).
* `rank` is the line number, so words near the top of the file are the most common ones.
  It is used when ranking suggestions.

### 4.2 Tokenisation — `spell_checker.c`

One pass over the bytes. A character is classified as letter, digit, apostrophe, separator or non-ASCII letter.

* A word is a run of letters; an apostrophe *inside* a word stays (`don't`, also the curly `’`).
* Tokens containing digits (`3rd`), non-ASCII letters (`café`), web addresses and e-mail addresses are skipped, not flagged.
* Matching is case-insensitive: the token is lower-cased before the lookup.
* Contractions and possessives: `it's`, `John's`, `they'll` are accepted when the base word exists.
* Suggestions copy the capitalisation of the typed word (`teh → the`, `Teh → The`, `TEH → THE`).

### 4.3 Levenshtein distance — `suggestion.c`

The minimum number of single-character **insertions, deletions and substitutions** that turn word *a* into word *b*.
Dynamic programming, `D[i][j]` = distance between the first *i* letters of *a* and the first *j* letters of *b*:

```
D[i][0] = i          D[0][j] = j
D[i][j] = min( D[i-1][j]   + 1,                       (delete)
               D[i][j-1]   + 1,                       (insert)
               D[i-1][j-1] + (a[i] == b[j] ? 0 : 1) ) (substitute / match)
```

Example `kitten → sitting` = **3** (k→s, e→i, insert g). Open the *How It Works* page and
try any two words — the table you see is produced by `levenshtein_matrix()` in C.

Complexity is O(|a|·|b|). Only two rows are kept in memory (`levenshtein()`), so the space is O(|b|).

### 4.4 Finding and ranking suggestions — `suggest_words()`

Comparing a typo with all 85,000 words must be fast, so each word passes cheap filters first:

1. **Length filter** – if the lengths differ by more than the allowed distance, skip.
2. **Letter-set filter** – every letter one word has and the other lacks costs at least one edit
   (a 26-bit mask per word, compared with bit operations).
3. **Bounded Levenshtein** – the DP stops as soon as every value in a row exceeds the limit.

The allowed distance grows with the word length (1 for ≤ 4 letters, 2 for ≤ 8, 3 for longer) and is widened by one if nothing was found.
Survivors get a score (smaller is better) and the best five are kept in a small sorted array:

```
score = 4 × distance
      + 1.5 if first letter differs   + 0.5 if last letter differs
      − 0.3 if same length
      + 0.25 × log2(rank)            ← rare words are penalised
```

Two practical refinements: swapping two neighbouring letters (`teh`, `recieve`) counts as **1** edit
(the Damerau extension), and a missing apostrophe (`dont → don't`) is treated as the best match.

### 4.5 Performance and safety

* A 1.5 MB document (200,000 words) is checked in about 4 seconds; 6,000 words take about half a second.
* Each *distinct* misspelling is searched only once per request (small cache); on gigantic inputs the engine stops
  searching for suggestions after 4 s (errors are still reported, and the page says so).
* Limits and checks: empty or whitespace-only text, invalid UTF-8, 5,000-letter "words", malformed HTTP,
  bodies over 4 MB (HTTP 413), path traversal in static file requests, unsupported methods — all return a clear JSON error and never crash the server.

---

## 5. C concepts used (checklist)

| Concept | Where |
|---|---|
| File handling | `dict_load()` (`fopen`, `fgets`), `dict_add()` appends to `user_words.txt`, static file serving in `main.c` |
| Arrays | DP rows in `levenshtein()`, suggestion array, cache table |
| Structures | `WordEntry`, `Dictionary`, `Misspelling`, `CheckResult`, `Suggestion`, `Request` |
| Pointers / dynamic memory | `malloc`/`realloc`/`free` for words and results, pointer walking in the tokenizer, `const char *` into the dictionary |
| Functions & modules | four `.c` files with headers, no global state except the shared dictionary in `main.c` |
| Algorithms | hashing, Levenshtein DP, insertion-sort top-N, text scanning |
| Strings | normalisation, case conversion, UTF-8 classification, JSON escaping |

---

## 6. The dictionary

`dictionary.txt` has one lowercase word per line; lines beginning with `#` are comments.
Words are ordered from most to least common. It was built from the open `word-list` English word list (MIT licence)
ordered by word frequency from `wordfreq`, plus a small supplement of contractions, technical terms, months, countries and common names.

* To add words **permanently** for everyone: add lines to `dictionary.txt` and restart.
* To add words from the website: click a highlighted word → *Add to dictionary* (saved in `user_words.txt`).
  Delete that file to reset.
* The spell checker accepts any word list in the same format (`--dict other.txt`).

---

## 7. Using the website

1. Type or paste text into **Input**, then **Check Spelling** (or `Ctrl`+`Enter`).
2. Mistakes are underlined. **Click** a highlighted word to see its suggestions; click a suggestion to replace it.
   The side panel lists every issue with the same one-click suggestions, plus **Ignore** and **Add to dictionary**.
3. **Fix all** applies the best suggestion everywhere. `Ctrl`+`Z` undoes any change.
4. The dashboard shows words checked, mistakes, correct words, accuracy and corrections made, the original text with
   highlights, and the corrected version (copy / download / apply).
5. After the first check the text is re-checked automatically while you type.

---

## 8. Troubleshooting

| Problem | Fix |
|---|---|
| Red banner "The C engine isn't reachable" | Start `./spellcheck` and open `http://localhost:8080` (do **not** open `index.html` by double-click) |
| "Cannot open dictionary file" | Run the program from the folder that contains `dictionary.txt` |
| "Could not use port 8080" | Another program uses it: `./spellcheck --port 8081` |
| `gcc: command not found` (Windows) | Install MSYS2 or MinGW-w64 and add its `bin` folder to `PATH` |
| A correct name is underlined | Click it → **Add to dictionary** |

---

## 9. Publishing on Netlify (via GitHub)

Netlify can only host static files, so it cannot run the `./spellcheck` server. Instead the **same C code is compiled to
WebAssembly** (`web/engine.wasm`, 43 KB) and runs inside the visitor's browser. `engine.js` first tries the C server
(`/api/info`); if there is none it loads `engine.wasm` and `dictionary.txt`. The pill in the editor header shows
*C engine · WebAssembly* when that happens.

1. **Create a GitHub repository** (github.com → New repository) and upload the project files
   (drag the contents of the `spellcheck` folder onto the repo page, or use `git add . && git commit && git push`).
   Make sure `web/engine.wasm` and `web/dictionary.txt` are included.
2. On **netlify.com** choose **Add new site → Import an existing project → GitHub** and select the repository.
3. Settings: **Build command: leave empty**, **Publish directory: `web`** (already set in `netlify.toml`). Click **Deploy**.
4. Open the `*.netlify.app` link. Every `git push` redeploys automatically.

Notes
* "Add to dictionary" is saved in the visitor's browser (localStorage) in this mode; "Ignore" lasts until the page is reloaded.
* If you change any `.c` file, rebuild the WebAssembly file and push again:
  `pip install ziglang` then `./build-wasm.sh` (the script contains the exact command; any clang with a `wasm32-wasi` target works).
* Test the static version locally without the C server: `cd web && python3 -m http.server 8000` → http://localhost:8000.

---

## 10. Possible extensions

* BK-tree or SymSpell index for even faster suggestions on huge dictionaries.
* Bigram frequencies to pick suggestions by sentence context.
* Grammar rules (repeated words, a/an).
