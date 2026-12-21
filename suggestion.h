/*
 * suggestion.h
 * ------------
 * Levenshtein distance and ranking of replacement suggestions.
 */
#ifndef SUGGESTION_H
#define SUGGESTION_H

#include "dictionary.h"

#define MAX_SUGGESTIONS 5

typedef struct {
    const char *word;     /* points into the dictionary (do not free) */
    int         distance; /* edit distance to the misspelt word        */
    double      score;    /* ranking score, smaller = better           */
} Suggestion;

/* Classic Levenshtein distance (insert / delete / substitute, cost 1 each). */
int levenshtein(const char *a, const char *b);

/* Fills matrix[(la+1)*(lb+1)] (row-major) with the full dynamic programming
 * table.  Used by the "How it works" visualiser.  Returns the distance. */
int levenshtein_matrix(const char *a, const char *b, int *matrix);

/* Finds up to max_out dictionary words closest to `word` (lower-case) and
 * stores them best-first in out[].  Returns how many were found. */
int suggest_words(const Dictionary *d, const char *word,
                  Suggestion *out, int max_out);

#endif /* SUGGESTION_H */
