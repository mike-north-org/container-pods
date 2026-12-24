/* Shell-free PID 1. Only explicit command replacement enables graceful exit.
 * @see https://man7.org/linux/man-pages/man2/sigaction.2.html
 */
#include <fcntl.h>
#include <signal.h>
#include <string.h>
#include <unistd.h>

static void finish(int signal_number) {
    (void)signal_number;
    _exit(0);
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    /* Keep the output pipe alive past the monitor's forced close. */
    if (!strcmp(argv[1], "descendant")) {
        if (write(1, "prefix", 6) != 6) return 9;
        pid_t child = fork();
        if (child < 0) return 10;
        if (child == 0) {
            sleep(5);
            return write(1, "suffix", 6) == 6 ? 0 : 11;
        }
        return 0;
    }
    /* Block on both output pipes before consuming a socket-sized input. */
    if (!strcmp(argv[1], "duplex")) {
        char buf[4096];
        for (int i=0; i<128; ++i) {
            if (write(1, memset(buf, 255, sizeof buf), sizeof buf) != sizeof buf) return 4;
            if (write(2, memset(buf, 128, sizeof buf), sizeof buf) != sizeof buf) return 5;
        }
        ssize_t n;
        while ((n=read(0, buf, sizeof buf))>0)
            if (write(1, buf, n)!=n) return 6;
        return n ? 7 : 0;
    }
    /* Leave a live inspection window on either side of a router write. */
    if (!strcmp(argv[1], "delayed") || !strcmp(argv[1], "fault")) {
        sleep(1);
        if (write(1,"ok",2)!=2) return 8;
        if (!strcmp(argv[1], "fault")) {
            sleep(2);
            return 7;
        }
        return 126;
    }
    if (signal(SIGUSR1, (!strcmp(argv[1], "exit") || !strcmp(argv[1], "cache")) ? finish : SIG_IGN) == SIG_ERR)
        return 3;
    /* Charge file cache to this cgroup independently of anonymous memory. */
    if (strcmp(argv[1], "cache") == 0) {
        int fd = open("/charged", O_CREAT | O_WRONLY | O_TRUNC, 0600);
        static const char page[4096];
        if (fd < 0) return 4;
        for (int i = 0; i < 4096; i++)
            if (write(fd, page, sizeof page) != sizeof page) return 5;
        if (fsync(fd) || close(fd)) return 6;
    }
    for (;;) pause();
}
