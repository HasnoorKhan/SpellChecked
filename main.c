/*
 * main.c
 * ------
 * Entry point of SpellChecked.
 *
 *   ./spellcheck                 start the web server  (http://localhost:8080)
 *   ./spellcheck --check "Teh"   spell-check text on the command line
 *   ./spellcheck --distance a b  print the Levenshtein DP table for two words
 *
 * The program contains a very small HTTP server (plain sockets) that
 *   - serves the static website from the ./web folder, and
 *   - exposes the C spell-checking engine through a few /api/ routes.
 * The browser therefore talks directly to compiled C code; JavaScript only
 * draws the interface.
 *
 * Works on Linux, macOS and Windows (MinGW).
 */
#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "dictionary.h"
#include "spell_checker.h"
#include "suggestion.h"

#ifdef _WIN32
  #include <winsock2.h>
  #include <ws2tcpip.h>
  #include <process.h>
  typedef SOCKET sock_t;
  #define SOCK_BAD        INVALID_SOCKET
  #define close_socket    closesocket
  static CRITICAL_SECTION g_lock;
  #define LOCK_INIT()     InitializeCriticalSection(&g_lock)
  #define LOCK()          EnterCriticalSection(&g_lock)
  #define UNLOCK()        LeaveCriticalSection(&g_lock)
#else
  #include <arpa/inet.h>
  #include <netinet/in.h>
  #include <pthread.h>
  #include <signal.h>
  #include <sys/socket.h>
  #include <sys/time.h>
  #include <sys/types.h>
  #include <unistd.h>
  typedef int sock_t;
  #define SOCK_BAD        (-1)
  #define close_socket    close
  static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
  #define LOCK_INIT()     ((void)0)
  #define LOCK()          pthread_mutex_lock(&g_lock)
  #define UNLOCK()        pthread_mutex_unlock(&g_lock)
#endif

#define ENGINE_VERSION  "1.0"
#define DEFAULT_PORT    8080
#define MAX_BODY        (4u * 1024u * 1024u)   /* 4 MB of text is plenty */
#define MAX_HEADER      16384

static Dictionary g_dict;           /* shared by all request threads        */
static int        g_base_words;     /* words that came from dictionary.txt  */
static const char *g_dict_path = "dictionary.txt";
static const char *g_web_root  = "web";
static int         g_local_only = 1;    /* listening on this computer only    */

/* ======================================================================= *
 *  Helpers
 * ======================================================================= */
static double now_ms(void)
{
    return (double)clock() * 1000.0 / (double)CLOCKS_PER_SEC;
}

static int ci_prefix(const char *s, const char *prefix)
{
    while (*prefix) {
        if (tolower((unsigned char)*s) != tolower((unsigned char)*prefix))
            return 0;
        s++; prefix++;
    }
    return 1;
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Reads the value of ?key=... from a query string and URL-decodes it. */
static int get_param(const char *query, const char *key, char *out, size_t out_size)
{
    size_t kl = strlen(key);
    const char *p = query;
    while (*p) {
        if (strncmp(p, key, kl) == 0 && p[kl] == '=') {
            p += kl + 1;
            size_t n = 0;
            while (*p && *p != '&' && n + 1 < out_size) {
                if (*p == '%' && hex_val(p[1]) >= 0 && hex_val(p[2]) >= 0) {
                    out[n++] = (char)(hex_val(p[1]) * 16 + hex_val(p[2]));
                    p += 3;
                } else if (*p == '+') {
                    out[n++] = ' '; p++;
                } else {
                    out[n++] = *p++;
                }
            }
            out[n] = '\0';
            return 1;
        }
        while (*p && *p != '&') p++;
        if (*p == '&') p++;
    }
    return 0;
}

/* ======================================================================= *
 *  HTTP plumbing
 * ======================================================================= */
typedef struct {
    char   method[8];
    char   path[1536];
    char   query[1536];
    char  *body;
    size_t body_len;
    char    host[256];      /* Host header                        */
    char    origin[256];    /* Origin header, set by browsers      */
} Request;

static int send_all(sock_t s, const char *buf, size_t len)
{
    while (len > 0) {
        int chunk = (int)(len > 65536 ? 65536 : len);
        int n = (int)send(s, buf, chunk, 0);
        if (n <= 0)
            return -1;
        buf += n;
        len -= (size_t)n;
    }
    return 0;
}

static void send_response(sock_t s, int status, const char *ctype,
                          const char *body, size_t blen, const char *cache)
{
    const char *reason =
        status == 200 ? "OK" : status == 400 ? "Bad Request" : status == 403 ? "Forbidden" :
        status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed" :
        status == 413 ? "Payload Too Large" :
        status == 431 ? "Request Header Fields Too Large" : "Internal Server Error";
    char head[512];
    int hl = snprintf(head, sizeof head,
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %lu\r\n"
        "Cache-Control: %s\r\n"
        "X-Content-Type-Options: nosniff\r\n"
        "Connection: close\r\n\r\n",
        status, reason, ctype, (unsigned long)blen, cache);
    if (send_all(s, head, (size_t)hl) == 0 && blen > 0)
        send_all(s, body, blen);
}

static void send_json(sock_t s, int status, const char *json)
{
    send_response(s, status, "application/json; charset=utf-8",
                  json, strlen(json), "no-store");
}

static void send_error(sock_t s, int status, const char *message)
{
    char json[320];
    snprintf(json, sizeof json, "{\"ok\":false,\"error\":\"%s\"}", message);
    send_json(s, status, json);
}

static void header_value(const char *p, char *out, size_t out_size)
{
    while (*p == ' ' || *p == '\t') p++;
    size_t n = strcspn(p, " \t\r\n");
    snprintf(out, out_size, "%.*s", (int)n, p);
}

/* Reads one HTTP request.  Returns 0 on success, an HTTP status code
 * (400/413/431) if the request is bad, or -1 if the socket failed. */
static int read_request(sock_t s, Request *rq)
{
    memset(rq, 0, sizeof *rq);
    char *buf = (char *)malloc(MAX_HEADER + 1);
    if (!buf)
        return -1;

    size_t used = 0;
    char *hdr_end = NULL;
    while (!hdr_end) {
        if (used >= MAX_HEADER) { free(buf); return 431; }
        int n = (int)recv(s, buf + used, (int)(MAX_HEADER - used), 0);
        if (n <= 0) { free(buf); return -1; }
        used += (size_t)n;
        buf[used] = '\0';
        hdr_end = strstr(buf, "\r\n\r\n");
    }

    /* request line: METHOD target HTTP/1.x */
    char target[1536];
    if (sscanf(buf, "%7s %1535s", rq->method, target) != 2) {
        free(buf);
        return 400;
    }
    if (strlen(target) >= sizeof rq->path) {
        free(buf);
        return 400;
    }
    char *q = strchr(target, '?');
    if (q) {
        *q++ = '\0';
        snprintf(rq->query, sizeof rq->query, "%s", q);
    }
    snprintf(rq->path, sizeof rq->path, "%s", target);

    /* headers: Content-Length, plus Host and Origin for the API check */
    size_t content_length = 0;
    for (char *line = strstr(buf, "\r\n"); line && line < hdr_end; ) {
        line += 2;
        if (ci_prefix(line, "content-length:"))
            content_length = (size_t)strtoul(line + 15, NULL, 10);
        else if (ci_prefix(line, "host:"))
            header_value(line + 5, rq->host, sizeof rq->host);
        else if (ci_prefix(line, "origin:"))
            header_value(line + 7, rq->origin, sizeof rq->origin);
        line = strstr(line, "\r\n");
    }
    if (content_length > MAX_BODY) { free(buf); return 413; }

    char *body_start = hdr_end + 4;
    size_t have = used - (size_t)(body_start - buf);
    rq->body = (char *)malloc(content_length + 1);
    if (!rq->body) { free(buf); return -1; }
    if (have > content_length)
        have = content_length;
    memcpy(rq->body, body_start, have);
    while (have < content_length) {
        int n = (int)recv(s, rq->body + have, (int)(content_length - have), 0);
        if (n <= 0) { free(buf); free(rq->body); rq->body = NULL; return -1; }
        have += (size_t)n;
    }
    rq->body[content_length] = '\0';
    rq->body_len = content_length;
    free(buf);
    return 0;
}

/* ======================================================================= *
 *  API routes
 * ======================================================================= */
static int is_local_name(const char *host)
{
    const char *names[] = { "localhost", "127.0.0.1" };
    for (int i = 0; i < 2; i++) {
        size_t n = strlen(names[i]);
        if (ci_prefix(host, names[i]) && (host[n] == '\0' || host[n] == ':'))
            return 1;
    }
    return 0;
}

/* Stops other websites using the API through the visitor's browser.  A page
 * may call it only from the address it was served from, and a local server
 * also refuses other host names (which blocks DNS rebinding).  Tools such as
 * curl send no Origin and keep working. */
static int request_allowed(const Request *rq)
{
    if (g_local_only && !is_local_name(rq->host))
        return 0;
    if (rq->origin[0] == '\0')
        return 1;
    return strncmp(rq->origin, "http://", 7) == 0 && strcmp(rq->origin + 7, rq->host) == 0;
}

static void api_check(sock_t s, const Request *rq)
{
    if (strcmp(rq->method, "POST") != 0) { send_error(s, 405, "Use POST."); return; }
    if (rq->body_len == 0) { send_error(s, 400, "Please enter some text to check."); return; }

    CheckResult res;
    double t0 = now_ms();

    LOCK();
    int rc = check_text(&g_dict, rq->body, rq->body_len, &res);
    UNLOCK();
    if (rc != 0) { send_error(s, 500, "The engine ran out of memory."); return; }

    char *json = result_to_json(rq->body, rq->body_len, &res, now_ms() - t0);
    result_free(&res);
    if (!json) { send_error(s, 500, "The engine ran out of memory."); return; }
    send_json(s, 200, json);
    free(json);
}

/* POST /api/add?persist=1   body = the word */
static void api_add(sock_t s, const Request *rq)
{
    if (strcmp(rq->method, "POST") != 0) { send_error(s, 405, "Use POST."); return; }
    char flag[8] = "0";
    get_param(rq->query, "persist", flag, sizeof flag);

    LOCK();
    int rc = dict_add(&g_dict, rq->body, flag[0] == '1');
    UNLOCK();

    if (rc < 0) { send_error(s, 400, "That is not a valid word."); return; }
    send_json(s, 200, rc ? "{\"ok\":true,\"added\":true}" : "{\"ok\":true,\"added\":false}");
}

/* GET /api/distance?a=kitten&b=sitting */
static void api_distance(sock_t s, const Request *rq)
{
    char a[64], b[64];
    if (!get_param(rq->query, "a", a, sizeof a) || !get_param(rq->query, "b", b, sizeof b)) {
        send_error(s, 400, "Give two words: ?a=word1&b=word2"); return;
    }
    size_t la = strlen(a), lb = strlen(b);
    if (la == 0 || lb == 0 || la > 20 || lb > 20) {
        send_error(s, 400, "Words must be 1 to 20 letters long."); return;
    }
    for (size_t i = 0; i < la; i++) {
        if (!isalpha((unsigned char)a[i])) { send_error(s, 400, "Use letters only."); return; }
        a[i] = (char)tolower((unsigned char)a[i]);
    }
    for (size_t i = 0; i < lb; i++) {
        if (!isalpha((unsigned char)b[i])) { send_error(s, 400, "Use letters only."); return; }
        b[i] = (char)tolower((unsigned char)b[i]);
    }
    char *json = distance_to_json(a, b);
    if (!json) { send_error(s, 500, "Out of memory."); return; }
    send_json(s, 200, json);
    free(json);
}

static void api_info(sock_t s)
{
    char json[256];
    LOCK();
    unsigned long total = (unsigned long)g_dict.count;
    UNLOCK();
    snprintf(json, sizeof json,
             "{\"ok\":true,\"engine\":\"C\",\"version\":\"%s\",\"words\":%lu,\"custom\":%lu}",
             ENGINE_VERSION, total, total - (unsigned long)g_base_words);
    send_json(s, 200, json);
}

/* ======================================================================= *
 *  Static files
 * ======================================================================= */
static const char *mime_for(const char *path)
{
    const char *dot = strrchr(path, '.');
    if (!dot) return "application/octet-stream";
    if (!strcmp(dot, ".html")) return "text/html; charset=utf-8";
    if (!strcmp(dot, ".css"))  return "text/css; charset=utf-8";
    if (!strcmp(dot, ".js"))   return "application/javascript; charset=utf-8";
    if (!strcmp(dot, ".json")) return "application/json; charset=utf-8";
    if (!strcmp(dot, ".svg"))  return "image/svg+xml";
    if (!strcmp(dot, ".png"))  return "image/png";
    if (!strcmp(dot, ".ico"))  return "image/x-icon";
    if (!strcmp(dot, ".txt"))  return "text/plain; charset=utf-8";
    if (!strcmp(dot, ".wasm")) return "application/wasm";
    return "application/octet-stream";
}

static void serve_static(sock_t s, const Request *rq)
{
    if (strcmp(rq->method, "GET") != 0) { send_error(s, 405, "Use GET."); return; }

    const char *p = rq->path;
    while (*p == '/') p++;
    if (*p == '\0') p = "index.html";

    /* only plain file names: blocks "../" tricks and odd characters */
    if (strstr(p, "..") || strlen(p) > 200) { send_error(s, 404, "Not found."); return; }
    for (const char *c = p; *c; c++) {
        if (!(isalnum((unsigned char)*c) || *c == '.' || *c == '_' || *c == '-' || *c == '/')) {
            send_error(s, 404, "Not found."); return;
        }
    }

    char full[1024];
    snprintf(full, sizeof full, "%s/%s", g_web_root, p);
    FILE *fp = fopen(full, "rb");
    if (!fp) { send_error(s, 404, "Not found."); return; }

    fseek(fp, 0, SEEK_END);
    long size = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    char *data = (char *)malloc((size_t)size + 1);
    if (!data || size < 0) { fclose(fp); free(data); send_error(s, 500, "Server error."); return; }
    size_t got = fread(data, 1, (size_t)size, fp);
    fclose(fp);

    send_response(s, 200, mime_for(full), data, got, "no-cache");
    free(data);
}

/* ======================================================================= *
 *  Connection handling (one thread per connection)
 * ======================================================================= */
static void handle_client(sock_t c)
{
#ifdef _WIN32
    DWORD tmo = 10000;
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tmo, sizeof tmo);
#else
    struct timeval tmo = { 10, 0 };
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tmo, sizeof tmo);
#endif

    Request rq;
    int rc = read_request(c, &rq);
    if (rc == 0) {
        if (strncmp(rq.path, "/api/", 5) == 0 && !request_allowed(&rq))
            send_error(c, 403, "Request from another site refused.");
        else if (strcmp(rq.path, "/api/check") == 0)    api_check(c, &rq);
        else if (strcmp(rq.path, "/api/add") == 0)      api_add(c, &rq);
        else if (strcmp(rq.path, "/api/distance") == 0) api_distance(c, &rq);
        else if (strcmp(rq.path, "/api/info") == 0)     api_info(c);
        else                                            serve_static(c, &rq);
    } else if (rc == 413) {
        send_error(c, 413, "That text is too large (limit 4 MB).");
    } else if (rc > 0) {
        send_error(c, rc, "Bad request.");
    }
    free(rq.body);
    close_socket(c);
}

#ifdef _WIN32
static unsigned __stdcall client_thread(void *arg)
{
    sock_t c = *(sock_t *)arg;
    free(arg);
    handle_client(c);
    return 0;
}
#else
static void *client_thread(void *arg)
{
    sock_t c = *(sock_t *)arg;
    free(arg);
    handle_client(c);
    return NULL;
}
#endif

static void spawn_client(sock_t c)
{
    sock_t *arg = (sock_t *)malloc(sizeof *arg);
    if (!arg) { close_socket(c); return; }
    *arg = c;
#ifdef _WIN32
    uintptr_t h = _beginthreadex(NULL, 0, client_thread, arg, 0, NULL);
    if (!h) { free(arg); close_socket(c); return; }
    CloseHandle((HANDLE)h);
#else
    pthread_t t;
    if (pthread_create(&t, NULL, client_thread, arg) != 0) {
        free(arg); close_socket(c); return;
    }
    pthread_detach(t);
#endif
}

static int run_server(const char *host, int port)
{
#ifdef _WIN32
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        fprintf(stderr, "Could not start Winsock.\n");
        return 1;
    }
#else
    signal(SIGPIPE, SIG_IGN);
#endif

    sock_t srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv == SOCK_BAD) { fprintf(stderr, "Could not create socket.\n"); return 1; }

#ifndef _WIN32
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
#endif

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_port = htons((unsigned short)port);
    addr.sin_addr.s_addr = inet_addr(host);

    if (bind(srv, (struct sockaddr *)&addr, sizeof addr) != 0) {
        fprintf(stderr, "Could not use port %d - is SpellChecked already running?\n"
                        "Try another one:  spellcheck --port 8081\n", port);
        return 1;
    }
    if (listen(srv, 64) != 0) { fprintf(stderr, "listen() failed.\n"); return 1; }

    printf("\n  SpellChecked is running.\n");
    printf("  Open  http://localhost:%d  in your browser.\n", port);
    printf("  Press Ctrl+C to stop.\n\n");
    fflush(stdout);

    for (;;) {
        sock_t c = accept(srv, NULL, NULL);
        if (c == SOCK_BAD)
            continue;
        spawn_client(c);
    }
    return 0;
}

/* ======================================================================= *
 *  Command line
 * ======================================================================= */
static void usage(void)
{
    printf("SpellChecked engine v%s  (C)\n\n"
           "Usage:\n"
           "  spellcheck                       start the website on port %d\n"
           "  spellcheck --port 9000           use another port\n"
           "  spellcheck --host 0.0.0.0        also allow other devices on your network\n"
           "  spellcheck --check \"some text\"   print the result as JSON (use - for stdin)\n"
           "  spellcheck --distance kitten sitting\n"
           "  spellcheck --dict file.txt --web folder   custom dictionary / website folder\n",
           ENGINE_VERSION, DEFAULT_PORT);
}

static char *read_stdin(size_t *len)
{
    size_t cap = 4096, n = 0;
    char *buf = (char *)malloc(cap);
    int ch;
    while (buf && (ch = fgetc(stdin)) != EOF) {
        if (n + 1 >= cap) {
            cap *= 2;
            char *nb = (char *)realloc(buf, cap);
            if (!nb) { free(buf); return NULL; }
            buf = nb;
        }
        buf[n++] = (char)ch;
    }
    if (buf) buf[n] = '\0';
    *len = n;
    return buf;
}

int main(int argc, char **argv)
{
    int port = DEFAULT_PORT;
    const char *host = "127.0.0.1";
    const char *check_arg = NULL;
    const char *dist_a = NULL, *dist_b = NULL;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--help") || !strcmp(argv[i], "-h")) { usage(); return 0; }
        else if (!strcmp(argv[i], "--port") && i + 1 < argc)  port = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--host") && i + 1 < argc)  host = argv[++i];
        else if (!strcmp(argv[i], "--dict") && i + 1 < argc)  g_dict_path = argv[++i];
        else if (!strcmp(argv[i], "--web")  && i + 1 < argc)  g_web_root = argv[++i];
        else if (!strcmp(argv[i], "--check") && i + 1 < argc) check_arg = argv[++i];
        else if (!strcmp(argv[i], "--distance") && i + 2 < argc) { dist_a = argv[++i]; dist_b = argv[++i]; }
        else { fprintf(stderr, "Unknown option: %s\n\n", argv[i]); usage(); return 1; }
    }
    if (port < 1 || port > 65535) { fprintf(stderr, "Invalid port.\n"); return 1; }

    LOCK_INIT();
    dict_init(&g_dict);
    g_base_words = dict_load(&g_dict, g_dict_path, 0);
    if (g_base_words < 0) {
        fprintf(stderr, "Cannot open dictionary file '%s'.\n"
                        "Run spellcheck from the project folder (the one that contains dictionary.txt).\n",
                g_dict_path);
        return 1;
    }
    dict_load(&g_dict, g_dict.user_path, 0);   /* words saved with "Add to dictionary" */

    if (dist_a) {
        char *json = distance_to_json(dist_a, dist_b);
        if (json) { printf("%s\n", json); free(json); }
        dict_free(&g_dict);
        return 0;
    }

    if (check_arg) {
        size_t len;
        char *text;
        if (!strcmp(check_arg, "-")) text = read_stdin(&len);
        else { text = (char *)check_arg; len = strlen(check_arg); }
        if (!text) { fprintf(stderr, "Out of memory.\n"); return 1; }

        CheckResult res;
        double t0 = now_ms();
        if (check_text(&g_dict, text, len, &res) != 0) { fprintf(stderr, "Out of memory.\n"); return 1; }
        char *json = result_to_json(text, len, &res, now_ms() - t0);
        if (json) { printf("%s\n", json); free(json); }
        result_free(&res);
        if (text != check_arg) free(text);
        dict_free(&g_dict);
        return 0;
    }

    printf("SpellChecked engine v%s - %d words loaded from %s\n",
           ENGINE_VERSION, g_base_words, g_dict_path);
    g_local_only = strncmp(host, "127.", 4) == 0;
    return run_server(host, port);
}
