#define _DEFAULT_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int connects(const char *port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in address = {
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
        .sin_port = htons(atoi(port)),
    };
    int result = connect(fd, (struct sockaddr *)&address, sizeof(address));
    close(fd);
    return result == 0;
}

static int starts(char *const argv[]) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        execv(argv[0], argv);
        _exit(126);
    }
    int status;
    if (waitpid(pid, &status, 0) != pid) return -1;
    return WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

int main(int argc, char **argv) {
    if (argc == 1 || (argc == 2 && strcmp(argv[1], "--again") == 0)) return 0;
    if (argc != 6) return 2;
    char *self[] = { argv[0], "--again", NULL };
    char *direct[] = { argv[3], NULL };
    char *loaded_copy[] = { argv[4], argv[3], NULL };
    char *loaded_system[] = { argv[4], argv[5], NULL };
    if (!connects(argv[1]) || connects(argv[2])) return 3;
    if (starts(self) != 1) return 4;
    if (starts(direct) != 0) return 5;
    if (starts(loaded_copy) != 0) return 6;
    if (starts(loaded_system) != 0) return 7;
    if (symlink("/etc/hosts", "made-link") == 0 || errno != EACCES) return 10;
    if (mkdir("from", 0700) != 0 || mkdir("to", 0700) != 0 || mkdir("from/moved", 0700) != 0 ||
        rename("from/moved", "to/moved") != 0) return 11;
    int fd = open(argv[3], O_RDONLY);
    if (fd < 0) return 8;
    void *mapping = mmap(NULL, 4096, PROT_READ | PROT_EXEC, MAP_PRIVATE, fd, 0);
    return mapping == MAP_FAILED && errno == EPERM ? 0 : 9;
}
