/*
 * spell_checker.c
 * ---------------
 * 1. Tokenise the text into words (handles punctuation, apostrophes,
 *    numbers, URLs, e-mail addresses and UTF-8 text).
 * 2. Look every word up in the dictionary (case-insensitive).
 * 3. For unknown words, ask suggestion.c for the five nearest words.
 * 4. Produce the corrected text and the JSON sent to the browser.
 */
#include "spell_checker.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define LONGEST_REAL_WORD 45   /* "pneumonoultramicroscopic..." is 45 letters */

/* ======================================================================= *
 *  Small growable string buffer (used to build JSON)
 * ======================================================================= */
typedef struct {
    char  *data;
    size_t len, cap;
} StrBuf;

static int sb_reserve(StrBuf *b, size_t extra)
{
    if (b->len + extra + 1 <= b->cap)
        return 0;
    size_t ncap = b->cap ? b->cap : 1024;
    while (ncap < b->len + extra + 1)
        ncap *= 2;
    char *nd = (char *)realloc(b->data, ncap);
    if (!nd)
        return -1;
    b->data = nd;
    b->cap = ncap;
    return 0;
}

static void sb_add_n(StrBuf *b, const char *s, size_t n)
{
    if (sb_reserve(b, n) != 0)
        return;
    memcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = '\0';
}

static void sb_add(StrBuf *b, const char *s) { sb_add_n(b, s, strlen(s)); }

static void sb_printf_int(StrBuf *b, long v)
{
    char tmp[32];
    snprintf(tmp, sizeof tmp, "%ld", v);
    sb_add(b, tmp);
}

/* Appends s as a JSON string literal (with quotes). */
static void sb_add_json_string(StrBuf *b, const char *s, size_t n)
{
    sb_add(b, "\"");
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
        case '"':  sb_add(b, "\\\""); break;
        case '\\': sb_add(b, "\\\\"); break;
        case '\n': sb_add(b, "\\n");  break;
        case '\r': sb_add(b, "\\r");  break;
        case '\t': sb_add(b, "\\t");  break;
        default:
            if (c < 0x20) {
                char esc[8];
                snprintf(esc, sizeof esc, "\\u%04x", c);
                sb_add(b, esc);
            } else {
                sb_add_n(b, (const char *)&c, 1);
            }
        }
    }
    sb_add(b, "\"");
}

/* ======================================================================= *
 *  Tokeniser
 * ======================================================================= */
enum { C_SEP, C_LETTER, C_DIGIT, C_APOS, C_FOREIGN };

/* Classifies the character that starts at p (UTF-8 aware) and stores its
 * length in bytes in *adv. */
static int classify(const unsigned char *p, size_t left, int *adv)
{
    unsigned char c = p[0];
    *adv = 1;

    if (c < 0x80) {
        if (isalpha(c))  return C_LETTER;
        if (isdigit(c))  return C_DIGIT;
        if (c == '\'')   return C_APOS;
        return C_SEP;
    }
    /* typographic punctuation: U+2000..U+203F is  E2 80 xx / E2 81 xx */
    if (c == 0xE2 && left >= 3 && (p[1] == 0x80 || p[1] == 0x81)) {
        *adv = 3;
        if (p[1] == 0x80 && (p[2] == 0x98 || p[2] == 0x99))
            return C_APOS;               /* curly ' and ' */
        return C_SEP;                    /* dashes, curly quotes, ellipsis */
    }
    if (c == 0xC2 && left >= 2 && p[1] == 0xA0) {   /* non-breaking space */
        *adv = 2;
        return C_SEP;
    }
    if (c >= 0xF0) {                     /* 4-byte sequences: emoji etc.   */
        *adv = (left >= 4) ? 4 : (int)left;
        return C_SEP;
    }
    if (c >= 0xE0 && left >= 3) { *adv = 3; return C_FOREIGN; }
    if (c >= 0xC2 && left >= 2) { *adv = 2; return C_FOREIGN; }
    return C_SEP;                        /* stray continuation byte */
}

static int is_ascii_space(char c)
{
    return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

/* Does the blank-separated chunk look like a web address or e-mail? */
static int chunk_is_url_or_email(const char *s, size_t n)
{
    if (n >= 4 && tolower((unsigned char)s[0]) == 'w' &&
        tolower((unsigned char)s[1]) == 'w' &&
        tolower((unsigned char)s[2]) == 'w' && s[3] == '.')
        return 1;
    for (size_t i = 0; i < n; i++) {
        if (s[i] == '@')
            return 1;
        if (s[i] == ':' && i + 2 < n && s[i + 1] == '/' && s[i + 2] == '/')
            return 1;
    }
    return 0;
}

/* ---------- dictionary test for one word -------------------------------- */

static int ends_with(const char *w, size_t lw, const char *suffix)
{
    size_t ls = strlen(suffix);
    return lw > ls && strcmp(w + lw - ls, suffix) == 0;
}

/* Is the (lower-case) word acceptable?  Handles contractions & possessives. */
static int word_is_correct(const Dictionary *d, const char *w)
{
    if (dict_contains(d, w))
        return 1;

    size_t lw = strlen(w);
    static const char *suffixes[] = { "'s", "'ll", "'re", "'ve", "'d", "'m", NULL };
    char base[MAX_WORD_LEN];

    for (int i = 0; suffixes[i]; i++) {
        if (ends_with(w, lw, suffixes[i])) {
            size_t bl = lw - strlen(suffixes[i]);
            memcpy(base, w, bl);
            base[bl] = '\0';
            if (dict_contains(d, base))
                return 1;
        }
    }
    return 0;
}

/* ---------- result handling --------------------------------------------- */

static Misspelling *result_push(CheckResult *r)
{
    if (r->count == r->capacity) {
        size_t ncap = r->capacity ? r->capacity * 2 : 64;
        Misspelling *ni = (Misspelling *)realloc(r->items, ncap * sizeof *ni);
        if (!ni)
            return NULL;
        r->items = ni;
        r->capacity = ncap;
    }
    Misspelling *m = &r->items[r->count++];
    memset(m, 0, sizeof *m);
    return m;
}

void result_free(CheckResult *res)
{
    free(res->items);
    memset(res, 0, sizeof *res);
}

/* Copy `sug` into dst using the capitalisation style of the typed word. */
static void apply_case(const char *typed, size_t typed_len,
                       const char *sug, char *dst)
{
    int upper = 0, lower = 0;
    for (size_t i = 0; i < typed_len; i++) {
        unsigned char c = (unsigned char)typed[i];
        if (isupper(c)) upper++;
        else if (islower(c)) lower++;
    }
    size_t n = strlen(sug);
    memcpy(dst, sug, n + 1);

    if (upper > 1 && lower == 0) {                       /* TEH -> THE  */
        for (size_t i = 0; i < n; i++)
            dst[i] = (char)toupper((unsigned char)dst[i]);
    } else if (isupper((unsigned char)typed[0])) {       /* Teh -> The  */
        dst[0] = (char)toupper((unsigned char)dst[0]);
    }
}

/* ======================================================================= *
 *  Suggestion cache
 *  Typing the same mistake many times is common; the nearest-word search
 *  is the slowest part, so each distinct mistake is only searched once.
 * ======================================================================= */
#define CACHE_SLOTS 4096                 /* power of two */
#define SUGGEST_BUDGET_SECONDS 4.0       /* stop searching on gigantic inputs */

typedef struct {
    int  used;
    int  nsug;
    char key[MAX_WORD_LEN];
    char sug[MAX_SUGGESTIONS][MAX_WORD_LEN];   /* lower-case */
} CacheSlot;

static size_t cache_hash(const char *s)
{
    size_t h = 2166136261u;
    while (*s) { h ^= (unsigned char)*s++; h *= 16777619u; }
    return h & (CACHE_SLOTS - 1);
}

/* ======================================================================= *
 *  check_text
 * ======================================================================= */
int check_text(const Dictionary *d, const char *text, size_t len, CheckResult *res)
{
    memset(res, 0, sizeof *res);
    const unsigned char *s = (const unsigned char *)text;

    CacheSlot *cache = (CacheSlot *)calloc(CACHE_SLOTS, sizeof *cache);
    int cache_used = 0;
    clock_t started = clock();
    int out_of_time = 0;

    size_t i = 0;
    size_t chunk_end = 0;      /* end of the blank-separated chunk we are in */
    size_t prev_chunk_end = 0;
    int    chunk_skip = 0;

    while (i < len) {
        int adv;
        int cls = classify(s + i, len - i, &adv);
        if (cls == C_SEP || cls == C_APOS) {   /* a lone apostrophe is punctuation */
            i += (size_t)adv;
            continue;
        }

        /* ---- a token starts here: find where it ends ---- */
        size_t start = i;
        int has_digit = 0, has_foreign = 0, prev_letter = 0;

        while (i < len) {
            cls = classify(s + i, len - i, &adv);
            if (cls == C_LETTER || cls == C_DIGIT || cls == C_FOREIGN) {
                if (cls == C_DIGIT)   has_digit = 1;
                if (cls == C_FOREIGN) has_foreign = 1;
                prev_letter = (cls == C_LETTER);
                i += (size_t)adv;
            } else if (cls == C_APOS && prev_letter && i + (size_t)adv < len) {
                int adv2;
                if (classify(s + i + adv, len - i - (size_t)adv, &adv2) == C_LETTER) {
                    i += (size_t)adv;          /* apostrophe inside a word */
                    prev_letter = 0;
                } else break;
            } else break;
        }
        size_t end = i;

        /* ---- URLs and e-mail addresses are not words ---- */
        if (start >= chunk_end) {
            size_t cb = start;
            while (cb > prev_chunk_end && !is_ascii_space(text[cb - 1]))
                cb--;
            size_t ce = start;
            while (ce < len && !is_ascii_space(text[ce]))
                ce++;
            chunk_skip = chunk_is_url_or_email(text + cb, ce - cb);
            prev_chunk_end = chunk_end = ce;
        }
        if (chunk_skip || has_digit || has_foreign)
            continue;                          /* cannot be verified: skip */

        /* ---- normalise: lower-case ASCII, curly apostrophe -> ' ---- */
        char low[MAX_WORD_LEN];
        size_t ln = 0;
        int too_long = 0;
        for (size_t k = start; k < end; ) {
            int a;
            int c = classify(s + k, end - k, &a);
            char ch = (c == C_APOS) ? '\'' : (char)tolower(s[k]);
            if (ln + 1 >= sizeof low) { too_long = 1; break; }
            low[ln++] = ch;
            k += (size_t)a;
        }
        low[ln] = '\0';

        res->total_words++;
        if (!too_long && ln <= LONGEST_REAL_WORD && word_is_correct(d, low)) {
            res->correct_words++;
            continue;
        }

        /* ---- misspelling ---- */
        Misspelling *m = result_push(res);
        if (!m) {
            result_free(res);
            free(cache);
            return -1;
        }
        m->start = start;
        m->end = end;
        res->errors++;

        if (!too_long && ln <= LONGEST_REAL_WORD) {
            CacheSlot *slot = NULL;
            if (cache) {                           /* look for a cached answer */
                size_t h = cache_hash(low);
                for (int probe = 0; probe < CACHE_SLOTS; probe++) {
                    CacheSlot *c = &cache[(h + (size_t)probe) & (CACHE_SLOTS - 1)];
                    if (!c->used) { if (cache_used < CACHE_SLOTS / 2) slot = c; break; }
                    if (strcmp(c->key, low) == 0) { slot = c; break; }
                }
            }
            if (slot && slot->used) {
                m->nsug = slot->nsug;
                for (int k = 0; k < slot->nsug; k++)
                    apply_case(text + start, end - start, slot->sug[k], m->sug[k]);
            } else if (out_of_time) {
                res->suggestions_skipped++;
            } else {
                Suggestion sg[MAX_SUGGESTIONS];
                int n = suggest_words(d, low, sg, MAX_SUGGESTIONS);
                for (int k = 0; k < n; k++)
                    apply_case(text + start, end - start, sg[k].word, m->sug[k]);
                m->nsug = n;
                if (slot) {                        /* remember it */
                    slot->used = 1;
                    slot->nsug = n;
                    memcpy(slot->key, low, ln + 1);
                    for (int k = 0; k < n; k++)
                        memcpy(slot->sug[k], sg[k].word, strlen(sg[k].word) + 1);
                    cache_used++;
                }
                if ((double)(clock() - started) / CLOCKS_PER_SEC > SUGGEST_BUDGET_SECONDS)
                    out_of_time = 1;
            }
        }
    }
    free(cache);

    res->accuracy = res->total_words
        ? (100.0 * res->correct_words) / res->total_words
        : 100.0;
    return 0;
}

/* ======================================================================= *
 *  Corrected text
 * ======================================================================= */
char *build_corrected_text(const char *text, size_t len, const CheckResult *res)
{
    StrBuf b = { 0 };
    size_t pos = 0;

    if (sb_reserve(&b, len) != 0)
        return NULL;
    b.data[0] = '\0';

    for (size_t i = 0; i < res->count; i++) {
        const Misspelling *m = &res->items[i];
        sb_add_n(&b, text + pos, m->start - pos);
        if (m->nsug > 0)
            sb_add(&b, m->sug[0]);
        else
            sb_add_n(&b, text + m->start, m->end - m->start);
        pos = m->end;
    }
    sb_add_n(&b, text + pos, len - pos);
    return b.data;
}

/* ======================================================================= *
 *  JSON output
 *
 *  {"ok":true,
 *   "stats":{...},
 *   "segments":[{"pre":"text before","word":"Writng","sug":["Writing",..]},..],
 *   "tail":"text after the last error",
 *   "corrected":"whole corrected text"}
 *
 *  The text is split around the errors so the browser can rebuild it
 *  exactly, no matter which characters (emoji, accents ...) it contains.
 * ======================================================================= */
char *result_to_json(const char *text, size_t len, const CheckResult *res,
                     double elapsed_ms)
{
    StrBuf b = { 0 };
    char tmp[96];

    sb_add(&b, "{\"ok\":true,\"stats\":{\"words\":");
    sb_printf_int(&b, res->total_words);
    sb_add(&b, ",\"correct\":");
    sb_printf_int(&b, res->correct_words);
    sb_add(&b, ",\"errors\":");
    sb_printf_int(&b, res->errors);
    snprintf(tmp, sizeof tmp, ",\"accuracy\":%.1f,\"ms\":%.2f,\"skipped\":%d},\"segments\":[",
             res->accuracy, elapsed_ms, res->suggestions_skipped);
    sb_add(&b, tmp);

    size_t pos = 0;
    for (size_t i = 0; i < res->count; i++) {
        const Misspelling *m = &res->items[i];
        if (i) sb_add(&b, ",");
        sb_add(&b, "{\"pre\":");
        sb_add_json_string(&b, text + pos, m->start - pos);
        sb_add(&b, ",\"word\":");
        sb_add_json_string(&b, text + m->start, m->end - m->start);
        sb_add(&b, ",\"sug\":[");
        for (int k = 0; k < m->nsug; k++) {
            if (k) sb_add(&b, ",");
            sb_add_json_string(&b, m->sug[k], strlen(m->sug[k]));
        }
        sb_add(&b, "]}");
        pos = m->end;
    }
    sb_add(&b, "],\"tail\":");
    sb_add_json_string(&b, text + pos, len - pos);

    char *corrected = build_corrected_text(text, len, res);
    sb_add(&b, ",\"corrected\":");
    if (corrected)
        sb_add_json_string(&b, corrected, strlen(corrected));
    else
        sb_add(&b, "\"\"");
    free(corrected);

    sb_add(&b, "}");
    return b.data;
}

/* ======================================================================= *
 *  Levenshtein visualiser
 * ======================================================================= */
char *distance_to_json(const char *a, const char *b)
{
    int la = (int)strlen(a), lb = (int)strlen(b), w = lb + 1;
    int *m = (int *)malloc((size_t)(la + 1) * (size_t)w * sizeof(int));
    if (!m)
        return NULL;

    int dist = levenshtein_matrix(a, b, m);

    StrBuf sb = { 0 };
    sb_add(&sb, "{\"ok\":true,\"a\":");
    sb_add_json_string(&sb, a, (size_t)la);
    sb_add(&sb, ",\"b\":");
    sb_add_json_string(&sb, b, (size_t)lb);
    sb_add(&sb, ",\"distance\":");
    sb_printf_int(&sb, dist);

    sb_add(&sb, ",\"matrix\":[");
    for (int i = 0; i <= la; i++) {
        if (i) sb_add(&sb, ",");
        sb_add(&sb, "[");
        for (int j = 0; j <= lb; j++) {
            if (j) sb_add(&sb, ",");
            sb_printf_int(&sb, m[i * w + j]);
        }
        sb_add(&sb, "]");
    }

    /* walk back from the bottom-right corner to mark the optimal path */
    sb_add(&sb, "],\"path\":[");
    int i = la, j = lb, first = 1;
    for (;;) {
        if (!first) sb_add(&sb, ",");
        first = 0;
        sb_add(&sb, "[");
        sb_printf_int(&sb, i);
        sb_add(&sb, ",");
        sb_printf_int(&sb, j);
        sb_add(&sb, "]");
        if (i == 0 && j == 0)
            break;
        int cur = m[i * w + j];
        if (i > 0 && j > 0 &&
            cur == m[(i - 1) * w + j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1)) {
            i--; j--;
        } else if (i > 0 && cur == m[(i - 1) * w + j] + 1) {
            i--;
        } else {
            j--;
        }
    }
    sb_add(&sb, "]}");
    free(m);
    return sb.data;
}
