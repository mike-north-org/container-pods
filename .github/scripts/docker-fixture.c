/* Shell-free PID 1. Only explicit command replacement enables graceful exit.
 * @see https://man7.org/linux/man-pages/man2/sigaction.2.html
 */
#include <signal.h>
#include <string.h>
#include <unistd.h>

static void finish(int signal_number) {
    (void)signal_number;
    _exit(0);
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    if (signal(SIGUSR1, strcmp(argv[1], "exit") == 0 ? finish : SIG_IGN) == SIG_ERR)
        return 3;
    for (;;) pause();
}
