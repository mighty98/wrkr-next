#ifdef HAVE_CONFIG_H
#include "config.h"
#endif
#include "php.h"
#include "Zend/zend_exceptions.h"

/* Request-local user-function entries only. This hook does not observe PHP
 * top-level statements, internal functions, lines, or native effects. */
#define PW_MAX_ENTRIES 1024
ZEND_BEGIN_MODULE_GLOBALS(worlds_observer)
    zend_string *files[PW_MAX_ENTRIES];
    zend_string *names[PW_MAX_ENTRIES];
    uint32_t count;
    zend_bool active;
    zend_bool guest_started;
ZEND_END_MODULE_GLOBALS(worlds_observer)
ZEND_DECLARE_MODULE_GLOBALS(worlds_observer)
#define PW_G(v) ZEND_MODULE_GLOBALS_ACCESSOR(worlds_observer, v)

static void (*prior_execute_ex)(zend_execute_data *execute_data) = NULL;

static void worlds_execute_ex(zend_execute_data *execute_data)
{
    /* auto_prepend_file does not run for PHP's built-in router script. Start
     * the same owned guest before the first user op_array of each request;
     * the guest's own guard prevents a second registration where prepend did
     * run. This is request-local and does not rewrite application source. */
    if (PW_G(active) && !PW_G(guest_started) && !EG(exception) && execute_data->func
        && execute_data->func->type == ZEND_USER_FUNCTION) {
        zval result;
        PW_G(guest_started) = 1;
        ZVAL_UNDEF(&result);
        zend_eval_string("@include '/worlds-world/source-observer/guest.php';", &result, "Worlds PHP request guest");
        if (!Z_ISUNDEF(result)) zval_ptr_dtor(&result);
        if (EG(exception)) zend_clear_exception();
    }
    if (PW_G(active) && PW_G(count) < PW_MAX_ENTRIES && execute_data->func
        && execute_data->func->type == ZEND_USER_FUNCTION
        && execute_data->func->op_array.filename
        && execute_data->func->common.function_name
        && ZSTR_LEN(execute_data->func->op_array.filename) <= 4096
        && ZSTR_LEN(execute_data->func->common.function_name) <= 256) {
        const uint32_t index = PW_G(count)++;
        PW_G(files)[index] = zend_string_copy(execute_data->func->op_array.filename);
        PW_G(names)[index] = zend_string_copy(execute_data->func->common.function_name);
    }
    prior_execute_ex(execute_data);
}

PHP_FUNCTION(worlds_observed_functions)
{
    uint32_t index;
    ZEND_PARSE_PARAMETERS_NONE();
    array_init(return_value);
    for (index = 0; index < PW_G(count); ++index) {
        zval entry;
        array_init(&entry);
        add_assoc_str(&entry, "file", zend_string_copy(PW_G(files)[index]));
        add_assoc_str(&entry, "name", zend_string_copy(PW_G(names)[index]));
        add_next_index_zval(return_value, &entry);
    }
}

ZEND_BEGIN_ARG_WITH_RETURN_TYPE_INFO_EX(arginfo_worlds_observed_functions, 0, 0, IS_ARRAY, 0)
ZEND_END_ARG_INFO()

static const zend_function_entry worlds_functions[] = {
    PHP_FE(worlds_observed_functions, arginfo_worlds_observed_functions)
    PHP_FE_END
};

PHP_MINIT_FUNCTION(worlds_observer)
{
    prior_execute_ex = zend_execute_ex;
    zend_execute_ex = worlds_execute_ex;
    return SUCCESS;
}

PHP_MSHUTDOWN_FUNCTION(worlds_observer)
{
    if (zend_execute_ex == worlds_execute_ex) zend_execute_ex = prior_execute_ex;
    return SUCCESS;
}

PHP_RINIT_FUNCTION(worlds_observer)
{
#if defined(ZTS) && defined(COMPILE_DL_WORLDS_OBSERVER)
    ZEND_TSRMLS_CACHE_UPDATE();
#endif
    PW_G(count) = 0;
    PW_G(active) = 1;
    PW_G(guest_started) = 0;
    return SUCCESS;
}

PHP_RSHUTDOWN_FUNCTION(worlds_observer)
{
    uint32_t index;
    PW_G(active) = 0;
    for (index = 0; index < PW_G(count); ++index) {
        zend_string_release(PW_G(files)[index]);
        zend_string_release(PW_G(names)[index]);
    }
    PW_G(count) = 0;
    return SUCCESS;
}

zend_module_entry worlds_observer_module_entry = {
    STANDARD_MODULE_HEADER,
    "worlds_observer",
    worlds_functions,
    PHP_MINIT(worlds_observer),
    PHP_MSHUTDOWN(worlds_observer),
    PHP_RINIT(worlds_observer),
    PHP_RSHUTDOWN(worlds_observer),
    NULL,
    "0.1.0",
    STANDARD_MODULE_PROPERTIES
};

#ifdef COMPILE_DL_WORLDS_OBSERVER
# ifdef ZTS
ZEND_TSRMLS_CACHE_DEFINE()
# endif
ZEND_GET_MODULE(worlds_observer)
#endif
