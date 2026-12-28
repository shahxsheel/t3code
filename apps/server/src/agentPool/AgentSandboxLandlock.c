#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_landlock_create_ruleset
#error Build with Linux headers that include the Landlock system calls
#endif

#if defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#define NATIVE_ELF EM_X86_64
#elif defined(__aarch64__) && defined(__AARCH64EL__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#define NATIVE_ELF EM_AARCH64
#else
#error The agent pool sandbox requires Linux x64 or arm64
#endif

static int restrict_host_ipc(void) {
    const uint32_t deny = SECCOMP_RET_ERRNO | EPERM;
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
#endif
        // io_uring can create sockets without going through the socket syscall.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_keyctl, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_request_key, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_add_key, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    const struct sock_fprog program = {sizeof(filter) / sizeof(filter[0]), filter};
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

// ABI 6 added the scoped field. Define its layout for older userspace headers.
struct scoped_ruleset {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

static int is_static_elf(int fd) {
    Elf64_Ehdr header;
    if (pread(fd, &header, sizeof(header), 0) != (ssize_t)sizeof(header) ||
        memcmp(header.e_ident, ELFMAG, SELFMAG) != 0 ||
        header.e_ident[EI_CLASS] != ELFCLASS64 || header.e_ident[EI_DATA] != ELFDATA2LSB ||
        header.e_machine != NATIVE_ELF || (header.e_type != ET_EXEC && header.e_type != ET_DYN) ||
        header.e_phentsize != sizeof(Elf64_Phdr) || header.e_phnum == 0 ||
        header.e_phnum > 128 || header.e_phoff > INT64_MAX - 128 * sizeof(Elf64_Phdr)) return 0;

    // An executable loader would widen the allowlist to other readable binaries.
    for (int i = 0; i < header.e_phnum; i++) {
        Elf64_Phdr segment;
        off_t offset = (off_t)header.e_phoff + i * (off_t)sizeof(segment);
        if (pread(fd, &segment, sizeof(segment), offset) != (ssize_t)sizeof(segment) ||
            segment.p_type == PT_INTERP) return 0;
    }
    return 1;
}

static int restrict_execution(char *const *programs, int count) {
    int abi = (int)syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 6) {
        fprintf(stderr, "Agent pool requires Landlock ABI 6 or newer.\n");
        return -1;
    }

    const uint64_t bind_tcp = 1ULL << 0;
    const uint64_t connect_tcp = 1ULL << 1;
    const uint64_t refer = 1ULL << 13;
    const struct scoped_ruleset policy = {
        .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE | refer,
        .handled_access_net = bind_tcp | connect_tcp,
        .scoped = (1ULL << 0) | (1ULL << 1), // abstract UNIX sockets and signals
    };
    int rules = (int)syscall(__NR_landlock_create_ruleset, &policy, sizeof(policy), 0);
    if (rules < 0) return -1;

    for (int i = 0; i < count; i++) {
        int fd = open(programs[i], O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0) return -1;
        if (!is_static_elf(fd)) {
            close(fd);
            errno = ENOEXEC;
            return -1;
        }
        struct landlock_path_beneath_attr rule = {
            .allowed_access = LANDLOCK_ACCESS_FS_EXECUTE,
            .parent_fd = fd,
        };
        int result = (int)syscall(__NR_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
        close(fd);
        if (result < 0) return -1;
    }

    // Bubblewrap owns the write policy. Permit renames between directories on writable mounts.
    int root = open("/", O_PATH | O_CLOEXEC);
    if (root < 0) return -1;
    const struct landlock_path_beneath_attr root_rule = { .allowed_access = refer, .parent_fd = root };
    int result = (int)syscall(__NR_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &root_rule, 0);
    close(root);
    if (result < 0) return -1;

    const struct { uint64_t allowed_access; uint64_t port; } network[] = {
        { .allowed_access = connect_tcp, .port = 443 },
        { .allowed_access = connect_tcp, .port = 53 },
    };
    for (size_t i = 0; i < sizeof(network) / sizeof(network[0]); i++) {
        if (syscall(__NR_landlock_add_rule, rules, 2 /* LANDLOCK_RULE_NET_PORT */, &network[i], 0) < 0) return -1;
    }
    if (syscall(__NR_landlock_restrict_self, rules, 0) < 0) return -1;
    return close(rules);
}

static int probe(const char *blocked, const char *decoy, const char *temp) {
    if (open(decoy, O_RDONLY | O_CLOEXEC) >= 0 || access("/mnt", F_OK) == 0 || access("/init", F_OK) == 0) return 1;
    if (access(blocked, R_OK) != 0) return 2;
    if (open("/outside-write", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600) >= 0 ||
        open("/tmp/outside-write", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600) >= 0) return 3;
    if (socket(AF_VSOCK, SOCK_STREAM, 0) >= 0 || errno != EPERM) return 8;
    if (socket(AF_UNIX, SOCK_STREAM, 0) >= 0 || errno != EPERM) return 9;
    int dir = open(temp, O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    if (dir < 0) return 4;
    int fd = openat(dir, "write-probe", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return 5;
    close(fd);
    if (unlinkat(dir, "write-probe", 0) < 0) return 6;
    close(dir);

    char *const args[] = {(char *)blocked, NULL};
    execv(blocked, args);
    if (errno != EACCES && errno != EPERM) return 7;
    puts("pool confinement probe passed");
    return 0;
}

int main(int argc, char **argv) {
    int separator = 1;
    while (separator < argc && strcmp(argv[separator], "--") != 0) separator++;
    if (separator + 1 >= argc) return 125;
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
        restrict_execution(argv + 1, separator - 1) < 0 ||
        restrict_host_ipc() < 0) {
        perror("Agent pool sandbox setup");
        return 125;
    }

    char **command = argv + separator + 1;
    if (strcmp(command[0], "--probe") == 0 && argc == separator + 5) {
        return probe(command[1], command[2], command[3]);
    }
    execv(command[0], command);
    perror("Agent pool exec");
    return 126;
}
