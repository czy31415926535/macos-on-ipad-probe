// Glue between libgit2 and Swift (D64): the http(s) subtransport that hands
// requests to URLSession (GitHTTP.swift), and wrappers for variadic calls.
#include "shim.h" // ios/CGit (HEADER_SEARCH_PATHS)
#include <stdlib.h>
#include <string.h>

static tgit_http_callbacks callbacks;

typedef struct {
    git_smart_subtransport_stream parent;
    git_smart_service_t service;
    char *url;
    char *body;
    size_t body_len, body_cap;
    void *handle;
} http_stream;

typedef struct {
    git_smart_subtransport parent;
    git_transport *owner;
} http_subtransport;

static int stream_read(git_smart_subtransport_stream *s, char *buffer, size_t size, size_t *bytes_read) {
    http_stream *stream = (http_stream *)s;
    *bytes_read = 0;
    if (!stream->handle) {
        int error = callbacks.request(stream->service, stream->url, stream->body, stream->body_len, &stream->handle);
        free(stream->body);
        stream->body = NULL;
        stream->body_len = stream->body_cap = 0;
        if (error < 0) return error;
    }
    return callbacks.read(stream->handle, buffer, size, bytes_read);
}

static int stream_write(git_smart_subtransport_stream *s, const char *buffer, size_t len) {
    http_stream *stream = (http_stream *)s;
    if (stream->handle) {
        git_error_set_str(GIT_ERROR_NET, "write after the request was sent");
        return -1;
    }
    if (stream->body_len + len > stream->body_cap) {
        size_t cap = stream->body_cap ? stream->body_cap : 65536;
        while (cap < stream->body_len + len) cap *= 2;
        char *body = realloc(stream->body, cap);
        if (!body) {
            git_error_set_oom();
            return -1;
        }
        stream->body = body;
        stream->body_cap = cap;
    }
    memcpy(stream->body + stream->body_len, buffer, len);
    stream->body_len += len;
    return 0;
}

static void stream_free(git_smart_subtransport_stream *s) {
    http_stream *stream = (http_stream *)s;
    if (stream->handle) callbacks.free(stream->handle);
    free(stream->body);
    free(stream->url);
    free(stream);
}

static int sub_action(git_smart_subtransport_stream **out, git_smart_subtransport *t, const char *url,
                      git_smart_service_t action) {
    http_stream *stream = calloc(1, sizeof(http_stream));
    if (!stream) {
        git_error_set_oom();
        return -1;
    }
    stream->parent.subtransport = t;
    stream->parent.read = stream_read;
    stream->parent.write = stream_write;
    stream->parent.free = stream_free;
    stream->service = action;
    stream->url = strdup(url);
    *out = &stream->parent;
    return 0;
}

static int sub_close(git_smart_subtransport *t) {
    (void)t;
    return 0;
}

static void sub_free(git_smart_subtransport *t) { free(t); }

static int sub_new(git_smart_subtransport **out, git_transport *owner, void *param) {
    (void)param;
    http_subtransport *t = calloc(1, sizeof(http_subtransport));
    if (!t) {
        git_error_set_oom();
        return -1;
    }
    t->owner = owner;
    t->parent.action = sub_action;
    t->parent.close = sub_close;
    t->parent.free = sub_free;
    *out = &t->parent;
    return 0;
}

static git_smart_subtransport_definition definition = {sub_new, 1, NULL};

static int transport_new(git_transport **out, git_remote *owner, void *param) {
    (void)param;
    return git_transport_smart(out, owner, &definition);
}

int tgit_register_http(tgit_http_callbacks cb) {
    callbacks = cb;
    int error = git_transport_register("https", transport_new, NULL);
    if (error < 0) return error;
    return git_transport_register("http", transport_new, NULL);
}

const git_cert_hostkey *tgit_cert_hostkey(git_cert *cert) {
    return cert->cert_type == GIT_CERT_HOSTKEY_LIBSSH2 ? (const git_cert_hostkey *)cert : NULL;
}

int tgit_set_search_path(git_config_level_t level, const char *path) {
    return git_libgit2_opts(GIT_OPT_SET_SEARCH_PATH, level, path);
}

int tgit_set_owner_validation(int enabled) {
    return git_libgit2_opts(GIT_OPT_SET_OWNER_VALIDATION, enabled);
}

int tgit_set_user_agent(const char *agent) {
    return git_libgit2_opts(GIT_OPT_SET_USER_AGENT, agent);
}

int tgit_set_server_timeouts(int connect_ms, int timeout_ms) {
    int error = git_libgit2_opts(GIT_OPT_SET_SERVER_CONNECT_TIMEOUT, connect_ms);
    if (error < 0) return error;
    return git_libgit2_opts(GIT_OPT_SET_SERVER_TIMEOUT, timeout_ms);
}
