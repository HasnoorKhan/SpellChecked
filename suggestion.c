/*
 * suggestion.c
 * ------------
 * Levenshtein distance + suggestion ranking.
 *
 * Strategy
 *   1. Walk the dictionary array once.
 *   2. Skip words whose length differs too much (cheap rejection).
 *   3. Compute a *bounded* Levenshtein distance; the DP stops as soon as
 *      every cell in the current row exceeds the limit.
 *   4. Score every survivor and keep the best five in a tiny sorted array.
 */
#include "suggestion.h"

#include <stdlib.h>
#include <string.h>

/* ---------- Levenshtein distance --------------------------------------- */

static int min3(int a, int b, int c)
{
    int m = a < b ? a : b;
    return m < c ? m : c;
}

int levenshtein(const char *a, const char *b)
{
    int la = (int)strlen(a), lb = (int)strlen(b);
    if (la >= MAX_WORD_LEN || lb >= MAX_WORD_LEN)
        return la > lb ? la : lb;               /* out of range: give up */

    int prev[MAX_WORD_LEN + 1], cur[MAX_WORD_LEN + 1];
    for (int j = 0; j <= lb; j++)
        prev[j] = j;

    for (int i = 1; i <= la; i++) {
        cur[0] = i;
        for (int j = 1; j <= lb; j++) {
            int cost = (a[i - 1] == b[j - 1]) ? 0 : 1;
            cur[j] = min3(prev[j] + 1,          /* deletion     */
                          cur[j - 1] + 1,       /* insertion    */
                          prev[j - 1] + cost);  /* substitution */
        }
        memcpy(prev, cur, (size_t)(lb + 1) * sizeof(int));
    }
    return prev[lb];
}

int levenshtein_matrix(const char *a, const char *b, int *m)
{
    int la = (int)strlen(a), lb = (int)strlen(b), w = lb + 1;

    for (int i = 0; i <= la; i++) m[i * w] = i;
    for (int j = 0; j <= lb; j++) m[j] = j;

    for (int i = 1; i <= la; i++) {
        for (int j = 1; j <= lb; j++) {
            int cost = (a[i - 1] == b[j - 1]) ? 0 : 1;
            m[i * w + j] = min3(m[(i - 1) * w + j] + 1,
                                m[i * w + j - 1] + 1,
                                m[(i - 1) * w + j - 1] + cost);
        }
    }
    return m[la * w + lb];
}

/* Same algorithm, but gives up early once the answer must exceed `limit`.
 * Returns limit + 1 in that case. */
static int levenshtein_bounded(const char *a, int la,
                               const char *b, int lb, int limit)
{
    int diff = la > lb ? la - lb : lb - la;
    if (diff > limit)
        return limit + 1;

    int prev[MAX_WORD_LEN + 1], cur[MAX_WORD_LEN + 1];
    for (int j = 0; j <= lb; j++)
        prev[j] = j;

    for (int i = 1; i <= la; i++) {
        cur[0] = i;
        int row_min = cur[0];
        for (int j = 1; j <= lb; j++) {
            int cost = (a[i - 1] == b[j - 1]) ? 0 : 1;
            cur[j] = min3(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            if (cur[j] < row_min)
                row_min = cur[j];
        }
        if (row_min > limit)
            return limit + 1;
        memcpy(prev, cur, (size_t)(lb + 1) * sizeof(int));
    }
    return prev[lb] > limit ? limit + 1 : prev[lb];
}

/* Number of set bits. */
static int popcount(unsigned int x)
{
    int n = 0;
    while (x) { x &= x - 1; n++; }
    return n;
}

/* The most common typing slip is swapping two neighbouring letters
 * ("teh" -> "the").  Plain Levenshtein charges 2 for that, so we detect it
 * and charge 1, like the Damerau extension of Levenshtein does. */
static int is_adjacent_swap(const char *a, const char *b, int len)
{
    int i = 0;
    while (i < len && a[i] == b[i])
        i++;
    if (i + 1 >= len)
        return 0;
    if (a[i] != b[i + 1] || a[i + 1] != b[i])
        return 0;
    return strcmp(a + i + 2, b + i + 2) == 0;
}

/* ---------- ranking ----------------------------------------------------- */

/* Roughly log2(rank): a cheap "how rare is this word" penalty. */
static double rarity_penalty(int rank)
{
    int bits = 0;
    while (rank > 1) {
        rank >>= 1;
        bits++;
    }
    return bits * 0.25;               /* 0 .. ~4 for a 100k word list */
}

static double score_candidate(const char *typed, int lt,
                              const char *cand, int lc,
                              int distance, int rank)
{
    double s = distance * 4.0;

    /* Contractions: "dont" -> "don't" is far more likely than "dont" -> "done". */
    if (strchr(cand, '\'') && !strchr(typed, '\'')) {
        const char *p = cand;
        const char *t = typed;
        while (*p) {
            if (*p == '\'') { p++; continue; }
            if (*p != *t) break;
            p++; t++;
        }
        if (*p == '\0' && *t == '\0')
            return 0.5 + rarity_penalty(rank);   /* only the apostrophe is missing */
        s += 2.0;                                /* otherwise avoid odd forms     */
    }

    if (typed[0] != cand[0])                 /* first letter is usually right */
        s += 1.5;
    if (typed[lt - 1] != cand[lc - 1])       /* ... and so is the last one    */
        s += 0.5;
    if (lt == lc)                            /* same length: likely a swap    */
        s -= 0.3;
    s += rarity_penalty(rank);               /* prefer common words           */
    return s;
}

/* Insert into the sorted top-N array (insertion sort, N is tiny). */
static void keep_best(Suggestion *out, int *n, int max_out, Suggestion s)
{
    int pos = *n;
    while (pos > 0 && out[pos - 1].score > s.score)
        pos--;
    if (pos >= max_out)
        return;
    int last = (*n < max_out) ? *n : max_out - 1;
    for (int k = last; k > pos; k--)
        out[k] = out[k - 1];
    out[pos] = s;
    if (*n < max_out)
        (*n)++;
}

int suggest_words(const Dictionary *d, const char *word,
                  Suggestion *out, int max_out)
{
    int lw = (int)strlen(word);
    if (lw == 0 || lw >= MAX_WORD_LEN - 1 || max_out <= 0)
        return 0;

    /* Longer words can have more typos; try a tight limit first and only
     * widen it when nothing was found. */
    int limit = lw <= 4 ? 1 : (lw <= 8 ? 2 : 3);
    int max_limit = lw <= 3 ? 2 : 3;
    int found = 0;
    unsigned int wmask = letter_mask(word);

    for (; limit <= max_limit && found == 0; limit++) {
        for (size_t i = 0; i < d->count; i++) {
            const WordEntry *e = &d->entries[i];
            int dl = e->len > lw ? e->len - lw : lw - e->len;
            if (dl > limit)
                continue;

            /* Every letter that one word has and the other lacks costs at
             * least one edit, so this cheap test rejects most words before
             * the (slower) dynamic programming runs. */
            if (popcount(wmask & ~e->mask) > limit || popcount(e->mask & ~wmask) > limit)
                continue;

            int dist = levenshtein_bounded(word, lw, e->word, e->len, limit);
            if (dist > limit && !(e->len == lw && is_adjacent_swap(word, e->word, lw)))
                continue;
            if (e->len == lw && dist > 1 && is_adjacent_swap(word, e->word, lw))
                dist = 1;
            if (strcmp(word, e->word) == 0)
                continue;

            Suggestion s;
            s.word = e->word;
            s.distance = dist;
            s.score = score_candidate(word, lw, e->word, e->len, dist, e->rank);
            keep_best(out, &found, max_out, s);
        }
    }
    return found;
}
