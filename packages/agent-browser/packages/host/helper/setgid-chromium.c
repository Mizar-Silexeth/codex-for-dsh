#define _DARWIN_C_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <libproc.h>
#include <mach-o/dyld.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef EXPECTED_UID
#error "EXPECTED_UID must be defined at compile time"
#endif

#ifndef EXPECTED_GID
#error "EXPECTED_GID must be defined at compile time"
#endif

#ifndef CHROMIUM_ALLOWLIST_PATH
#define CHROMIUM_ALLOWLIST_PATH "/usr/local/libexec/dsh-agent-browser/chromium-allowlist.txt"
#endif

#ifdef DSH_FIREWALL_TESTING
#ifndef DSH_FIREWALL_TEST_LAUNCHER_UID
#error "DSH_FIREWALL_TEST_LAUNCHER_UID must be defined for test builds"
#endif
#ifndef DSH_FIREWALL_TEST_ALLOWLIST_UID
#error "DSH_FIREWALL_TEST_ALLOWLIST_UID must be defined for test builds"
#endif
#ifndef DSH_FIREWALL_TEST_LAUNCHER_MODE
#define DSH_FIREWALL_TEST_LAUNCHER_MODE 0755
#endif
#define LAUNCHER_OWNER_UID ((uid_t)DSH_FIREWALL_TEST_LAUNCHER_UID)
#define ALLOWLIST_OWNER_UID ((uid_t)DSH_FIREWALL_TEST_ALLOWLIST_UID)
#define REQUIRED_LAUNCHER_MODE DSH_FIREWALL_TEST_LAUNCHER_MODE
#else
#define LAUNCHER_OWNER_UID ((uid_t)0)
#define ALLOWLIST_OWNER_UID ((uid_t)0)
#define REQUIRED_LAUNCHER_MODE 02755
#endif

#define MAX_ALLOWLIST_ENTRIES 256

extern char **environ;

struct allowlist_entry {
  char *path;
};

static int fail_message(const char *message) {
  fprintf(stderr, "chromium-launcher: %s\n", message);
  return 65;
}

static int fail_errno(const char *operation) {
  int saved_errno = errno;
  fprintf(stderr, "chromium-launcher: %s: %s\n", operation, strerror(saved_errno));
  return 65;
}

static bool name_equals(const char *name, size_t length, const char *expected) {
  return strlen(expected) == length && memcmp(name, expected, length) == 0;
}

static bool environment_name_is_dangerous(const char *name, size_t length) {
  if (length >= 5 && memcmp(name, "DYLD_", 5) == 0) return true;
  if (length >= 3 && memcmp(name, "LD_", 3) == 0) return true;

  static const char *const exact_names[] = {
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONHOME",
    "RUBYOPT",
    "RUBYLIB",
    "PERL5OPT",
    "PERL5LIB",
    "BASH_ENV",
    "ENV",
    "SHELLOPTS",
    "BASHOPTS",
    "GCONV_PATH",
    "LOCPATH",
    "NLSPATH",
    "SSH_ASKPASS",
  };
  for (size_t i = 0; i < sizeof(exact_names) / sizeof(exact_names[0]); i++) {
    if (name_equals(name, length, exact_names[i])) return true;
  }
  return false;
}

static int scrub_environment(void) {
  size_t input_count = 0;
  while (environ[input_count] != NULL) input_count++;

  char **filtered = calloc(input_count + 1, sizeof(*filtered));
  if (filtered == NULL) return fail_errno("calloc environment");

  size_t output_count = 0;
  for (size_t i = 0; i < input_count; i++) {
    char *entry = environ[i];
    const char *equals = strchr(entry, '=');
    if (equals == NULL || equals == entry) continue;
    size_t name_length = (size_t)(equals - entry);
    if (environment_name_is_dangerous(entry, name_length)) continue;
    filtered[output_count++] = entry;
  }
  filtered[output_count] = NULL;
  environ = filtered;
  return 0;
}

static int close_extra_file_descriptors(int preserved_fd) {
  DIR *directory = opendir("/dev/fd");
  if (directory == NULL) return fail_errno("opendir /dev/fd");

  int directory_fd = dirfd(directory);
  if (directory_fd < 0) {
    int saved_errno = errno;
    closedir(directory);
    errno = saved_errno;
    return fail_errno("dirfd /dev/fd");
  }

  int result = 0;
  errno = 0;
  for (;;) {
    struct dirent *entry = readdir(directory);
    if (entry == NULL) {
      if (errno != 0) result = fail_errno("readdir /dev/fd");
      break;
    }

    if (entry->d_name[0] == '\0') continue;
    bool all_digits = true;
    for (const char *cursor = entry->d_name; *cursor != '\0'; cursor++) {
      if (*cursor < '0' || *cursor > '9') {
        all_digits = false;
        break;
      }
    }
    if (!all_digits) continue;

    char *end = NULL;
    long descriptor = strtol(entry->d_name, &end, 10);
    if (end == entry->d_name || *end != '\0' || descriptor < 0 || descriptor > INT_MAX) continue;
    if (descriptor <= 4 || descriptor == directory_fd || descriptor == preserved_fd) continue;
    if (close((int)descriptor) != 0 && errno != EBADF) {
      result = fail_errno("close inherited descriptor");
      break;
    }
    errno = 0;
  }

  if (closedir(directory) != 0 && result == 0) result = fail_errno("closedir /dev/fd");
  return result;
}

static int parse_helper_pid(const char *text, pid_t *value) {
  if (text[0] == '-') return -1;
  errno = 0;
  char *end = NULL;
  unsigned long parsed = strtoul(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || parsed <= 1 || parsed > INT_MAX) return -1;
  *value = (pid_t)parsed;
  return 0;
}

static int validate_helper_parent(pid_t expected_parent_pid) {
  pid_t actual_parent_pid = getppid();
  if (actual_parent_pid == expected_parent_pid) return 0;

  char parent_path[PATH_MAX];
  parent_path[0] = '\0';
  if (proc_pidpath(actual_parent_pid, parent_path, sizeof(parent_path)) <= 0) {
    snprintf(parent_path, sizeof(parent_path), "%s", "unknown");
  }
  fprintf(stderr,
          "chromium-launcher: helper parent pid mismatch (expected %d, actual %d, path=%s)\n",
          (int)expected_parent_pid, (int)actual_parent_pid, parent_path);
  return 65;
}

static int validate_process_identity(void) {
  if (EXPECTED_UID == 0) return fail_message("EXPECTED_UID root is forbidden");
  if (getuid() != (uid_t)EXPECTED_UID || geteuid() != (uid_t)EXPECTED_UID) {
    return fail_message("real/effective uid mismatch");
  }
  if (getegid() != (gid_t)EXPECTED_GID) return fail_message("effective gid mismatch");
  return 0;
}

static int validate_launcher_file(void) {
  char executable_path[PATH_MAX];
  uint32_t size = sizeof(executable_path);
  if (_NSGetExecutablePath(executable_path, &size) != 0) {
    return fail_message("cannot determine launcher path");
  }

  struct stat original_info;
  if (lstat(executable_path, &original_info) != 0) return fail_errno("lstat launcher");
  if (S_ISLNK(original_info.st_mode)) return fail_message("launcher path is a symlink");

  char canonical_path[PATH_MAX];
  if (realpath(executable_path, canonical_path) == NULL) return fail_errno("realpath launcher");

  struct stat info;
  if (lstat(canonical_path, &info) != 0) return fail_errno("lstat launcher");
  if (!S_ISREG(info.st_mode)) return fail_message("launcher is not a regular file");
  if (info.st_uid != LAUNCHER_OWNER_UID) return fail_message("launcher owner mismatch");
  if (info.st_gid != (gid_t)EXPECTED_GID) return fail_message("launcher group mismatch");
  if ((info.st_mode & 07777) != REQUIRED_LAUNCHER_MODE) {
    fprintf(stderr, "chromium-launcher: launcher mode must be %04o\n",
            (unsigned int)REQUIRED_LAUNCHER_MODE);
    return 65;
  }
  return 0;
}

static char *trim_line(char *line, ssize_t length) {
  while (length > 0 && (line[length - 1] == '\n' || line[length - 1] == '\r' ||
                        line[length - 1] == ' ' || line[length - 1] == '\t')) {
    line[--length] = '\0';
  }
  char *start = line;
  while (*start == ' ' || *start == '\t') start++;
  return start;
}

static int load_allowlist(struct allowlist_entry *entries, size_t *entry_count) {
  int descriptor = open(CHROMIUM_ALLOWLIST_PATH, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (descriptor < 0) return fail_errno("open Chromium allowlist");

  struct stat info;
  if (fstat(descriptor, &info) != 0) {
    int saved_errno = errno;
    close(descriptor);
    errno = saved_errno;
    return fail_errno("fstat Chromium allowlist");
  }
  if (!S_ISREG(info.st_mode)) {
    close(descriptor);
    return fail_message("Chromium allowlist is not a regular file");
  }
  if (info.st_uid != ALLOWLIST_OWNER_UID) {
    close(descriptor);
    return fail_message("Chromium allowlist owner mismatch");
  }
  if ((info.st_mode & 0022) != 0 || (info.st_mode & 0111) != 0) {
    close(descriptor);
    return fail_message("Chromium allowlist has unsafe permissions");
  }

  FILE *stream = fdopen(descriptor, "r");
  if (stream == NULL) {
    int saved_errno = errno;
    close(descriptor);
    errno = saved_errno;
    return fail_errno("fdopen Chromium allowlist");
  }

  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  int result = 0;
  *entry_count = 0;
  while ((length = getline(&line, &capacity, stream)) >= 0) {
    if (memchr(line, '\0', (size_t)length) != NULL) {
      result = fail_message("Chromium allowlist contains a NUL byte");
      break;
    }
    char *entry = trim_line(line, length);
    if (*entry == '\0' || *entry == '#') continue;
    if (*entry != '/') {
      result = fail_message("Chromium allowlist contains a relative path");
      break;
    }
    if (*entry_count >= MAX_ALLOWLIST_ENTRIES) {
      result = fail_message("Chromium allowlist has too many entries");
      break;
    }

    char canonical_path[PATH_MAX];
    if (realpath(entry, canonical_path) == NULL) {
      result = fail_errno("realpath allowlist entry");
      break;
    }
    struct stat executable_info;
    if (lstat(canonical_path, &executable_info) != 0) {
      result = fail_errno("lstat allowlist entry");
      break;
    }
    if (!S_ISREG(executable_info.st_mode) || (executable_info.st_mode & 0111) == 0) {
      result = fail_message("allowlist entry is not an executable regular file");
      break;
    }

    entries[*entry_count].path = strdup(canonical_path);
    if (entries[*entry_count].path == NULL) {
      result = fail_errno("strdup allowlist entry");
      break;
    }
    (*entry_count)++;
  }

  if (result == 0 && ferror(stream)) result = fail_errno("read Chromium allowlist");
  free(line);
  if (fclose(stream) != 0 && result == 0) result = fail_errno("close Chromium allowlist");
  return result;
}

static int validate_chromium_path(const char *requested_path, char canonical_path[PATH_MAX],
                                  const struct allowlist_entry *entries, size_t entry_count,
                                  int *opened_fd) {
  if (requested_path[0] != '/') return fail_message("Chromium path must be absolute");
  if (strlen(requested_path) >= PATH_MAX) return fail_message("Chromium path is too long");
  if (realpath(requested_path, canonical_path) == NULL) return fail_errno("realpath Chromium");

  struct stat info;
  if (lstat(canonical_path, &info) != 0) return fail_errno("lstat Chromium");
  if (!S_ISREG(info.st_mode) || (info.st_mode & 0111) == 0) {
    return fail_message("Chromium is not an executable regular file");
  }

  bool allowed = false;
  for (size_t i = 0; i < entry_count; i++) {
    if (strcmp(entries[i].path, canonical_path) == 0) {
      allowed = true;
      break;
    }
  }
  if (!allowed) return fail_message("Chromium path is not allowlisted");

  int descriptor = open(canonical_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (descriptor < 0) return fail_errno("open Chromium");
  struct stat opened_info;
  if (fstat(descriptor, &opened_info) != 0) {
    int saved_errno = errno;
    close(descriptor);
    errno = saved_errno;
    return fail_errno("fstat Chromium");
  }
  if (!S_ISREG(opened_info.st_mode) || (opened_info.st_mode & 0111) == 0 ||
      opened_info.st_dev != info.st_dev || opened_info.st_ino != info.st_ino) {
    close(descriptor);
    return fail_message("Chromium changed while opening");
  }
  *opened_fd = descriptor;
  return 0;
}

static int verify_open_chromium(int descriptor, const char *canonical_path) {
  struct stat opened_info;
  struct stat current_info;
  if (fstat(descriptor, &opened_info) != 0) return fail_errno("fstat Chromium before exec");
  if (lstat(canonical_path, &current_info) != 0) return fail_errno("lstat Chromium before exec");
  if (!S_ISREG(opened_info.st_mode) || !S_ISREG(current_info.st_mode) ||
      opened_info.st_dev != current_info.st_dev || opened_info.st_ino != current_info.st_ino ||
      opened_info.st_mode != current_info.st_mode) {
    return fail_message("Chromium target changed before exec");
  }
  return 0;
}

static int lock_group(void) {
  gid_t expected_gid = getegid();
  if (setgid(expected_gid) != 0) return fail_errno("setgid");
  if (getgid() != expected_gid || getegid() != expected_gid) {
    return fail_message("gid lock verification failed");
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 4 || strcmp(argv[1], "--helper-pid") != 0) {
    fprintf(stderr, "usage: chromium-launcher --helper-pid <pid> <real-chromium-path> <args...>\n");
    return 64;
  }

  pid_t helper_pid;
  if (parse_helper_pid(argv[2], &helper_pid) != 0) {
    fprintf(stderr, "chromium-launcher: invalid helper pid\n");
    return 64;
  }

  int result = validate_helper_parent(helper_pid);
  if (result != 0) return result;
  result = validate_process_identity();
  if (result != 0) return result;
  result = validate_launcher_file();
  if (result != 0) return result;

  struct allowlist_entry entries[MAX_ALLOWLIST_ENTRIES];
  size_t entry_count = 0;
  result = load_allowlist(entries, &entry_count);
  if (result != 0) {
    for (size_t i = 0; i < entry_count; i++) free(entries[i].path);
    return result;
  }

  char chromium_path[PATH_MAX];
  int chromium_fd = -1;
  result = validate_chromium_path(argv[3], chromium_path, entries, entry_count, &chromium_fd);
  for (size_t i = 0; i < entry_count; i++) free(entries[i].path);
  if (result != 0) {
    if (chromium_fd >= 0) close(chromium_fd);
    return result;
  }

  result = scrub_environment();
  if (result != 0) return result;
  result = close_extra_file_descriptors(chromium_fd);
  if (result != 0) return result;
  result = lock_group();
  if (result != 0) return result;

  result = verify_open_chromium(chromium_fd, chromium_path);
  if (result != 0) {
    close(chromium_fd);
    return result;
  }

  size_t chromium_argc = (size_t)(argc - 3);
  char **chromium_argv = calloc(chromium_argc + 1, sizeof(*chromium_argv));
  if (chromium_argv == NULL) {
    int saved_errno = errno;
    close(chromium_fd);
    errno = saved_errno;
    return fail_errno("calloc Chromium argv");
  }
  chromium_argv[0] = chromium_path;
  for (size_t i = 1; i < chromium_argc; i++) chromium_argv[i] = argv[i + 3];
  chromium_argv[chromium_argc] = NULL;

  execv(chromium_path, chromium_argv);
  int saved_errno = errno;
  close(chromium_fd);
  free(chromium_argv);
  errno = saved_errno;
  return fail_errno("execv Chromium");
}
