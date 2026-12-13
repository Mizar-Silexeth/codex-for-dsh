#define _DARWIN_C_SOURCE

#include <errno.h>
#include <limits.h>
#include <libproc.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/proc_info.h>
#include <sys/types.h>
#include <unistd.h>

struct process_record {
  pid_t pid;
  pid_t ppid;
  uid_t uid;
  gid_t rgid;
  gid_t gid;
  gid_t svgid;
  char comm[MAXCOMLEN + 1];
  bool included;
};

struct check_report {
  pid_t root_pid;
  gid_t expected_gid;
  bool ok;
  char error[256];
  struct process_record *processes;
  size_t process_count;
  size_t included_count;
  size_t unverifiable_count;
};

static void usage(void) {
  fprintf(stderr, "usage: gidcheck --root-pid <pid> --expected-gid <gid> --json\n");
}

static int parse_pid(const char *text, pid_t *value) {
  if (text[0] == '-') return -1;
  errno = 0;
  char *end = NULL;
  unsigned long parsed = strtoul(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || parsed <= 1 || parsed > INT_MAX) return -1;
  *value = (pid_t)parsed;
  return 0;
}

static int parse_gid(const char *text, gid_t *value) {
  if (text[0] == '-') return -1;
  errno = 0;
  char *end = NULL;
  unsigned long parsed = strtoul(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || parsed > UINT_MAX) return -1;
  *value = (gid_t)parsed;
  return 0;
}

static int parse_arguments(int argc, char **argv, pid_t *root_pid, gid_t *expected_gid) {
  bool have_root = false;
  bool have_gid = false;
  bool have_json = false;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--root-pid") == 0 && !have_root && i + 1 < argc) {
      if (parse_pid(argv[++i], root_pid) != 0) return -1;
      have_root = true;
    } else if (strcmp(argv[i], "--expected-gid") == 0 && !have_gid && i + 1 < argc) {
      if (parse_gid(argv[++i], expected_gid) != 0) return -1;
      have_gid = true;
    } else if (strcmp(argv[i], "--json") == 0 && !have_json) {
      have_json = true;
    } else {
      return -1;
    }
  }

  return have_root && have_gid && have_json ? 0 : -1;
}

static int list_process_ids(pid_t **pids_out, size_t *count_out) {
  for (int attempt = 0; attempt < 3; attempt++) {
    errno = 0;
    int required_bytes = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
    if (required_bytes <= 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if ((required_bytes % (int)sizeof(pid_t)) != 0) return -1;

    size_t capacity = (size_t)required_bytes / sizeof(pid_t);
    pid_t *pids = calloc(capacity, sizeof(*pids));
    if (pids == NULL) return -1;

    errno = 0;
    int returned_bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, required_bytes);
    if (returned_bytes < 0) {
      int saved_errno = errno;
      free(pids);
      if (saved_errno == EINTR) continue;
      errno = saved_errno;
      return -1;
    }
    if (returned_bytes == 0 || (returned_bytes % (int)sizeof(pid_t)) != 0 || returned_bytes > required_bytes) {
      free(pids);
      return -1;
    }

    *pids_out = pids;
    *count_out = (size_t)returned_bytes / sizeof(pid_t);
    return 0;
  }
  errno = EAGAIN;
  return -1;
}

static int list_child_pids(pid_t parent_pid, pid_t **pids_out, size_t *count_out) {
  for (int attempt = 0; attempt < 3; attempt++) {
    errno = 0;
    int required_bytes = proc_listpids(PROC_PPID_ONLY, (uint32_t)parent_pid, NULL, 0);
    if (required_bytes < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (required_bytes == 0) {
      *pids_out = NULL;
      *count_out = 0;
      return 0;
    }
    if ((required_bytes % (int)sizeof(pid_t)) != 0) return -1;

    size_t capacity = (size_t)required_bytes / sizeof(pid_t);
    pid_t *pids = calloc(capacity, sizeof(*pids));
    if (pids == NULL) return -1;

    errno = 0;
    int returned_bytes = proc_listpids(PROC_PPID_ONLY, (uint32_t)parent_pid, pids, required_bytes);
    if (returned_bytes < 0) {
      int saved_errno = errno;
      free(pids);
      if (saved_errno == EINTR) continue;
      errno = saved_errno;
      return -1;
    }
    if ((returned_bytes % (int)sizeof(pid_t)) != 0 || returned_bytes > required_bytes) {
      free(pids);
      return -1;
    }

    *pids_out = pids;
    *count_out = (size_t)returned_bytes / sizeof(pid_t);
    return 0;
  }
  errno = EAGAIN;
  return -1;
}

static int read_process_record(pid_t pid, struct process_record *record) {
  struct proc_bsdinfo info;
  errno = 0;
  int result = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info));
  if (result != (int)sizeof(info)) {
    if (result == 0 && errno == ESRCH) return 1;
    return -1;
  }
  if (info.pbi_pid != (uint32_t)pid) return -1;

  memset(record, 0, sizeof(*record));
  record->pid = pid;
  record->ppid = (pid_t)info.pbi_ppid;
  record->uid = info.pbi_uid;
  record->rgid = info.pbi_rgid;
  record->gid = info.pbi_gid;
  record->svgid = info.pbi_svgid;
  size_t comm_length = strnlen(info.pbi_comm, MAXCOMLEN);
  memcpy(record->comm, info.pbi_comm, comm_length);
  record->comm[comm_length] = '\0';
  return 0;
}

static bool record_matches_any_gid(const struct process_record *record, gid_t expected_gid) {
  return record->rgid == expected_gid || record->gid == expected_gid || record->svgid == expected_gid;
}

static bool record_gids_match(const struct process_record *record, gid_t expected_gid) {
  return record->rgid == expected_gid && record->gid == expected_gid && record->svgid == expected_gid;
}

static int compare_records_by_pid(const void *left, const void *right) {
  const struct process_record *a = left;
  const struct process_record *b = right;
  if (a->pid < b->pid) return -1;
  if (a->pid > b->pid) return 1;
  return 0;
}

static int verify_direct_children(struct check_report *report) {
  for (size_t i = 0; i < report->process_count; i++) {
    if (!report->processes[i].included) continue;
    pid_t *children = NULL;
    size_t child_count = 0;
    if (list_child_pids(report->processes[i].pid, &children, &child_count) != 0) {
      snprintf(report->error, sizeof(report->error), "child enumeration failed for pid %d: %s",
               (int)report->processes[i].pid, strerror(errno));
      return 66;
    }
    for (size_t j = 0; j < child_count; j++) {
      bool found = false;
      for (size_t k = 0; k < report->process_count; k++) {
        if (report->processes[k].included && report->processes[k].pid == children[j]) {
          found = true;
          break;
        }
      }
      if (!found) {
        int parent_pid = (int)report->processes[i].pid;
        int child_pid = (int)children[j];
        free(children);
        snprintf(report->error, sizeof(report->error),
                 "child pid %d of pid %d is missing from the snapshot", child_pid, parent_pid);
        return 66;
      }
    }
    free(children);
  }
  return 0;
}

static int build_report(struct check_report *report) {
  pid_t *pids = NULL;
  size_t pid_count = 0;
  if (list_process_ids(&pids, &pid_count) != 0) {
    snprintf(report->error, sizeof(report->error), "process enumeration failed: %s", strerror(errno));
    return 66;
  }

  report->processes = calloc(pid_count, sizeof(*report->processes));
  if (report->processes == NULL) {
    free(pids);
    snprintf(report->error, sizeof(report->error), "process allocation failed: %s", strerror(errno));
    return 66;
  }

  for (size_t i = 0; i < pid_count; i++) {
    struct process_record record;
    int result = read_process_record(pids[i], &record);
    if (result < 0) {
      int failed_pid = (int)pids[i];
      int saved_errno = errno;
      if (failed_pid == (int)report->root_pid) {
        free(pids);
        snprintf(report->error, sizeof(report->error), "process info failed for root pid %d: %s",
                 failed_pid, strerror(saved_errno));
        return 66;
      }
      if (saved_errno == EPERM || saved_errno == EACCES) continue;
      free(pids);
      snprintf(report->error, sizeof(report->error), "process info failed for pid %d: %s",
               failed_pid, strerror(saved_errno));
      return 66;
    }
    if (result == 1) continue;
    report->processes[report->process_count++] = record;
  }
  free(pids);

  size_t root_index = report->process_count;
  for (size_t i = 0; i < report->process_count; i++) {
    if (report->processes[i].pid == report->root_pid) {
      root_index = i;
      break;
    }
  }
  if (root_index == report->process_count) {
    snprintf(report->error, sizeof(report->error), "root pid %d was not found", (int)report->root_pid);
    return 65;
  }

  report->processes[root_index].included = true;
  report->included_count = 1;
  bool changed = true;
  while (changed) {
    changed = false;
    for (size_t i = 0; i < report->process_count; i++) {
      if (report->processes[i].included) continue;
      for (size_t j = 0; j < report->process_count; j++) {
        if (report->processes[j].included && report->processes[j].pid == report->processes[i].ppid) {
          report->processes[i].included = true;
          report->included_count++;
          changed = true;
          break;
        }
      }
    }
  }

  int verify_result = verify_direct_children(report);
  if (verify_result != 0) return verify_result;
  verify_result = verify_direct_children(report);
  if (verify_result != 0) return verify_result;

  for (size_t i = 0; i < report->process_count; i++) {
    if (!report->processes[i].included) continue;
    struct proc_bsdinfo fresh;
    errno = 0;
    int result = proc_pidinfo(report->processes[i].pid, PROC_PIDTBSDINFO, 0, &fresh, (int)sizeof(fresh));
    if (result != (int)sizeof(fresh)) {
      snprintf(report->error, sizeof(report->error), "process disappeared during check: pid %d",
               (int)report->processes[i].pid);
      return 66;
    }
    if (fresh.pbi_pid != (uint32_t)report->processes[i].pid ||
        fresh.pbi_ppid != (uint32_t)report->processes[i].ppid ||
        fresh.pbi_uid != report->processes[i].uid ||
        fresh.pbi_rgid != report->processes[i].rgid ||
        fresh.pbi_gid != report->processes[i].gid ||
        fresh.pbi_svgid != report->processes[i].svgid) {
      snprintf(report->error, sizeof(report->error), "process identity changed during check: pid %d",
               (int)report->processes[i].pid);
      return 66;
    }
  }

  qsort(report->processes, report->process_count, sizeof(*report->processes), compare_records_by_pid);
  return 0;
}

static void print_json_string(const char *value) {
  putchar('"');
  for (const unsigned char *cursor = (const unsigned char *)value; *cursor != '\0'; cursor++) {
    switch (*cursor) {
      case '"': fputs("\\\"", stdout); break;
      case '\\': fputs("\\\\", stdout); break;
      case '\b': fputs("\\b", stdout); break;
      case '\f': fputs("\\f", stdout); break;
      case '\n': fputs("\\n", stdout); break;
      case '\r': fputs("\\r", stdout); break;
      case '\t': fputs("\\t", stdout); break;
      default:
        if (*cursor < 0x20 || *cursor >= 0x7f) printf("\\u%04x", (unsigned int)*cursor);
        else putchar((int)*cursor);
    }
  }
  putchar('"');
}

static void print_report(const struct check_report *report) {
  printf("{\"root_pid\":%d,\"expected_gid\":%lu,\"ok\":%s",
         (int)report->root_pid, (unsigned long)report->expected_gid, report->ok ? "true" : "false");
  if (!report->ok) {
    fputs(",\"error\":", stdout);
    print_json_string(report->error);
  }
  fputs(",\"processes\":[", stdout);
  bool first = true;
  for (size_t i = 0; i < report->process_count; i++) {
    if (!report->processes[i].included) continue;
    if (!first) putchar(',');
    first = false;
    printf("{\"pid\":%d,\"ppid\":%d,\"uid\":%lu,\"rgid\":%lu,\"gid\":%lu,\"svgid\":%lu,\"comm\":",
           (int)report->processes[i].pid, (int)report->processes[i].ppid,
           (unsigned long)report->processes[i].uid, (unsigned long)report->processes[i].rgid,
           (unsigned long)report->processes[i].gid, (unsigned long)report->processes[i].svgid);
    print_json_string(report->processes[i].comm);
    putchar('}');
  }
  fputs("]}\n", stdout);
}

static int finalize_gid_report(struct check_report *report) {
  if (report->unverifiable_count != 0) {
    snprintf(report->error, sizeof(report->error),
             "cannot complete gid scan: %zu process pid entries are unverifiable",
             report->unverifiable_count);
    return 66;
  }
  if (report->process_count != 0) {
    snprintf(report->error, sizeof(report->error), "processes still use gid %lu",
             (unsigned long)report->expected_gid);
    return 67;
  }
  return 0;
}

static int build_gid_report(struct check_report *report) {
  pid_t *pids = NULL;
  size_t pid_count = 0;
  if (list_process_ids(&pids, &pid_count) != 0) {
    snprintf(report->error, sizeof(report->error), "process enumeration failed: %s", strerror(errno));
    return 66;
  }

  report->processes = calloc(pid_count, sizeof(*report->processes));
  if (report->processes == NULL) {
    free(pids);
    snprintf(report->error, sizeof(report->error), "process allocation failed: %s", strerror(errno));
    return 66;
  }

  for (size_t i = 0; i < pid_count; i++) {
    struct process_record record;
    int result = read_process_record(pids[i], &record);
    if (result < 0) {
      int saved_errno = errno;
      if (saved_errno == EPERM || saved_errno == EACCES) {
        report->unverifiable_count++;
        continue;
      }
      int failed_pid = (int)pids[i];
      free(pids);
      snprintf(report->error, sizeof(report->error), "process info failed for pid %d: %s",
               failed_pid, strerror(saved_errno));
      return 66;
    }
    if (result == 1) continue;
    if (record_matches_any_gid(&record, report->expected_gid)) {
      report->processes[report->process_count++] = record;
    }
  }
  free(pids);

  qsort(report->processes, report->process_count, sizeof(*report->processes), compare_records_by_pid);
  return finalize_gid_report(report);
}

static void print_gid_report(const struct check_report *report) {
  printf("{\"expected_gid\":%lu,\"ok\":%s,\"unverifiable_pids\":%zu",
         (unsigned long)report->expected_gid, report->ok ? "true" : "false",
         report->unverifiable_count);
  if (!report->ok) {
    fputs(",\"error\":", stdout);
    print_json_string(report->error);
  }
  fputs(",\"processes\":[", stdout);
  for (size_t i = 0; i < report->process_count; i++) {
    if (i != 0) putchar(',');
    printf("{\"pid\":%d,\"ppid\":%d,\"uid\":%lu,\"rgid\":%lu,\"gid\":%lu,\"svgid\":%lu,\"comm\":",
           (int)report->processes[i].pid, (int)report->processes[i].ppid,
           (unsigned long)report->processes[i].uid, (unsigned long)report->processes[i].rgid,
           (unsigned long)report->processes[i].gid, (unsigned long)report->processes[i].svgid);
    print_json_string(report->processes[i].comm);
    putchar('}');
  }
  fputs("]}\n", stdout);
}

static int print_self_report(void) {
  struct proc_bsdinfo info;
  errno = 0;
  int result = proc_pidinfo(getpid(), PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info));
  if (result != (int)sizeof(info)) {
    fprintf(stderr, "gidcheck: cannot read real/effective/saved credentials: %s\n", strerror(errno));
    return 70;
  }
  printf("{\"ok\":true,\"pid\":%ld,\"ruid\":%lu,\"euid\":%lu,\"svuid\":%lu,"
         "\"rgid\":%lu,\"egid\":%lu,\"svgid\":%lu}\n",
         (long)getpid(), (unsigned long)info.pbi_ruid, (unsigned long)info.pbi_uid,
         (unsigned long)info.pbi_svuid, (unsigned long)info.pbi_rgid, (unsigned long)info.pbi_gid,
         (unsigned long)info.pbi_svgid);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 &&
      ((strcmp(argv[1], "--self") == 0 && strcmp(argv[2], "--json") == 0) ||
       (strcmp(argv[1], "--json") == 0 && strcmp(argv[2], "--self") == 0))) {
    return print_self_report();
  }

  if (argc == 4 &&
      ((strcmp(argv[1], "--gid") == 0 && strcmp(argv[3], "--json") == 0) ||
       (strcmp(argv[1], "--json") == 0 && strcmp(argv[3], "--gid") == 0))) {
    const char *gid_text = argv[2];
    struct check_report report;
    memset(&report, 0, sizeof(report));
    if (parse_gid(gid_text, &report.expected_gid) != 0) {
      usage();
      return 64;
    }
    int result = build_gid_report(&report);
    report.ok = result == 0;
    print_gid_report(&report);
    free(report.processes);
    return result;
  }

  struct check_report report;
  memset(&report, 0, sizeof(report));

  if (parse_arguments(argc, argv, &report.root_pid, &report.expected_gid) != 0) {
    usage();
    return 64;
  }

  int result = build_report(&report);
  if (result != 0) {
    report.ok = false;
    print_report(&report);
    free(report.processes);
    return result;
  }

  for (size_t i = 0; i < report.process_count; i++) {
    if (report.processes[i].included && !record_gids_match(&report.processes[i], report.expected_gid)) {
      report.ok = false;
      snprintf(report.error, sizeof(report.error), "process tree gid mismatch at pid %d",
               (int)report.processes[i].pid);
      print_report(&report);
      free(report.processes);
      return 67;
    }
  }

  report.ok = true;
  print_report(&report);
  free(report.processes);
  return 0;
}
