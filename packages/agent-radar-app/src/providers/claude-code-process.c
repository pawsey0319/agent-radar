// Local to the packaged worker. No process list, argv, environment or terminal text.
#include <node_api.h>
#include <libproc.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/proc.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <ApplicationServices/ApplicationServices.h>

static int argument(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t count = 1;
    int32_t value = -1;
    if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok || count != 1 ||
        napi_get_value_int32(env, arg, &value) != napi_ok) return -1;
    return value;
}

static napi_value number(napi_env env, double value) {
    napi_value result;
    napi_create_double(env, value, &result);
    return result;
}

static napi_value string(napi_env env, const char *value) {
    napi_value result;
    napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result);
    return result;
}

static napi_value peer_pid(napi_env env, napi_callback_info info) {
    const int fd = argument(env, info);
    pid_t pid;
    socklen_t length = sizeof(pid);
    if (fd < 0 || getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) || length != sizeof(pid)) return NULL;
    return number(env, pid);
}

// Distinguish a definite exit from a transient loss of observation. Read the
// start time on both sides of proc_pidpath so PID reuse cannot splice samples.
static napi_value inspect(napi_env env, napi_callback_info info) {
    const int pid = argument(env, info);
    if (pid <= 1) return NULL;
    struct proc_bsdinfo first, p;
    errno = 0;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &first, sizeof(first)) != sizeof(first))
        return errno == ESRCH ? string(env, "exited") : NULL;
    if (first.pbi_status == SZOMB) return string(env, "exited");
    if (first.pbi_uid != geteuid() || first.pbi_ruid != getuid()) return NULL;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid, path, sizeof(path)) <= 0 ||
        proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &p, sizeof(p)) != sizeof(p) ||
        p.pbi_pid != (uint32_t)pid || p.pbi_uid != first.pbi_uid || p.pbi_ruid != first.pbi_ruid ||
        p.pbi_start_tvsec != first.pbi_start_tvsec || p.pbi_start_tvusec != first.pbi_start_tvusec) return NULL;
    napi_value result;
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "pid", number(env, pid));
    napi_set_named_property(env, result, "parent", number(env, p.pbi_ppid));
    napi_set_named_property(env, result, "started", number(env, p.pbi_start_tvsec * 1000000.0 + p.pbi_start_tvusec));
    napi_set_named_property(env, result, "path", string(env, path));
    if (p.e_tdev != (uint32_t)-1 && p.e_tpgid == (uint32_t)pid && p.pbi_pgid == (uint32_t)pid) {
        const char *tty = devname((dev_t)p.e_tdev, S_IFCHR);
        if (tty) napi_set_named_property(env, result, "tty", string(env, tty));
    }
    return result;
}

static napi_value terminal_allowed(napi_env env, napi_callback_info info) {
    (void)info;
    AEAddressDesc target;
    const char *bundle = "com.apple.Terminal";
    napi_value result;
    bool allowed = false;
    if (AECreateDesc(typeApplicationBundleID, bundle, strlen(bundle), &target) == noErr) {
        allowed = AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, false) == noErr;
        AEDisposeDesc(&target);
    }
    napi_get_boolean(env, allowed, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_property_descriptor properties[] = {
        { .utf8name = "peerPid", .method = peer_pid },
        { .utf8name = "inspect", .method = inspect },
        { .utf8name = "terminalAllowed", .method = terminal_allowed },
    };
    if (napi_define_properties(env, exports, 3, properties) != napi_ok) return NULL;
    return exports;
}
