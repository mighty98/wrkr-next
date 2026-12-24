/*
 * Worlds process control guest for OpenSSL 3 (a RAND provider).
 *
 * OpenSSL's DRBG mixes its own address and thread identity into every
 * nonce, so seeding getrandom under it never makes RAND_bytes deterministic.
 * Loaded through OPENSSL_CONF as the library's DRBG ("random = WORLDS"),
 * this provider replaces the DRBG: every request is answered by getrandom,
 * which the preloaded guest answers from the world's seeded stream. Runtimes
 * that bundle OpenSSL statically (Node) load it as well as runtimes that use
 * the system library (.NET), because a provider talks to OpenSSL only
 * through dispatch tables and links against nothing but getrandom.
 *
 * On load it reports itself to the preloaded guest, so the host only calls
 * the random cut installed when this provider really answers the runtime.
 */
#include <stddef.h>
#include <stdint.h>
#include <openssl/core.h>
#include <openssl/core_dispatch.h>

#define EXPORT __attribute__((visibility("default")))

extern long getrandom(void *buffer, size_t length, unsigned flags);
extern void *dlsym(void *handle, const char *name);
#define RTLD_DEFAULT ((void *)0)

static int same(const char *a, const char *b) { while (*a && *a == *b) { a++; b++; } return *a == *b; }
static int context;

static void *rand_new(void *provider, void *parent, const OSSL_DISPATCH *parent_calls) { return &context; }
static void rand_free(void *ctx) {}
static int rand_instantiate(void *ctx, unsigned int strength, int resistance, const unsigned char *personal, size_t length, const OSSL_PARAM params[]) { return 1; }
static int rand_uninstantiate(void *ctx) { return 1; }
static int rand_generate(void *ctx, unsigned char *out, size_t length, unsigned int strength, int resistance, const unsigned char *input, size_t input_length) {
  while (length) {
    long got = getrandom(out, length > 65536 ? 65536 : length, 0);
    if (got <= 0) return 0;
    out += got;
    length -= (size_t)got;
  }
  return 1;
}
static int rand_reseed(void *ctx, int resistance, const unsigned char *entropy, size_t entropy_length, const unsigned char *input, size_t input_length) { return 1; }
static int rand_enable_locking(void *ctx) { return 1; }
static int rand_lock(void *ctx) { return 1; }
static void rand_unlock(void *ctx) {}
static size_t rand_get_seed(void *ctx, unsigned char **buffer, int entropy, size_t minimum, size_t maximum, int resistance, const unsigned char *input, size_t input_length) { return 0; }
static int rand_verify_zeroization(void *ctx) { return 1; }

static const OSSL_PARAM gettable[] = {
  {"state", OSSL_PARAM_INTEGER, NULL, sizeof(int), 0},
  {"strength", OSSL_PARAM_UNSIGNED_INTEGER, NULL, sizeof(unsigned int), 0},
  {"max_request", OSSL_PARAM_UNSIGNED_INTEGER, NULL, sizeof(size_t), 0},
  {NULL, 0, NULL, 0, 0},
};
static const OSSL_PARAM *rand_gettable(void *ctx, void *provider) { return gettable; }
static int rand_get_params(void *ctx, OSSL_PARAM params[]) {
  for (OSSL_PARAM *p = params; p && p->key; p++) {
    if (same(p->key, "state") && p->data_type == OSSL_PARAM_INTEGER && p->data_size == sizeof(int)) { *(int *)p->data = 1; p->return_size = sizeof(int); }
    else if (same(p->key, "strength") && p->data_type == OSSL_PARAM_UNSIGNED_INTEGER && p->data_size == sizeof(unsigned int)) { *(unsigned int *)p->data = 256; p->return_size = sizeof(unsigned int); }
    else if (same(p->key, "max_request") && p->data_type == OSSL_PARAM_UNSIGNED_INTEGER && p->data_size == sizeof(size_t)) { *(size_t *)p->data = 65536; p->return_size = sizeof(size_t); }
  }
  return 1;
}

#define FN(id, function) {id, (void (*)(void))function}
static const OSSL_DISPATCH rand_functions[] = {
  FN(OSSL_FUNC_RAND_NEWCTX, rand_new), FN(OSSL_FUNC_RAND_FREECTX, rand_free),
  FN(OSSL_FUNC_RAND_INSTANTIATE, rand_instantiate), FN(OSSL_FUNC_RAND_UNINSTANTIATE, rand_uninstantiate),
  FN(OSSL_FUNC_RAND_GENERATE, rand_generate), FN(OSSL_FUNC_RAND_RESEED, rand_reseed),
  FN(OSSL_FUNC_RAND_ENABLE_LOCKING, rand_enable_locking), FN(OSSL_FUNC_RAND_LOCK, rand_lock), FN(OSSL_FUNC_RAND_UNLOCK, rand_unlock),
  FN(OSSL_FUNC_RAND_GETTABLE_CTX_PARAMS, rand_gettable), FN(OSSL_FUNC_RAND_GET_CTX_PARAMS, rand_get_params),
  FN(OSSL_FUNC_RAND_VERIFY_ZEROIZATION, rand_verify_zeroization), FN(OSSL_FUNC_RAND_GET_SEED, rand_get_seed),
  {0, NULL},
};
static const OSSL_ALGORITHM rands[] = {{"WORLDS", "provider=worlds", rand_functions, "Worlds seeded world stream"}, {NULL, NULL, NULL, NULL}};
static const OSSL_ALGORITHM *query(void *provider, int operation, int *no_cache) { *no_cache = 0; return operation == OSSL_OP_RAND ? rands : NULL; }
static void teardown(void *provider) {}
static const OSSL_DISPATCH provider_functions[] = {FN(OSSL_FUNC_PROVIDER_QUERY_OPERATION, query), FN(OSSL_FUNC_PROVIDER_TEARDOWN, teardown), {0, NULL}};

EXPORT int OSSL_provider_init(const OSSL_CORE_HANDLE *handle, const OSSL_DISPATCH *in, const OSSL_DISPATCH **out, void **provider) {
  /* Looked up at run time: a weak reference is not bound in every loader's dlopen path. */
  void (*loaded)(void) = (void (*)(void))dlsym(RTLD_DEFAULT, "worlds_runtime_guest");
  if (loaded) loaded();
  *out = provider_functions;
  *provider = &context;
  return 1;
}
