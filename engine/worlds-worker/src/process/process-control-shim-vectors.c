/* Conformance harness for the process control guest: prints what a preloaded
 * process observes so the host can compare it with the shared vectors. */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <time.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "random") == 0) {
    for (int i = 2; i < argc; i++) {
      size_t length = (size_t)atol(argv[i]);
      unsigned char buffer[256];
      if (length > sizeof buffer || getrandom(buffer, length, 0) != (ssize_t)length) return 2;
      for (size_t j = 0; j < length; j++) printf("%02x", buffer[j]);
      printf("\n");
    }
    return 0;
  }
  if ((argc == 3 || argc == 5) && strcmp(argv[1], "clock") == 0) {
    /* clock READS [AT SHIFT]: before read AT, act as the host and write SHIFT into the state file. */
    int shift_at = argc == 5 ? atoi(argv[3]) : -1;
    long long shift = argc == 5 ? atoll(argv[4]) : 0;
    for (int i = 0; i < atoi(argv[2]); i++) {
      if (i == shift_at) {
        const char *state = getenv("WORLDS_PROCESS_STATE");
        int fd = state ? open(state, O_RDWR) : -1;
        if (fd < 0 || pwrite(fd, &shift, sizeof shift, 128) != (ssize_t)sizeof shift) return 2;
        close(fd);
      }
      struct timespec now;
      if (clock_gettime(CLOCK_REALTIME, &now) != 0) return 2;
      printf("%lld\n", (long long)now.tv_sec * 1000000000LL + now.tv_nsec);
    }
    return 0;
  }
  if (argc == 3 && strcmp(argv[1], "device") == 0) {
    int fd = open("/dev/urandom", O_RDONLY);
    unsigned char buffer[256];
    size_t length = (size_t)atol(argv[2]);
    if (fd < 0 || length > sizeof buffer || read(fd, buffer, length) != (ssize_t)length) return 2;
    for (size_t j = 0; j < length; j++) printf("%02x", buffer[j]);
    printf("\n");
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "monotonic") == 0) {
    struct timespec first, second;
    clock_gettime(CLOCK_MONOTONIC, &first);
    clock_gettime(CLOCK_MONOTONIC, &second);
    printf("%lld\n", ((long long)second.tv_sec - first.tv_sec) * 1000000000LL + (second.tv_nsec - first.tv_nsec));
    return 0;
  }
  return 64;
}
