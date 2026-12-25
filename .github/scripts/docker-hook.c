/* Observe the raw exec environment before a shell can normalize PWD or argv. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2 || !isatty(1) || !isatty(2)) return 2;
    FILE *out = fopen("observation", "a");
    if (!out) return 3;
    fprintf(out, "%u:%u|%s|%s|%s|%s\n", getuid(), getgid(), getenv("PATH"),
            getenv("PROBED") ? getenv("PROBED") : "-", getenv("PWD"), argv[1]);
    return fclose(out) != 0;
}
