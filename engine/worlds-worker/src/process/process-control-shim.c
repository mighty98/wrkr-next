/*
 * Worlds process control guest (LD_PRELOAD).
 *
 * Installs the clock and randomness cuts of a process world below any
 * language runtime, and counts every read so the execution receipt can say
 * whether the cut was installed and exercised. The reference behaviour is
 * packages/contracts/src/process-controls.mjs; the vectors in
 * packages/contracts/conformance/process-controls are the gate.
 *
 * It links against no libc: it is built -nostdlib, uses raw syscalls for its
 * own work and reaches the real libc functions only through dlsym(RTLD_NEXT),
 * so one build loads into glibc and musl processes alike. Statically linked
 * programs (Go, static musl) never load it; the host then sees loads == 0 and
 * reports the cut as not installed.
 *
 * Runtime guests loaded into the same process (the OpenSSL RAND provider)
 * draw their bytes through this guest's getrandom and record that they
 * installed themselves through worlds_runtime_guest(). A guest that
 * cannot call into native code (the Node crypto guest, plain JavaScript)
 * records itself by opening the state path with the suffix ".runtime-guest":
 * the open is answered here, never reaches the filesystem, and fails with
 * ENOENT after it is counted. A monotonic cut
 * announced as WORLDS_CLOCK_MONOTONIC=runtime is answered by a runtime
 * guest (the java agent); this guest then only counts monotonic reads.
 */
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>

#define EXPORT __attribute__((visibility("default")))
#define RTLD_NEXT ((void *)-1l)

#if defined(__x86_64__)
#define SYS_read 0
#define SYS_write 1
#define SYS_close 3
#define SYS_lseek 8
#define SYS_mmap 9
#define SYS_openat 257
#define SYS_clock_gettime 228
#define SYS_gettimeofday 96
#define SYS_getrandom 318
#define SYS_memfd_create 319
static long raw(long n, long a, long b, long c, long d, long e, long f) {
  long r;
  register long r10 __asm__("r10") = d, r8 __asm__("r8") = e, r9 __asm__("r9") = f;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
  return r;
}
#elif defined(__aarch64__)
#define SYS_read 63
#define SYS_write 64
#define SYS_close 57
#define SYS_lseek 62
#define SYS_mmap 222
#define SYS_openat 56
#define SYS_clock_gettime 113
#define SYS_gettimeofday 169
#define SYS_getrandom 278
#define SYS_memfd_create 279
static long raw(long n, long a, long b, long c, long d, long e, long f) {
  register long x8 __asm__("x8") = n, x0 __asm__("x0") = a, x1 __asm__("x1") = b, x2 __asm__("x2") = c, x3 __asm__("x3") = d, x4 __asm__("x4") = e, x5 __asm__("x5") = f;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
}
#else
#error "process control guest supports x86_64 and aarch64"
#endif

#define AT_FDCWD -100
#define O_RDWR 02
#define O_CLOEXEC 02000000
#define MFD_CLOEXEC 1U
#define PROT_RW 3
#define MAP_SHARED 1
#define RANDOM_DEVICE_BYTES (256 * 1024)
#define MONOTONIC_ORIGIN 1000000000LL

struct timespec_ { int64_t tv_sec; int64_t tv_nsec; };
struct timeval_ { int64_t tv_sec; int64_t tv_usec; };

/* Shared counter file layout: PROCESS_CONTROL_STATE in process-controls.mjs. */
struct state {
  char magic[8];
  uint64_t version, loads, wall_sequence;
  int64_t monotonic_base;
  uint64_t wall_reads, monotonic_reads, random_calls, random_offset, random_bytes, random_device_opens, monotonic_sequence;
  uint64_t runtime_loads;
  uint64_t runtime_random[3]; /* the Go runtime guest's counters */
  int64_t wall_shift; /* written by the host while the world runs; added to every wall answer */
};
_Static_assert(sizeof(struct state) == 136, "state layout");

extern void *dlsym(void *handle, const char *name);
extern int *__errno_location(void);
extern void *fdopen(int fd, const char *mode);

static struct state *S;
static char doorbell[544];
static int wall_controlled, monotonic_controlled, random_controlled;
static int64_t wall_start, step;
static uint64_t seed;

static size_t length_of(const char *text) { size_t n = 0; while (text[n]) n++; return n; }
static int same(const char *a, const char *b) { while (*a && *a == *b) { a++; b++; } return *a == *b; }
static int prefix(const char *text, const char *head, const char **rest) {
  while (*head) { if (*text++ != *head++) return 0; }
  *rest = text;
  return 1;
}
static int number(const char *text, int64_t *out) {
  int64_t value = 0;
  if (!*text) return 0;
  for (; *text; text++) { if (*text < '0' || *text > '9') return 0; value = value * 10 + (*text - '0'); }
  *out = value;
  return 1;
}

__attribute__((constructor)) static void install(void) {
  static char environment[65536];
  char path[512] = {0};
  long fd = raw(SYS_openat, AT_FDCWD, (long)"/proc/self/environ", O_CLOEXEC, 0, 0, 0), size = 0;
  if (fd < 0) return;
  for (long got; size < (long)sizeof(environment) - 1 && (got = raw(SYS_read, fd, (long)(environment + size), sizeof(environment) - 1 - size, 0, 0, 0)) > 0;) size += got;
  raw(SYS_close, fd, 0, 0, 0, 0, 0);
  environment[size] = 0;
  int64_t value;
  for (const char *entry = environment; entry < environment + size; entry += length_of(entry) + 1) {
    const char *rest;
    if (prefix(entry, "WORLDS_PROCESS_STATE=", &rest)) { size_t n = 0; while (rest[n] && n < sizeof(path) - 1) { path[n] = rest[n]; n++; } }
    else if (prefix(entry, "WORLDS_CLOCK_WALL=", &rest) && number(rest, &value)) { wall_start = value; wall_controlled = 1; }
    else if (prefix(entry, "WORLDS_CLOCK_MONOTONIC=", &rest) && same(rest, "1")) monotonic_controlled = 1;
    else if (prefix(entry, "WORLDS_CLOCK_STEP=", &rest) && number(rest, &value)) step = value;
    else if (prefix(entry, "WORLDS_RANDOM_SEED=", &rest) && number(rest, &value) && value <= 4294967295LL) { seed = (uint64_t)value; random_controlled = 1; }
  }
  if (!path[0]) { wall_controlled = monotonic_controlled = random_controlled = 0; return; }
  fd = raw(SYS_openat, AT_FDCWD, (long)path, O_RDWR | O_CLOEXEC, 0, 0, 0);
  if (fd < 0) { wall_controlled = monotonic_controlled = random_controlled = 0; return; }
  long mapped = raw(SYS_mmap, 0, sizeof(struct state), PROT_RW, MAP_SHARED, fd, 0);
  raw(SYS_close, fd, 0, 0, 0, 0, 0);
  struct state *candidate = (struct state *)mapped;
  if (mapped < 0 && mapped > -4096) { wall_controlled = monotonic_controlled = random_controlled = 0; return; }
  for (int i = 0; i < 8; i++) if (candidate->magic[i] != "PWPROC01"[i]) { wall_controlled = monotonic_controlled = random_controlled = 0; return; }
  if (candidate->version != 1) { wall_controlled = monotonic_controlled = random_controlled = 0; return; }
  S = candidate;
  size_t n = length_of(path), m = 0;
  const char *suffix = ".runtime-guest";
  for (size_t i = 0; i < n; i++) doorbell[i] = path[i];
  while (suffix[m]) { doorbell[n + m] = suffix[m]; m++; }
  doorbell[n + m] = 0;
  __atomic_fetch_add(&S->loads, 1, __ATOMIC_SEQ_CST);
}

/* A runtime guest in this process installed itself. */
EXPORT void worlds_runtime_guest(void) { if (S) __atomic_fetch_add(&S->runtime_loads, 1, __ATOMIC_SEQ_CST); }

static void *real(const char *name, void **slot) {
  void *value = __atomic_load_n(slot, __ATOMIC_ACQUIRE);
  if (!value) { value = dlsym(RTLD_NEXT, name); __atomic_store_n(slot, value, __ATOMIC_RELEASE); }
  return value;
}
static long fail(long result) { if (result < 0 && result > -4096) { *__errno_location() = (int)-result; return -1; } return result; }

/* ---- clock ---------------------------------------------------------------- */

static int wall_clock(int id) { return id == 0 || id == 5 || id == 8 || id == 11; }
static int monotonic_clock(int id) { return id == 1 || id == 4 || id == 6 || id == 7 || id == 9; }
static int real_clock(int id, struct timespec_ *out) {
  static void *slot;
  int (*next)(int, struct timespec_ *) = real("clock_gettime", &slot);
  return next ? next(id, out) : (int)fail(raw(SYS_clock_gettime, id, (long)out, 0, 0, 0, 0));
}
static void set(struct timespec_ *out, int64_t ns) { out->tv_sec = ns / 1000000000LL; out->tv_nsec = ns % 1000000000LL; }
/* Returns 1 when the read was answered by the cut. */
static int controlled(int id, struct timespec_ *out) {
  if (!S || !out) return 0;
  if (wall_clock(id)) {
    __atomic_fetch_add(&S->wall_reads, 1, __ATOMIC_RELAXED);
    if (!wall_controlled) return 0;
    uint64_t n = __atomic_fetch_add(&S->wall_sequence, 1, __ATOMIC_SEQ_CST);
    set(out, wall_start + (int64_t)n * step + __atomic_load_n(&S->wall_shift, __ATOMIC_SEQ_CST));
    return 1;
  }
  if (monotonic_clock(id)) {
    __atomic_fetch_add(&S->monotonic_reads, 1, __ATOMIC_RELAXED);
    if (!monotonic_controlled) return 0;
    /* A fixed origin keeps absolute monotonic values (which runtimes fold
     * into DRBG nonces and hash seeds) deterministic. It lies below any real
     * uptime, so absolute kernel deadlines expire early instead of hanging. */
    __atomic_store_n(&S->monotonic_base, MONOTONIC_ORIGIN, __ATOMIC_RELAXED);
    int64_t origin = MONOTONIC_ORIGIN;
    uint64_t n = __atomic_fetch_add(&S->monotonic_sequence, 1, __ATOMIC_SEQ_CST);
    set(out, origin + (int64_t)n * step);
    return 1;
  }
  return 0;
}
EXPORT int clock_gettime(int id, struct timespec_ *out) { return controlled(id, out) ? 0 : real_clock(id, out); }
EXPORT int __clock_gettime(int id, struct timespec_ *out) { return clock_gettime(id, out); }
EXPORT int gettimeofday(struct timeval_ *out, void *zone) {
  struct timespec_ now;
  if (out && controlled(0, &now)) { out->tv_sec = now.tv_sec; out->tv_usec = now.tv_nsec / 1000; return 0; }
  static void *slot;
  int (*next)(struct timeval_ *, void *) = real("gettimeofday", &slot);
  return next ? next(out, zone) : (int)fail(raw(SYS_gettimeofday, (long)out, (long)zone, 0, 0, 0, 0));
}
EXPORT int64_t time(int64_t *out) {
  struct timespec_ now;
  if (!controlled(0, &now) && real_clock(0, &now) != 0) return -1;
  if (out) *out = now.tv_sec;
  return now.tv_sec;
}
EXPORT int timespec_get(struct timespec_ *out, int base) {
  if (base != 1) return 0;
  return clock_gettime(0, out) == 0 ? base : 0;
}

/* ---- randomness ------------------------------------------------------------ */

static uint64_t splitmix(uint64_t index) {
  uint64_t z = seed + (index + 1) * 0x9e3779b97f4a7c15ULL;
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}
static void stream_at(unsigned char *out, uint64_t offset, uint64_t length) {
  for (uint64_t i = 0; i < length; i++) { uint64_t at = offset + i; out[i] = (unsigned char)(splitmix(at / 8) >> ((at % 8) * 8)); }
  __atomic_fetch_add(&S->random_bytes, length, __ATOMIC_RELAXED);
}
static void stream(unsigned char *out, uint64_t length) {
  uint64_t offset = __atomic_fetch_add(&S->random_offset, length, __ATOMIC_SEQ_CST);
  stream_at(out, offset, length);
}
static int counted(void) { if (!S) return 0; __atomic_fetch_add(&S->random_calls, 1, __ATOMIC_RELAXED); return random_controlled; }

EXPORT long getrandom(void *buffer, size_t length, unsigned flags) {
  if (counted()) { stream(buffer, length); return (long)length; }
  static void *slot;
  long (*next)(void *, size_t, unsigned) = real("getrandom", &slot);
  return next ? next(buffer, length, flags) : fail(raw(SYS_getrandom, (long)buffer, (long)length, flags, 0, 0, 0));
}
EXPORT int getentropy(void *buffer, size_t length) {
  if (length > 256) { *__errno_location() = 5; return -1; }
  return getrandom(buffer, length, 0) == (long)length ? 0 : -1;
}
EXPORT long syscall(long number, ...) {
  va_list list;
  va_start(list, number);
  long a = va_arg(list, long), b = va_arg(list, long), c = va_arg(list, long), d = va_arg(list, long), e = va_arg(list, long), f = va_arg(list, long);
  va_end(list);
  if (number == SYS_getrandom) return getrandom((void *)a, (size_t)b, (unsigned)c);
  return fail(raw(number, a, b, c, d, e, f));
}
EXPORT uint32_t arc4random(void) {
  uint32_t value;
  if (counted()) { stream((unsigned char *)&value, sizeof value); return value; }
  static void *slot;
  uint32_t (*next)(void) = real("arc4random", &slot);
  if (next) return next();
  raw(SYS_getrandom, (long)&value, sizeof value, 0, 0, 0, 0);
  return value;
}
EXPORT void arc4random_buf(void *buffer, size_t length) {
  if (counted()) { stream(buffer, length); return; }
  static void *slot;
  void (*next)(void *, size_t) = real("arc4random_buf", &slot);
  if (next) next(buffer, length); else raw(SYS_getrandom, (long)buffer, (long)length, 0, 0, 0, 0);
}
EXPORT uint32_t arc4random_uniform(uint32_t bound) {
  if (bound < 2) return 0;
  uint32_t minimum = -bound % bound, value;
  do value = arc4random(); while (value < minimum);
  return value % bound;
}

/* Opening a random device returns a private memfd holding the next bytes of the world stream. */
static int random_device(const char *path) { return path && (same(path, "/dev/urandom") || same(path, "/dev/random")); }
static long seeded_device(int flags) {
  __atomic_fetch_add(&S->random_device_opens, 1, __ATOMIC_RELAXED);
  long fd = raw(SYS_memfd_create, (long)"worlds-random", (flags & O_CLOEXEC) ? MFD_CLOEXEC : 0, 0, 0, 0, 0);
  if (fd < 0) return fail(fd);
  /* One device is one contiguous allocation. Reserving each write separately
   * lets concurrent opens interleave chunks into different device contents. */
  uint64_t offset = __atomic_fetch_add(&S->random_offset, RANDOM_DEVICE_BYTES, __ATOMIC_SEQ_CST);
  unsigned char chunk[4096];
  for (long written = 0; written < RANDOM_DEVICE_BYTES; written += sizeof chunk) {
    stream_at(chunk, offset + (uint64_t)written, sizeof chunk);
    if (raw(SYS_write, fd, (long)chunk, sizeof chunk, 0, 0, 0) != (long)sizeof chunk) { raw(SYS_close, fd, 0, 0, 0, 0, 0); return fail(-5); }
  }
  raw(SYS_lseek, fd, 0, 0, 0, 0, 0);
  return fd;
}
static int intercept(const char *path) { if (!S || !random_device(path)) return 0; return counted(); }
/* A runtime guest without native code rang: count it and answer ENOENT. */
static int rang(const char *path) { if (!S || !path || !same(path, doorbell)) return 0; worlds_runtime_guest(); return 1; }

#define OPEN(name, args, call, path, flags)                                         \
  EXPORT int name args {                                                            \
    va_list list; va_start(list, flags); int mode = va_arg(list, int); va_end(list); \
    if (rang(path)) return (int)fail(-2);                                            \
    if (intercept(path)) return (int)seeded_device(flags);                           \
    static void *slot; int (*next)() = real(#name, &slot);                          \
    return next ? next call : (int)fail(-38);                                        \
  }
OPEN(open, (const char *path, int flags, ...), (path, flags, mode), path, flags)
OPEN(open64, (const char *path, int flags, ...), (path, flags, mode), path, flags)
OPEN(openat, (int dir, const char *path, int flags, ...), (dir, path, flags, mode), path, flags)
OPEN(openat64, (int dir, const char *path, int flags, ...), (dir, path, flags, mode), path, flags)

#define FORTIFIED(name, args, call, path, flags)                                     \
  EXPORT int name args {                                                            \
    if (rang(path)) return (int)fail(-2);                                            \
    if (intercept(path)) return (int)seeded_device(flags);                           \
    static void *slot; int (*next)() = real(#name, &slot);                          \
    return next ? next call : (int)fail(-38);                                        \
  }
FORTIFIED(__open_2, (const char *path, int flags), (path, flags), path, flags)
FORTIFIED(__open64_2, (const char *path, int flags), (path, flags), path, flags)
FORTIFIED(__openat_2, (int dir, const char *path, int flags), (dir, path, flags), path, flags)
FORTIFIED(__openat64_2, (int dir, const char *path, int flags), (dir, path, flags), path, flags)

#define FOPEN(name)                                                                 \
  EXPORT void *name(const char *path, const char *mode) {                           \
    if (rang(path)) { fail(-2); return 0; }                                          \
    if (intercept(path)) { long fd = seeded_device(O_CLOEXEC); return fd < 0 ? 0 : fdopen((int)fd, "r"); } \
    static void *slot; void *(*next)(const char *, const char *) = real(#name, &slot); \
    return next ? next(path, mode) : 0;                                             \
  }
FOPEN(fopen)
FOPEN(fopen64)
