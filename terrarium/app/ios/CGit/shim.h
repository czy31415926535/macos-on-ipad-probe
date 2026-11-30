// libgit2, plus the glue Swift needs (Sources/Git/GitShim.c).
#pragma once
#include <git2.h>
#include <git2/sys/transport.h>
#include <git2/sys/errors.h>

/// libgit2's smart protocol over the app's own HTTP client (URLSession).
/// libgit2 builds the pkt-lines; the app moves the bytes. Requests are
/// stateless (rpc = 1): one request per stream, and the body of a POST is
/// collected from libgit2's writes and sent on its first read.
typedef struct tgit_http_callbacks {
    /// Send the request and wait for the response's headers. `service` is a
    /// git_smart_service_t. On failure, set the error with git_error_set_str
    /// and return a libgit2 error code (GIT_EAUTH for authentication).
    int (*request)(int service, const char *url, const char *body, size_t body_len, void **handle);
    /// Read up to `size` bytes of the response body; 0 bytes at the end.
    int (*read)(void *handle, char *buffer, size_t size, size_t *bytes_read);
    void (*free)(void *handle);
} tgit_http_callbacks;

/// Register the callbacks for http:// and https:// (in place of libgit2's
/// own http transport, which in this build has no TLS).
int tgit_register_http(tgit_http_callbacks callbacks);

/// An SSH host key certificate, or NULL for other kinds.
const git_cert_hostkey *tgit_cert_hostkey(git_cert *cert);

/// git_libgit2_opts is variadic, which Swift can't call.
int tgit_set_search_path(git_config_level_t level, const char *path);
int tgit_set_owner_validation(int enabled);
int tgit_set_user_agent(const char *agent);
int tgit_set_server_timeouts(int connect_ms, int timeout_ms);
