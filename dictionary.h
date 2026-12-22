/*
 * dictionary.h
 * ------------
 * Dictionary storage for the SpellChecked engine.
 *
 * The dictionary is read from a plain text file (one word per line) into a
 * dynamic array of structures.  A separate open-addressing hash table of
 * indices is built on top of that array so a word can be looked up in
 * (average) constant time instead of scanning the whole file.
 */
#ifndef DICTIONARY_H
#define DICTIONARY_H

#include <stddef.h>

#define MAX_WORD_LEN 64   /* longest word we store, including the '\0' */

/* One dictionary word. */
typedef struct {
    char *word;   /* lower-case, NUL terminated, allocated with malloc */
    int   len;    /* strlen(word), cached so we never recompute it      */
    int   rank;   /* line number in the file: smaller = more common word */
    unsigned int mask; /* bit n set = word contains letter 'a'+n (fast pre-filter) */
} WordEntry;

/* The whole dictionary. */
typedef struct {
    WordEntry *entries;     /* dense array of every word                   */
    size_t     count;       /* number of words in use                      */
    size_t     capacity;    /* allocated size of entries[]                 */
    int       *table;       /* hash table: index into entries[], -1 = free */
    size_t     table_size;  /* always a power of two                       */
    char       user_path[260]; /* file where "Add to dictionary" is saved  */
} Dictionary;

/* Bit mask of the letters a-z present in a lower-case word. */
unsigned int letter_mask(const char *word);

/* Initialise an empty dictionary. */
void dict_init(Dictionary *d);

/* Load words from a file.  Returns the number of words added, or -1 if the
 * file cannot be opened. */
int  dict_load(Dictionary *d, const char *path, int rank_base);

/* Same as dict_load(), but the words come from a block of memory (used by
 * the WebAssembly build, where the browser hands over the file contents). */
int  dict_load_buffer(Dictionary *d, const char *buf, size_t len, int rank_base);

/* Look a (lower-case) word up.  Returns 1 if present, otherwise 0. */
int  dict_contains(const Dictionary *d, const char *lower_word);

/* Add a word at run time.  If persist is non-zero the word is also appended
 * to d->user_path so it survives a restart.
 * Returns 1 = added, 0 = already present, -1 = invalid word / error. */
int  dict_add(Dictionary *d, const char *word, int persist);

/* Release all memory. */
void dict_free(Dictionary *d);

#endif /* DICTIONARY_H */
