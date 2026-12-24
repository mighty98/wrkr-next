#include <Python.h>
#if PY_VERSION_HEX < 0x030C0000
#error CPython dictionary watchers require Python 3.12 or newer
#endif
/* Isolated single-process probe only: never installed in customer execution. */
static unsigned int observed = 0;
static int changed(PyDict_WatchEvent event, PyObject *dict, PyObject *key, PyObject *value) {
    (void)dict; (void)key; (void)value;
    if (event >= PyDict_EVENT_ADDED && event <= PyDict_EVENT_DEALLOCATED)
        observed |= 1u << event;
    return 0;
}
static PyObject *probe(PyObject *self, PyObject *args) {
    (void)self; (void)args;
    PyObject *dict = PyDict_New();
    if (!dict) return NULL;
    int watcher = PyDict_AddWatcher(changed);
    if (watcher < 0) { Py_DECREF(dict); return NULL; }
    int watched = 0, ok = 0;
    observed = 0;
    if (PyDict_Watch(watcher, dict) < 0) goto cleanup;
    watched = 1;
    if (PyDict_SetItemString(dict, "probe", Py_None) < 0) goto cleanup;
    if (PyDict_SetItemString(dict, "probe", Py_True) < 0) goto cleanup;
    if (PyDict_DelItemString(dict, "probe") < 0) goto cleanup;
    if (PyDict_SetItemString(dict, "probe", Py_None) < 0) goto cleanup;
    PyDict_Clear(dict);
    ok = 1;
cleanup:
    if (watched && PyDict_Unwatch(watcher, dict) < 0) ok = 0;
    if (PyDict_ClearWatcher(watcher) < 0) ok = 0;
    Py_DECREF(dict);
    if (!ok) return NULL;
    unsigned int required = (1u << PyDict_EVENT_ADDED) | (1u << PyDict_EVENT_MODIFIED) |
                            (1u << PyDict_EVENT_DELETED) | (1u << PyDict_EVENT_CLEARED);
    return Py_BuildValue("{s:O,s:O}", "mutationEventsObserved", (observed & required) == required ? Py_True : Py_False,
                        "watcherRemoved", Py_True);
}
static PyMethodDef methods[] = {{"probe", probe, METH_NOARGS, "Probe owned dictionary mutation events."}, {NULL,NULL,0,NULL}};
static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "_pw_dictwatch_probe", NULL, -1, methods};
PyMODINIT_FUNC PyInit__pw_dictwatch_probe(void) { return PyModule_Create(&module); }
