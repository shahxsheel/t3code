#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/mount.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sched.h>
#include <netinet/in.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/statvfs.h>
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

// Missing from older userspace headers.
#define PROTOCOL_MPTCP 262

static int restrict_system_calls(int listens) {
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
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_memfd_create, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_keyctl, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_request_key, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_add_key, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, deny),
        // Landlock checks bind, but listen without bind also opens a port.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_listen, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, listens ? SECCOMP_RET_ALLOW : deny),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 7),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, deny),
        // Landlock doesn't check MPTCP. UDP is unchecked too, but has to stay open for DNS.
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[2])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PROTOCOL_MPTCP, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPROTONOSUPPORT),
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

static int read_interpreter(int fd, char *interpreter, size_t capacity) {
    Elf64_Ehdr header;
    if (pread(fd, &header, sizeof(header), 0) != (ssize_t)sizeof(header) ||
        memcmp(header.e_ident, ELFMAG, SELFMAG) != 0 ||
        header.e_ident[EI_CLASS] != ELFCLASS64 || header.e_ident[EI_DATA] != ELFDATA2LSB ||
        header.e_machine != NATIVE_ELF || (header.e_type != ET_EXEC && header.e_type != ET_DYN) ||
        header.e_phentsize != sizeof(Elf64_Phdr) || header.e_phnum == 0 ||
        header.e_phnum > 128 || header.e_phoff > INT64_MAX - 128 * sizeof(Elf64_Phdr)) return -1;

    interpreter[0] = '\0';
    for (int i = 0; i < header.e_phnum; i++) {
        Elf64_Phdr segment;
        off_t offset = (off_t)header.e_phoff + i * (off_t)sizeof(segment);
        if (pread(fd, &segment, sizeof(segment), offset) != (ssize_t)sizeof(segment)) return -1;
        if (segment.p_type != PT_INTERP) continue;
        if (interpreter[0] || segment.p_filesz < 2 || segment.p_filesz > capacity ||
            segment.p_offset > INT64_MAX - capacity ||
            pread(fd, interpreter, segment.p_filesz, (off_t)segment.p_offset) != (ssize_t)segment.p_filesz ||
            strnlen(interpreter, segment.p_filesz) != segment.p_filesz - 1) return -1;
    }
    return 0;
}

static int trusted_interpreter(const char *loader) {
#if defined(__x86_64__)
    return strcmp(loader, "/lib64/ld-linux-x86-64.so.2") == 0 ||
           strcmp(loader, "/lib/ld-musl-x86_64.so.1") == 0;
#else
    return strcmp(loader, "/lib/ld-linux-aarch64.so.1") == 0 ||
           strcmp(loader, "/lib/ld-musl-aarch64.so.1") == 0;
#endif
}

static int add_exec_rule(int rules, int fd) {
    const struct landlock_path_beneath_attr rule = {
        .allowed_access = LANDLOCK_ACCESS_FS_EXECUTE,
        .parent_fd = fd,
    };
    return (int)syscall(__NR_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
}

static int restrict_execution(char *const *programs, int count, unsigned long port, int listens) {
    int abi = (int)syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 4) {
        fprintf(stderr, "Agent pool requires Landlock ABI 4 or newer.\n");
        return -1;
    }

    const uint64_t bind_tcp = 1ULL << 0;
    const uint64_t connect_tcp = 1ULL << 1;
    // Handled but never allowed: T3 checks a saved session's path before it reads it, and a link
    // made in between would lead it out. Accepted gap: a folder of the project with a link in it.
    const uint64_t make_symlink = 1ULL << 12;
    const uint64_t refer = 1ULL << 13;
    const struct scoped_ruleset policy = {
        .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE | make_symlink | refer,
        .handled_access_net = bind_tcp | connect_tcp,
        .scoped = (1ULL << 0) | (1ULL << 1), // abstract UNIX sockets and signals on ABI 6+
    };
    size_t policy_size = abi >= 6 ? sizeof(policy) : offsetof(struct scoped_ruleset, scoped);
    int rules = (int)syscall(__NR_landlock_create_ruleset, &policy, policy_size, 0);
    if (rules < 0) return -1;

    for (int i = 0; i < count; i++) {
        char loader[128];
        int fd = open(programs[i], O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0) return -1;
        if (read_interpreter(fd, loader, sizeof(loader)) < 0) {
            close(fd);
            errno = ENOEXEC;
            return -1;
        }
        int result = add_exec_rule(rules, fd);
        close(fd);
        if (result < 0) return -1;
        if (!loader[0]) continue;
        if (!trusted_interpreter(loader)) {
            errno = ENOEXEC;
            return -1;
        }
        fd = open(loader, O_RDONLY | O_CLOEXEC);
        if (fd < 0) return -1;
        result = add_exec_rule(rules, fd);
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
        { .allowed_access = connect_tcp, .port = port },
    };
    for (size_t i = 0; i < sizeof(network) / sizeof(network[0]); i++) {
        if (network[i].port == 0) continue;
        if (syscall(__NR_landlock_add_rule, rules, 2 /* LANDLOCK_RULE_NET_PORT */, &network[i], 0) < 0) return -1;
    }
    // Port 0 stands for a port the system picks, so no fixed port can be taken over.
    const struct { uint64_t allowed_access; uint64_t port; } any_port = { .allowed_access = bind_tcp, .port = 0 };
    if (listens && syscall(__NR_landlock_add_rule, rules, 2 /* LANDLOCK_RULE_NET_PORT */, &any_port, 0) < 0) return -1;
    if (syscall(__NR_landlock_restrict_self, rules, 0) < 0) return -1;
    return close(rules);
}

static int write_map(const char *path, const char *value) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t length = strlen(value);
    ssize_t written = write(fd, value, length);
    int result = close(fd);
    return written == (ssize_t)length ? result : -1;
}

static int enter_private_mount_namespace(void) {
    uid_t uid = getuid();
    gid_t gid = getgid();
    char mapping[64];
    if (uid == 0 || unshare(CLONE_NEWUSER) < 0) return -1;
    snprintf(mapping, sizeof(mapping), "%u %u 1\n", (unsigned)uid, (unsigned)uid);
    if (write_map("/proc/self/uid_map", mapping) < 0 ||
        write_map("/proc/self/setgroups", "deny") < 0) return -1;
    snprintf(mapping, sizeof(mapping), "%u %u 1\n", (unsigned)gid, (unsigned)gid);
    if (write_map("/proc/self/gid_map", mapping) < 0 || unshare(CLONE_NEWNS) < 0) return -1;
    return mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL);
}

static int make_noexec(const char *path) {
    if (mount(path, path, NULL, MS_BIND, NULL) < 0) return -1;
    const struct mount_attr attributes = {
        .attr_set = MOUNT_ATTR_NOEXEC | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV,
    };
    return (int)syscall(__NR_mount_setattr, AT_FDCWD, path, 0, &attributes, sizeof(attributes));
}

static int start_bwrap(int argc, char **argv) {
    if (enter_private_mount_namespace() < 0) return -1;

    // Keep trusted executables on separate read-only binds even when their installs
    // live below the provider state mount, which is made noexec next.
    int i = 2;
    for (; i + 1 < argc && strcmp(argv[i], "--") != 0; i += 2) {
        if (mount(argv[i], argv[i + 1], NULL, MS_BIND, NULL) < 0) return -1;
    }
    if (i + 1 >= argc || strcmp(argv[i++], "--") != 0) return -1;
    for (; i < argc && strcmp(argv[i], "--") != 0; i++) {
        if (make_noexec(argv[i]) < 0) return -1;
    }
    if (i + 1 >= argc || strcmp(argv[i + 1], "/usr/bin/bwrap") != 0) return -1;

    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct empty_caps[2] = {{0}};
    if (syscall(__NR_capset, &header, empty_caps) < 0 ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return -1;
    execv(argv[i + 1], argv + i + 1);
    return -1;
}

static int can_listen(uint16_t port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    const struct sockaddr_in address = {
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    int result = fd >= 0 && bind(fd, (const struct sockaddr *)&address, sizeof(address)) == 0 && listen(fd, 1) == 0;
    if (fd >= 0) close(fd);
    return result;
}

static int probe(const char *blocked, const char *decoy, const char *temp, int listens) {
    if (open(decoy, O_RDONLY | O_CLOEXEC) >= 0 || access("/mnt", F_OK) == 0 || access("/init", F_OK) == 0) return 1;
    if (access(blocked, R_OK) != 0) return 2;
    if (open("/outside-write", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600) >= 0 ||
        open("/tmp/outside-write", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600) >= 0) return 3;
    if (socket(AF_VSOCK, SOCK_STREAM, 0) >= 0 || errno != EPERM) return 8;
    if (socket(AF_UNIX, SOCK_STREAM, 0) >= 0 || errno != EPERM) return 9;
    if (socket(AF_INET, SOCK_STREAM, PROTOCOL_MPTCP) >= 0 || errno != EPROTONOSUPPORT) return 10;
    if (can_listen(0) != listens || can_listen(45997)) return 11;
    if (!listens) {
        int unbound = socket(AF_INET, SOCK_STREAM, 0);
        if (unbound < 0 || listen(unbound, 1) == 0) return 12;
        close(unbound);
    }
    int dir = open(temp, O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    if (dir < 0) return 4;
    int fd = openat(dir, "write-probe", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return 5;
    close(fd);
    if (unlinkat(dir, "write-probe", 0) < 0) return 6;
    if (symlinkat(decoy, dir, "link-probe") == 0 || errno != EACCES) return 13;
    close(dir);

    char *const args[] = {(char *)blocked, NULL};
    execv(blocked, args);
    if (errno != EACCES && errno != EPERM) return 7;
    puts("pool confinement probe passed");
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 5) return 125;
    if (strcmp(argv[1], "--sandbox") == 0) {
        start_bwrap(argc, argv);
        perror("Agent pool mount setup");
        return 125;
    }
    char *end;
    unsigned long port = strtoul(argv[1], &end, 10);
    if (end == argv[1] || *end || port > 65535) return 125;
    int listens = strcmp(argv[2], "listen") == 0;
    if (!listens && strcmp(argv[2], "no-listen") != 0) return 125;
    int first_program = 3;
    for (; first_program < argc && strcmp(argv[first_program], "--") != 0; first_program++) {
        struct statvfs mount_info;
        if (statvfs(argv[first_program], &mount_info) < 0 || !(mount_info.f_flag & ST_NOEXEC)) {
            fprintf(stderr, "Agent pool requires noexec on every writable mount.\n");
            return 125;
        }
    }
    first_program++;
    int separator = first_program;
    while (separator < argc && strcmp(argv[separator], "--") != 0) separator++;
    if (separator + 1 >= argc) return 125;
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
        restrict_execution(argv + first_program, separator - first_program, port, listens) < 0 ||
        restrict_system_calls(listens) < 0) {
        perror("Agent pool sandbox setup");
        return 125;
    }

    char **command = argv + separator + 1;
    if (strcmp(command[0], "--probe") == 0 && argc == separator + 5) {
        return probe(command[1], command[2], command[3], listens);
    }
    execv(command[0], command);
    perror("Agent pool exec");
    return 126;
}
