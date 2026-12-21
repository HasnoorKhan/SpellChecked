/*
 * dictionary.c
 * ------------
 * Dictionary loading (file handling) and fast word lookup (hash table).
 */
#include "dictionary.h"

#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---------- hashing ---------------------------------------------------- */

/* FNV-1a: tiny, fast and spreads short strings well. */
static uint32_t fnv1a(const char *s)
{
    uint32_t h = 2166136261u;
    while (*s) {
        h ^= (unsigned char)*s++;
        h *= 16777619u;
    }
    return h;
}

/* (Re)build the hash table so that it has at most ~50 % load. */
static int rebuild_table(Dictionary *d)
{
    size_t size = 1024;
    while (size < d->count * 2 + 2)
        size <<= 1;

    int *t = (int *)malloc(size * sizeof(int));
    if (!t)
        return -1;
    for (size_t i = 0; i < size; i++)
        t[i] = -1;

    for (size_t i = 0; i < d->count; i++) {
        size_t pos = fnv1a(d->entries[i].word) & (size - 1);
        while (t[pos] != -1)                 /* linear probing */
            pos = (pos + 1) & (size - 1);
        t[pos] = (int)i;
    }
    free(d->table);
    d->table = t;
    d->table_size = size;
    return 0;
}

/* ---------- word validation -------------------------------------------- */

/* Turns raw text into a clean dictionary word.  Accepts letters and inner
 * apostrophes only.  Returns the length, or 0 if the text is not a word. */
static int normalise_word(const char *src, char *dst, size_t dst_size)
{
    size_t n = 0;
    int letters = 0;

    while (*src && isspace((unsigned char)*src))
        src++;
    for (; *src && !isspace((unsigned char)*src); src++) {
        unsigned char c = (unsigned char)*src;
        if (n + 1 >= dst_size)
            return 0;
        if (isalpha(c)) {
            dst[n++] = (char)tolower(c);
            letters++;
        } else if (c == '\'' && n > 0) {
            dst[n++] = '\'';
        } else {
            return 0;
        }
    }
    while (n > 0 && dst[n - 1] == '\'')
        n--;
    dst[n] = '\0';
    return letters ? (int)n : 0;
}

/* ---------- public API -------------------------------------------------- */

unsigned int letter_mask(const char *word)
{
    unsigned int m = 0;
    for (; *word; word++)
        if (*word >= 'a' && *word <= 'z')
            m |= 1u << (*word - 'a');
    return m;
}

void dict_init(Dictionary *d)
{
    memset(d, 0, sizeof *d);
    strcpy(d->user_path, "user_words.txt");
}

static int grow_entries(Dictionary *d)
{
    if (d->count < d->capacity)
        return 0;
    size_t ncap = d->capacity ? d->capacity * 2 : 4096;
    WordEntry *ne = (WordEntry *)realloc(d->entries, ncap * sizeof(WordEntry));
    if (!ne)
        return -1;
    d->entries = ne;
    d->capacity = ncap;
    return 0;
}

static int push_word(Dictionary *d, const char *word, int len, int rank)
{
    if (grow_entries(d) != 0)
        return -1;
    char *copy = (char *)malloc((size_t)len + 1);
    if (!copy)
        return -1;
    memcpy(copy, word, (size_t)len + 1);
    d->entries[d->count].word = copy;
    d->entries[d->count].len = len;
    d->entries[d->count].rank = rank;
    d->entries[d->count].mask = letter_mask(copy);
    d->count++;
    return 0;
}

int dict_load(Dictionary *d, const char *path, int rank_base)
{
    FILE *fp = fopen(path, "r");
    if (!fp)
        return -1;

    char line[256], word[MAX_WORD_LEN];
    int added = 0, line_no = 0;

    while (fgets(line, sizeof line, fp)) {
        size_t ll = strlen(line);
        if (ll == sizeof line - 1 && line[ll - 1] != '\n') {
            /* absurdly long line: swallow the rest of it and skip it */
            int ch;
            while ((ch = fgetc(fp)) != '\n' && ch != EOF) { }
            continue;
        }
        line_no++;
        if (line[0] == '#')
            continue;
        int len = normalise_word(line, word, sizeof word);
        if (len == 0)
            continue;
        if (push_word(d, word, len, rank_base + line_no) != 0)
            break;
        added++;
    }
    fclose(fp);

    if (rebuild_table(d) != 0)
        return -1;
    return added;
}

int dict_load_buffer(Dictionary *d, const char *buf, size_t len, int rank_base)
{
    char line[256], word[MAX_WORD_LEN];
    size_t pos = 0;
    int added = 0, line_no = 0;

    while (pos < len) {
        size_t end = pos;
        while (end < len && buf[end] != '\n')
            end++;
        size_t ll = end - pos;
        line_no++;
        if (ll < sizeof line && buf[pos] != '#') {
            memcpy(line, buf + pos, ll);
            line[ll] = '\0';
            int wl = normalise_word(line, word, sizeof word);
            if (wl > 0) {
                if (push_word(d, word, wl, rank_base + line_no) != 0)
                    break;
                added++;
            }
        }
        pos = end + 1;
    }
    if (rebuild_table(d) != 0)
        return -1;
    return added;
}

int dict_contains(const Dictionary *d, const char *lower_word)
{
    if (!d->table || !*lower_word)
        return 0;
    size_t mask = d->table_size - 1;
    size_t pos = fnv1a(lower_word) & mask;
    while (d->table[pos] != -1) {
        if (strcmp(d->entries[d->table[pos]].word, lower_word) == 0)
            return 1;
        pos = (pos + 1) & mask;
    }
    return 0;
}

int dict_add(Dictionary *d, const char *word, int persist)
{
    char clean[MAX_WORD_LEN];
    int len = normalise_word(word, clean, sizeof clean);
    if (len == 0 || len > 45)
        return -1;
    if (dict_contains(d, clean))
        return 0;

    /* user-added words get rank 0 so they are favoured in suggestions */
    if (push_word(d, clean, len, 0) != 0)
        return -1;
    if (d->count * 2 + 2 > d->table_size) {
        if (rebuild_table(d) != 0)
            return -1;
    } else {
        size_t mask = d->table_size - 1;
        size_t pos = fnv1a(clean) & mask;
        while (d->table[pos] != -1)
            pos = (pos + 1) & mask;
        d->table[pos] = (int)(d->count - 1);
    }

    if (persist) {
        FILE *fp = fopen(d->user_path, "a");
        if (fp) {
            fprintf(fp, "%s\n", clean);
            fclose(fp);
        }
    }
    return 1;
}

void dict_free(Dictionary *d)
{
    for (size_t i = 0; i < d->count; i++)
        free(d->entries[i].word);
    free(d->entries);
    free(d->table);
    memset(d, 0, sizeof *d);
}
