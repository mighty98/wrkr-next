// How the PHP guest is started, so that nothing the code asks for does harm. PHP can be started without a function of its own
// (`disable_functions`), for the whole process and whoever calls it. What it has is asked of PHP itself, and what is not named
// here as harmless is off: the guest puts a function of its own in the place of each, which notes that it was asked for and
// refuses (guest.php). Files stay: PHP opens them all through one place, and the guest stands there (Source in guest.php).

import { spawnSync } from 'node:child_process';

const names = (text) => text.trim().split(/\s+/);
/** Extensions that work on what they are given, or read and write through PHP's own way to a file: all of what they have is there. */
const HARMLESS = new Set(names(`Core ctype date hash json pcre random Reflection SPL tokenizer iconv intl bcmath gmp calendar filter dom libxml xml SimpleXML
  xmlreader xmlwriter sodium zlib bz2 fileinfo gettext exif ds igbinary msgpack uri lexbor`));
/** Extensions of which only these functions are there. Their classes do nothing by themselves. */
const PARTLY = Object.fromEntries(Object.entries({
  mbstring: `mb_convert_case mb_strtoupper mb_strtolower mb_language mb_internal_encoding mb_http_input mb_http_output mb_detect_order mb_substitute_character mb_preferred_mime_name
    mb_parse_str mb_output_handler mb_str_split mb_strlen mb_strpos mb_strrpos mb_stripos mb_strripos mb_strstr mb_strrchr mb_stristr mb_strrichr mb_substr_count mb_substr mb_strcut mb_strwidth
    mb_strimwidth mb_convert_encoding mb_detect_encoding mb_list_encodings mb_encoding_aliases mb_encode_mimeheader mb_decode_mimeheader mb_convert_kana mb_convert_variables mb_encode_numericentity
    mb_decode_numericentity mb_get_info mb_check_encoding mb_ord mb_chr mb_scrub mb_str_pad mb_ucfirst mb_lcfirst mb_trim mb_ltrim mb_rtrim mb_regex_encoding mb_ereg mb_eregi mb_ereg_replace
    mb_eregi_replace mb_split mb_ereg_match mb_ereg_replace_callback mb_ereg_search mb_ereg_search_pos mb_ereg_search_regs mb_ereg_search_init mb_ereg_search_getregs mb_ereg_search_getpos
    mb_ereg_search_setpos mb_regex_set_options`,
  curl: `curl_init curl_getinfo curl_error curl_errno curl_close curl_escape curl_unescape curl_strerror curl_version curl_multi_init curl_multi_add_handle curl_multi_remove_handle curl_multi_close
    curl_multi_errno curl_multi_getcontent curl_multi_info_read curl_multi_select curl_multi_setopt curl_multi_strerror curl_share_init curl_share_setopt curl_share_errno curl_share_strerror curl_share_close`,
  openssl: `openssl_cipher_iv_length openssl_cipher_key_length openssl_decrypt openssl_digest openssl_encrypt openssl_error_string openssl_free_key openssl_get_cert_locations openssl_get_cipher_methods
    openssl_get_curve_names openssl_get_md_methods openssl_get_privatekey openssl_get_publickey openssl_open openssl_pbkdf2 openssl_pkey_derive openssl_pkey_export openssl_pkey_free openssl_pkey_get_details
    openssl_pkey_get_private openssl_pkey_get_public openssl_pkey_new openssl_private_decrypt openssl_private_encrypt openssl_public_decrypt openssl_public_encrypt openssl_random_pseudo_bytes openssl_seal
    openssl_sign openssl_verify openssl_x509_check_private_key openssl_x509_export openssl_x509_fingerprint openssl_x509_parse openssl_x509_read openssl_x509_verify openssl_csr_new openssl_csr_sign openssl_csr_export`,
  posix: `posix_getpid posix_getppid posix_getuid posix_geteuid posix_getgid posix_getegid posix_getgroups posix_getlogin posix_getpgrp posix_getpwnam posix_getpwuid posix_getgrnam posix_getgrgid posix_isatty posix_ttyname
    posix_uname posix_times posix_getcwd posix_access posix_get_last_error posix_errno posix_strerror posix_getrlimit posix_sysconf posix_pathconf posix_getsid posix_getpgid posix_ctermid`,
  session: 'session_status session_name session_id session_get_cookie_params',
  sockets: 'socket_strerror socket_last_error socket_clear_error socket_close socket_create socket_get_option socket_set_option socket_set_nonblock socket_set_block',
  pcntl: 'pcntl_alarm pcntl_async_signals pcntl_signal pcntl_signal_dispatch pcntl_signal_get_handler pcntl_get_last_error pcntl_errno pcntl_strerror pcntl_wifexited pcntl_wifstopped pcntl_wifsignaled pcntl_wexitstatus pcntl_wtermsig pcntl_wstopsig',
  standard: `set_time_limit header_register_callback ob_start ob_flush ob_clean ob_end_flush ob_end_clean ob_get_flush ob_get_clean ob_get_contents ob_get_level ob_get_length ob_list_handlers ob_get_status
    ob_implicit_flush output_reset_rewrite_vars output_add_rewrite_var stream_wrapper_register stream_register_wrapper stream_wrapper_unregister stream_wrapper_restore array_push krsort ksort count sizeof natsort natcasesort
    asort arsort sort rsort usort uasort uksort end prev next reset current pos key min max array_walk array_walk_recursive in_array array_search extract compact array_fill array_fill_keys range shuffle array_pop array_shift
    array_unshift array_splice array_slice array_merge array_merge_recursive array_replace array_replace_recursive array_keys array_key_first array_key_last array_values array_count_values array_column array_reverse
    array_pad array_flip array_change_key_case array_unique array_intersect_key array_intersect_ukey array_intersect array_uintersect array_intersect_assoc array_uintersect_assoc array_intersect_uassoc
    array_uintersect_uassoc array_diff_key array_diff_ukey array_diff array_udiff array_diff_assoc array_diff_uassoc array_udiff_assoc array_udiff_uassoc array_multisort array_rand array_sum array_product array_reduce
    array_filter array_find array_find_key array_any array_all array_first array_last array_map array_key_exists key_exists array_chunk array_combine array_is_list base64_encode base64_decode constant ip2long long2ip getenv
    getopt flush usleep time_nanosleep time_sleep_until sleep get_current_user get_cfg_var error_get_last error_clear_last call_user_func call_user_func_array forward_static_call forward_static_call_array
    register_shutdown_function highlight_file show_source php_strip_whitespace highlight_string ini_get ini_get_all ini_set ini_alter ini_restore ini_parse_quantity set_include_path get_include_path print_r connection_aborted
    connection_status ignore_user_abort getservbyname getservbyport getprotobyname getprotobynumber register_tick_function unregister_tick_function is_uploaded_file net_get_interfaces parse_ini_file parse_ini_string
    sys_getloadavg get_browser crc32 crypt gethostname ftok hrtime md5 md5_file getmyuid getmygid getmypid getmyinode getlastmod sha1 sha1_file inet_ntop inet_pton metaphone header header_remove setrawcookie setcookie
    http_response_code headers_sent headers_list http_get_last_response_headers http_clear_last_response_headers htmlspecialchars htmlspecialchars_decode html_entity_decode htmlentities get_html_translation_table assert
    assert_options bin2hex strspn strcspn nl_langinfo strcoll trim rtrim chop ltrim wordwrap explode implode join strtok strtoupper strtolower basename dirname pathinfo stristr strstr strchr strpos stripos strrpos strripos
    strrchr str_contains str_starts_with str_ends_with chunk_split substr substr_replace quotemeta ucfirst lcfirst ucwords strtr strrev similar_text addcslashes addslashes stripcslashes stripslashes str_replace str_ireplace
    hebrev nl2br strip_tags setlocale parse_str str_getcsv str_repeat count_chars strnatcmp localeconv strnatcasecmp substr_count str_pad sscanf str_rot13 str_shuffle str_word_count str_split strpbrk substr_compare
    utf8_encode utf8_decode str_increment str_decrement opendir dir closedir chdir getcwd rewinddir readdir scandir glob flock get_meta_tags pclose fgetc fgets fread fopen fscanf fpassthru ftruncate fstat fseek ftell
    fflush fsync fdatasync fwrite fputs mkdir rename copy tmpfile file file_get_contents unlink file_put_contents fputcsv fgetcsv realpath fnmatch sys_get_temp_dir fileatime filectime filegroup fileinode filemtime fileowner
    fileperms filesize filetype file_exists is_writable is_writeable is_readable is_executable is_file is_dir is_link stat lstat chown chgrp chmod touch clearstatcache disk_total_space disk_free_space diskfreespace
    realpath_cache_get realpath_cache_size sprintf printf vprintf vsprintf fprintf vfprintf http_build_query image_type_to_mime_type image_type_to_extension getimagesize getimagesizefromstring phpinfo phpversion phpcredits
    php_sapi_name php_uname php_ini_scanned_files php_ini_loaded_file iptcembed iptcparse levenshtein readlink linkinfo abs ceil floor round sin cos tan asin acos atan atanh atan2 sinh cosh tanh asinh acosh expm1 log1p pi
    is_finite is_nan intdiv is_infinite pow exp log log10 log2 sqrt hypot deg2rad rad2deg bindec hexdec octdec decbin decoct dechex base_convert number_format fmod fdiv fpow microtime gettimeofday getrusage pack unpack
    password_get_info password_hash password_needs_rehash password_verify password_algos rmdir readfile rewind fclose feof quoted_printable_decode quoted_printable_encode soundex stream_select stream_context_create
    stream_context_set_params stream_context_get_params stream_context_set_option stream_context_set_options stream_context_get_options stream_context_get_default stream_context_set_default stream_filter_prepend
    stream_filter_append stream_filter_remove stream_socket_accept stream_socket_get_name stream_socket_recvfrom stream_socket_enable_crypto stream_socket_shutdown stream_socket_pair stream_copy_to_stream
    stream_get_contents stream_supports_lock stream_set_write_buffer set_file_buffer stream_set_read_buffer stream_set_blocking socket_set_blocking stream_get_meta_data socket_get_status stream_get_line
    stream_resolve_include_path stream_get_wrappers stream_get_transports stream_is_local stream_isatty stream_set_chunk_size stream_set_timeout socket_set_timeout gettype get_debug_type settype boolval intval floatval
    doubleval strval is_null is_resource is_bool is_int is_integer is_long is_float is_double is_numeric is_string is_array is_object is_scalar is_callable is_iterable is_countable uniqid parse_url urlencode urldecode
    rawurlencode rawurldecode get_headers stream_bucket_make_writeable stream_bucket_prepend stream_bucket_append stream_bucket_new stream_get_filters stream_filter_register convert_uuencode convert_uudecode var_dump
    var_export debug_zval_refcount serialize unserialize memory_get_usage memory_get_peak_usage memory_reset_peak_usage version_compare lcg_value mt_srand srand rand mt_rand mt_getrandmax getrandmax random_bytes random_int
    putenv config_get_hash chr ord umask sapi_windows_vt100_support sapi_windows_cp_get sapi_windows_cp_conv sapi_windows_cp_is_utf8`,
  // (What PHP has on a command line beside its extensions.)
  cli: 'cli_get_process_title cli_set_process_title',
}).map(([k, v]) => [k, new Set(names(v))]));

const ASK = `$all = [];
foreach (get_loaded_extensions() as $x) $all[$x] = [get_extension_funcs($x) ?: [], (new ReflectionExtension($x))->getClassNames()];
$all['cli'] = [array_values(array_diff(get_defined_functions()['internal'], ...array_column($all, 0))), []];
echo json_encode(['at' => PHP_VERSION, 'known' => PHP_VERSION_ID >= 80100, 'dir' => ini_get('extension_dir'), 'memory' => ini_get('memory_limit'), 'classes' => ini_get('disable_classes') !== false, 'all' => $all]);`;
const asked = (...how) => { const r = spawnSync('php', [...how, '-d', 'display_errors=0', '-r', ASK], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 24 }); try { return JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); } catch { return null; } };

/** How PHP is started: { args, off (functions that are not there) }; or { missing: why no code in it can be called }. */
export function php() {
  const here = asked(), bare = here && asked('-n');
  if (!here?.known || !bare) return { missing: 'PHP 8.1 or later is not installed' };
  const all = { ...here.all, ...bare.all }, built = new Set(Object.keys(bare.all)), takes = (x) => HARMLESS.has(x) || x in PARTLY;
  const off = Object.entries(all).flatMap(([x, [functions]]) => (HARMLESS.has(x) ? [] : functions.filter((f) => !PARTLY[x]?.has(f))));
  // (What is not named here and is a part of its own is not loaded; one that is built in cannot be left out, and its classes are turned off.)
  const classes = [...built].filter((x) => !takes(x)).flatMap((x) => all[x][1]);
  if (classes.length && !here.classes) return { missing: `PHP ${here.at} has ${[...built].filter((x) => !takes(x) && all[x][1].length).join(', ')} built in, which cannot be turned off, so it is not called here` };
  const set = { extension_dir: here.dir, memory_limit: here.memory, display_errors: 'stderr', log_errors: 0, 'opcache.enable_cli': 0, 'phar.readonly': 1, disable_functions: off.filter((f) => [...built, ...Object.keys(all).filter(takes)].some((x) => all[x][0].includes(f))).join(','), ...(classes.length ? { disable_classes: classes.join(',') } : {}) };
  return { off: [...new Set(off)], args: ['-n', ...Object.keys(all).filter((x) => !built.has(x) && takes(x)).flatMap((x) => ['-d', `extension=${x.toLowerCase()}`]), ...Object.entries(set).flatMap(([k, v]) => ['-d', `${k}=${v}`])] };
}
