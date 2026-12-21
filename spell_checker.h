/*
 * spell_checker.h
 * ---------------
 * Text tokenisation, error detection, correction and JSON output.
 */
#ifndef SPELL_CHECKER_H
#define SPELL_CHECKER_H

#include <stddef.h>
#include "dictionary.h"
#include "suggestion.h"

/* One misspelt word found in the text. */
typedef struct {
    size_t start;                               /* byte offset in the text  */
    size_t end;                                 /* one past the last byte   */
    int    nsug;                                /* suggestions available    */
    char   sug[MAX_SUGGESTIONS][MAX_WORD_LEN];  /* case-matched suggestions */
} Misspelling;

/* Result of checking one piece of text. */
typedef struct {
    Misspelling *items;
    size_t       count, capacity;
    int          total_words;    /* words that were actually checked */
    int          correct_words;
    int          errors;
    int          suggestions_skipped; /* errors left without suggestions (time budget) */
    double       accuracy;       /* percentage, 0..100               */
} CheckResult;

/* Check `text` (len bytes, not necessarily NUL terminated).
 * Returns 0 on success, -1 if memory ran out. */
int   check_text(const Dictionary *d, const char *text, size_t len, CheckResult *res);

/* Builds the whole text again with every error replaced by its best
 * suggestion.  Caller must free() the returned string. */
char *build_corrected_text(const char *text, size_t len, const CheckResult *res);

/* Serialises a result as JSON.  `elapsed_ms` is reported to the UI.
 * Caller must free() the returned string. */
char *result_to_json(const char *text, size_t len, const CheckResult *res,
                     double elapsed_ms);

/* JSON for the Levenshtein visualiser.  Caller must free(). */
char *distance_to_json(const char *a, const char *b);

void  result_free(CheckResult *res);

#endif /* SPELL_CHECKER_H */
