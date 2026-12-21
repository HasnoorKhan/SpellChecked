/*
 * wasm_api.c
 * ----------
 * Entry points for the WebAssembly build.
 *
 * The very same engine (dictionary.c, suggestion.c, spell_checker.c) is
 * compiled to WebAssembly so the website can run on static hosting such as
 * Netlify, with no server program.  The browser (web/js/engine.js) copies the
 * text into WebAssembly memory, calls these functions and reads the JSON back.
 */
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "dictionary.h"
#include "spell_checker.h"
#include "suggestion.h"

#define EXPORT(name) __attribute__((export_name(name)))

static Dictionary g_dict;
static int g_ready = 0;

static double now_ms(void)
{
    return (double)clock() * 1000.0 / (double)CLOCKS_PER_SEC;
}

EXPORT("wasm_alloc") void *wasm_alloc(size_t n) { return malloc(n); }
EXPORT("wasm_free")  void  wasm_free(void *p)   { free(p); }

/* Load the dictionary text (contents of dictionary.txt). Returns word count. */
EXPORT("engine_load_dictionary")
int engine_load_dictionary(const char *buf, size_t len)
{
    if (g_ready)
        dict_free(&g_dict);
    dict_init(&g_dict);
    int n = dict_load_buffer(&g_dict, buf, len, 0);
    g_ready = (n > 0);
    return n;
}

EXPORT("engine_word_count")
int engine_word_count(void) { return g_ready ? (int)g_dict.count : 0; }

/* 1 = added, 0 = already known, -1 = not a valid word (session only). */
EXPORT("engine_add_word")
int engine_add_word(const char *word)
{
    return g_ready ? dict_add(&g_dict, word, 0) : -1;
}

/* Returns a malloc'd, NUL-terminated JSON string (free with wasm_free). */
EXPORT("engine_check")
char *engine_check(const char *text, size_t len)
{
    if (!g_ready)
        return NULL;
    CheckResult res;
    double t0 = now_ms();
    if (check_text(&g_dict, text, len, &res) != 0)
        return NULL;
    char *json = result_to_json(text, len, &res, now_ms() - t0);
    result_free(&res);
    return json;
}

EXPORT("engine_distance")
char *engine_distance(const char *a, const char *b)
{
    return distance_to_json(a, b);
}
