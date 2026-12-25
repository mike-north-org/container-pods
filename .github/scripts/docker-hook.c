/* Observe the raw exec environment before a shell can normalize PWD or argv. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include <poll.h>
#include <sys/ioctl.h>

static const char *value(const char *key) {
    const char *s = getenv(key);
    return s ? s : "-";
}

int main(int argc, char **argv) {
    /* An idle attached terminal must not present EOF or a readable byte. */
    struct pollfd input = { .fd = 0, .events = POLLIN };
    struct winsize size;
    if (argc != 2 || !isatty(0) || !isatty(1) || !isatty(2) ||
        ioctl(0, TIOCGWINSZ, &size) || poll(&input, 1, 100) != 0) return 2;
    gid_t groups[64];
    int count = getgroups(64, groups);
    if (count < 0) return 3;
    FILE *out = fopen("observation", "a");
    if (!out) return 4;
    fprintf(out, "%u:%u|%s|%s|%s|%s|%s|%s|%dx%d|%d|", getuid(), getgid(),
            value("PATH"), value("LOGIN"), value("INTERACTIVE"), value("PROBE_UID"),
            value("PWD"), argv[1], size.ws_row, size.ws_col, !!getenv("BASH_FUNC_example%%"));
    for (int i = 0; i < count; i++) fprintf(out, "%u,", groups[i]);
    fputc('\n', out);
    return fclose(out) != 0;
}
