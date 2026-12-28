#define _GNU_SOURCE
#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#include <openssl/crypto.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { FAILED = -1, TIMED_OUT = -2, OVERSIZE = -3, UNAVAILABLE = -4 };

enum { OUTPUT_LIMIT = 16 * 1024 * 1024 };

// Each Rattle worker copies its own response into a precisely sized vector.
// Each side frees only the memory it allocates.
static _Thread_local struct {
    unsigned char *data;
    size_t size;
    size_t capacity;
} output;

static int64_t discard(int64_t error) {
    free(output.data);
    output.data = NULL;
    output.size = 0;
    output.capacity = 0;
    return error;
}

bool take_output(unsigned char *dest, size_t len) {
    bool valid = len == output.size;
    if (valid && len)
        memcpy(dest, output.data, len);
    discard(0);
    return valid;
}

bool same_token(const unsigned char *a, size_t an, const unsigned char *b, size_t bn) {
    return an == bn && an != 0 && CRYPTO_memcmp(a, b, an) == 0;
}

static int append(const void *data, size_t len) {
    if (len > OUTPUT_LIMIT - output.size)
        return OVERSIZE;
    size_t end = output.size + len;
    if (end > output.capacity) {
        size_t cap = output.capacity ? output.capacity : 4096;
        while (cap < end)
            cap *= 2;
        void *next = realloc(output.data, cap);
        if (!next)
            return FAILED;
        output.data = next;
        output.capacity = cap;
    }
    if (len)
        memcpy(output.data + output.size, data, len);
    output.size = end;
    return 0;
}

static size_t receive(char *data, size_t size, size_t count, void *ctx) {
    int *error = ctx;
    *error = append(data, size * count);
    return *error ? 0 : size * count;
}

static bool add_header(struct curl_slist **list, const char *value, size_t len) {
    if (!len || len > 65536 || memchr(value, 0, len) || memchr(value, '\r', len) ||
        memchr(value, '\n', len))
        return false;
    char *line = strndup(value, len);
    if (!line)
        return false;
    struct curl_slist *next = curl_slist_append(*list, line);
    free(line);
    if (!next)
        return false;
    *list = next;
    return true;
}

static pthread_key_t reader;

static void close_reader(void *handle) { curl_easy_cleanup(handle); }

bool init_http(void) {
    return curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK &&
           pthread_key_create(&reader, close_reader) == 0;
}

// Keep each worker's GET connections warm. Writes always start with a fresh connection.
static CURL *read_handle(void) {
    CURL *curl = pthread_getspecific(reader);
    if (!curl) {
        curl = curl_easy_init();
        if (curl && pthread_setspecific(reader, curl) != 0) {
            curl_easy_cleanup(curl);
            return NULL;
        }
    }
    return curl;
}

int64_t fetch_bytes(const char *url, size_t url_len, uint8_t method, const char *auth,
                    size_t auth_len, const char *media, size_t media_len, const char *body,
                    size_t len, uint32_t timeout_ms) {
    discard(0);
    if (!url_len || memchr(url, 0, url_len) || !timeout_ms)
        return FAILED;
    CURL *curl = method == 0 ? read_handle() : curl_easy_init();
    if (!curl)
        return FAILED;
    int error = 0;
    int64_t result = FAILED;
    long status = 0;
    struct curl_slist *headers = NULL;
    char *address = strndup(url, url_len);
    if (!address || (auth_len && !add_header(&headers, auth, auth_len)) ||
        !add_header(&headers, media, media_len))
        goto done;
#define SET(key, val)                                                                              \
    do {                                                                                           \
        if (curl_easy_setopt(curl, CURLOPT_##key, val) != CURLE_OK)                                \
            goto done;                                                                             \
    } while (0)
    SET(URL, address);
    SET(PROTOCOLS_STR, "https,http");
    SET(PROXY, "");
    SET(NOSIGNAL, 1L);
    SET(TIMEOUT_MS, (long)timeout_ms);
    SET(HTTPHEADER, headers);
    SET(WRITEFUNCTION, receive);
    SET(WRITEDATA, &error);
    if (method == 1) {
        SET(POSTFIELDSIZE_LARGE, (curl_off_t)len);
        SET(POSTFIELDS, len ? body : "");
    } else if (method == 2) {
        SET(CUSTOMREQUEST, "DELETE");
    } else if (method != 0) {
        goto done;
    }
#undef SET
    CURLcode code = curl_easy_perform(curl);
    if (curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) != CURLE_OK)
        goto done;
    if (status == 401)
        result = -status;
    else if (code == CURLE_OPERATION_TIMEDOUT)
        result = TIMED_OUT;
    else if (error)
        result = error;
    else if (code == CURLE_OK && status >= 100)
        result = status >= 200 && status < 300 && status != 206 ? (int64_t)output.size : -status;
done:
    if (method == 0)
        curl_easy_reset(curl);
    else
        curl_easy_cleanup(curl);
    curl_slist_free_all(headers);
    free(address);
    return result < 0 ? discard(result) : result;
}

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int64_t capture(pid_t pid, int out, int err, int64_t deadline) {
    struct pollfd pipes[] = {{out, POLLIN, 0}, {err, POLLIN, 0}};
    size_t total = 0;
    int failure = FAILED;
    for (;;) {
        int64_t left = deadline - now_ms();
        if (left <= 0) {
            failure = TIMED_OUT;
            break;
        }
        if (pipes[0].fd < 0 && pipes[1].fd < 0) {
            int status;
            pid_t ended = waitpid(pid, &status, WNOHANG);
            if (ended == pid)
                return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? (int64_t)output.size
                                                                     : discard(FAILED);
            if (ended < 0 && errno != EINTR)
                return discard(FAILED);
            if (left > 5)
                left = 5;
        }
        if (poll(pipes, 2, (int)left) < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        for (int i = 0; i < 2; ++i) {
            if (!pipes[i].revents)
                continue;
            unsigned char chunk[16384];
            ssize_t n = read(pipes[i].fd, chunk, sizeof(chunk));
            if (n < 0) {
                if (errno == EINTR)
                    continue;
                goto stop;
            }
            if (n == 0) {
                pipes[i].fd = -1;
                continue;
            }
            total += (size_t)n;
            if (total > OUTPUT_LIMIT) {
                failure = OVERSIZE;
                goto stop;
            }
            if (i == 0 && append(chunk, (size_t)n) != 0)
                goto stop;
        }
    }
stop:
    // A wrapper can leave another process holding either pipe.
    kill(-pid, SIGKILL);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
    }
    return discard(failure);
}

int64_t run_bytes(const char *packet, size_t len, const char *input, size_t input_len,
                  uint32_t timeout_ms) {
    discard(0);
    if (!len || packet[len - 1] != 0 || !timeout_ms || timeout_ms > INT32_MAX)
        return FAILED;
    char *argv[32];
    size_t argc = 0;
    for (size_t i = 0; i < len; i += strlen(packet + i) + 1) {
        if (argc >= 31)
            return FAILED;
        argv[argc++] = (char *)packet + i;
    }
    argv[argc] = NULL;

    int64_t deadline = now_ms() + timeout_ms;
    int64_t result = FAILED;
    int in = memfd_create("cli-input", MFD_CLOEXEC);
    if (in < 0)
        return FAILED;
    if (input_len &&
        (write(in, input, input_len) != (ssize_t)input_len || lseek(in, 0, SEEK_SET) < 0))
        goto close_in;
    int out[2], err[2];
    if (pipe2(out, O_CLOEXEC) < 0)
        goto close_in;
    if (pipe2(err, O_CLOEXEC) < 0)
        goto close_out;
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attrs;
    if (posix_spawn_file_actions_init(&actions))
        goto close_err;
    if (posix_spawnattr_init(&attrs))
        goto destroy_actions;
    if (posix_spawn_file_actions_adddup2(&actions, in, 0) ||
        posix_spawn_file_actions_adddup2(&actions, out[1], 1) ||
        posix_spawn_file_actions_adddup2(&actions, err[1], 2) ||
        posix_spawn_file_actions_addclosefrom_np(&actions, 3) ||
        posix_spawnattr_setpgroup(&attrs, 0) ||
        posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP))
        goto destroy_attrs;
    pid_t pid;
    char *env[] = {"PATH=/usr/local/bin:/usr/bin:/bin", NULL};
    int rc = posix_spawnp(&pid, argv[0], &actions, &attrs, argv, env);
    if (rc == 0) {
        close(out[1]);
        close(err[1]);
        out[1] = err[1] = -1;
        result = capture(pid, out[0], err[0], deadline);
    } else if (rc == ENOENT) {
        result = UNAVAILABLE;
    }
destroy_attrs:
    posix_spawnattr_destroy(&attrs);
destroy_actions:
    posix_spawn_file_actions_destroy(&actions);
close_err:
    close(err[0]);
    if (err[1] >= 0)
        close(err[1]);
close_out:
    close(out[0]);
    if (out[1] >= 0)
        close(out[1]);
close_in:
    close(in);
    return result;
}
