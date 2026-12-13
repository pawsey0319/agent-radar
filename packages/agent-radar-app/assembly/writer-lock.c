#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

/* Held by the worker process until exit (including SIGKILL); never unlink the inode. */
static napi_value acquire(napi_env env, napi_callback_info callback) {
    (void)callback;
    static int held_fd = -1;
    if (held_fd >= 0) {
        napi_throw_error(env, "CONFLICT", "Writer lock already held by this process");
        return NULL;
    }
    const char *name = ".radar-worker.v1.lock";
    int fd = open(name, O_RDONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
    if (fd < 0) {
        napi_throw_error(env, "STORAGE_ERROR", "Cannot open writer lock");
        return NULL;
    }
    struct stat chosen, current;
    if (fstat(fd, &chosen) || !S_ISREG(chosen.st_mode) || chosen.st_uid != geteuid() ||
        chosen.st_nlink != 1 || (chosen.st_mode & 07777) != 0600) {
        close(fd);
        napi_throw_error(env, "STORAGE_ERROR", "Invalid writer lock");
        return NULL;
    }
    if (flock(fd, LOCK_EX | LOCK_NB)) {
        const int failed = errno;
        close(fd);
        napi_throw_error(env, failed == EWOULDBLOCK ? "CONFLICT" : "STORAGE_ERROR", "Writer lock unavailable");
        return NULL;
    }
    if (lstat(name, &current) || current.st_dev != chosen.st_dev || current.st_ino != chosen.st_ino ||
        current.st_nlink != 1 || current.st_uid != geteuid() || (current.st_mode & 07777) != 0600) {
        close(fd);
        napi_throw_error(env, "STORAGE_ERROR", "Writer lock path changed");
        return NULL;
    }
    held_fd = fd;
    napi_value result = NULL;
    napi_get_undefined(env, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function = NULL;
    if (napi_create_function(env, "acquire", NAPI_AUTO_LENGTH, acquire, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "acquire", function) != napi_ok) return NULL;
    return exports;
}
