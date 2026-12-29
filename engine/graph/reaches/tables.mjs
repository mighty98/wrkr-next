// What a language and its libraries do with a function or a value they are given, as far as somebody asks what makes a line
// run: facts, like a type file. A library is known by where a value was imported from; 'language' is what needs no import.

const effect = { by: 'effect', waits: 1 }, timer = { by: 'timer' }, shown = { by: 'shown' }, now = { by: 'now' };
/** It runs the function, and hands itself to it. */
const hands = { by: 'now', itself: true };
/**
 * Functions that run the one they are given: `at` which argument it is (the first when nothing is said), `by` when that is:
 * 'now', later by a 'timer', when that part of the page is 'shown' or 'gone', or as an 'effect', when what is in argument
 * `waits` is another thing (`later`: not also at the start). `start`: nothing on the page makes it run.
 */
export const RUNS = {
  language: {
    setTimeout: timer, setInterval: timer, requestAnimationFrame: timer, requestIdleCallback: timer, queueMicrotask: timer,
    Promise: now, 'Array.from': { at: 1, by: 'list' }, IntersectionObserver: { start: 'scroll' }, ResizeObserver: { start: 'resize' }, MutationObserver: { by: 'effect' },
  },
  react: { createElement: shown, useState: shown, useReducer: { at: 2, by: 'shown' }, useEffect: effect, useLayoutEffect: effect, useInsertionEffect: effect, useMemo: { by: 'shown', waits: 1 }, startTransition: now },
  'react-dom': { flushSync: now },
  'solid-js': { createEffect: { by: 'effect' }, createRenderEffect: { by: 'effect' }, createComputed: { by: 'effect' }, createMemo: shown, onMount: shown, onCleanup: { by: 'gone' }, createRoot: now, batch: now, untrack: now, startTransition: now },
  'solid-js/web': { render: now },
  vue: { h: shown, createApp: shown, watch: { at: 1, by: 'effect', waits: 0, later: true }, watchEffect: { by: 'effect' }, watchPostEffect: { by: 'effect' }, watchSyncEffect: { by: 'effect' }, effect: { by: 'effect' }, computed: { by: 'shown' }, onMounted: shown, onBeforeMount: shown, onActivated: shown, onUpdated: { by: 'effect' }, onBeforeUpdate: { by: 'effect' }, onUnmounted: { by: 'gone' }, onBeforeUnmount: { by: 'gone' }, nextTick: timer },
  svelte: { onMount: shown, beforeUpdate: { by: 'effect' }, afterUpdate: { by: 'effect' }, onDestroy: { by: 'gone' }, untrack: now },
  'svelte/store': { derived: { at: 1, by: 'effect', waits: 0 } },
  'react-redux': { 'useDispatch.()': hands },
  lodash: { debounce: timer, throttle: timer }, 'lodash/debounce': { '': timer }, 'lodash/throttle': { '': timer }, debounce: { '': timer },
};

/** What is done with a function by a method of something of a library: `count.update((n) => n + 1)` runs it now, `count.subscribe(show)` now and whenever that is written. */
const store = { update: { by: 'set' }, subscribe: { by: 'effect', on: true } }, stream = { subscribe: { by: 'effect', on: true, later: true }, forEach: { by: 'effect', on: true, later: true } };
export const METHODS = { 'svelte/store': store, 'svelte-persisted-store': store, 'svelte-local-storage-store': store, rxjs: stream, zustand: store, '@angular/core': { ...stream, update: { by: 'set' } } };

/** Files a framework shows by where they are and what they are called, as its manual has it: what they give out by default. By the package that is it. */
export const PAGES = {
  next: /(^|\/)pages\/(?!api\/)|(^|\/)app\/(.*\/)?(page|layout|template|default|error|global-error|loading|not-found)\.\w+$/, gatsby: /(^|\/)src\/(pages|templates)\//, 'expo-router': /(^|\/)app\//,
  '@remix-run/react': /(^|\/)app\/(root\.\w+$|routes\/)/, '@react-router/dev': /(^|\/)app\/(root\.\w+$|routes\/)/, '@solidjs/start': /(^|\/)src\/routes\//, '@sveltejs/kit': /(^|\/)src\/routes\/(.*\/)?\+(page|layout|error)\.svelte$/, nuxt: /(^|\/)(pages\/|layouts\/|app\.vue$|error\.vue$)/, vike: /\/\+(Page|Layout)\.\w+$/,
};

/** Functions that give back the function they are given, or one that calls it. */
export const PASSES = {
  react: ['useCallback', 'memo', 'forwardRef'], lodash: ['debounce', 'throttle', 'once', 'memoize'], 'lodash/debounce': [''], 'lodash/throttle': [''], debounce: [''], 'lodash-es': ['debounce', 'throttle', 'once'],
  'mobx-react': ['observer'], 'mobx-react-lite': ['observer'],
};

/** Things that keep functions by a name and call them by it: `x.on('done', f)`, `x.emit('done')`. */
export const EMITTERS = {
  nanoevents: { on: ['on'], emit: ['emit'] }, mitt: { on: ['on'], emit: ['emit'] }, events: { on: ['on', 'once', 'addListener'], emit: ['emit'] }, eventemitter3: { on: ['on', 'once'], emit: ['emit'] }, 'tiny-emitter': { on: ['on', 'once'], emit: ['emit'] },
};

/** `styled(Row)` is a Row with other looks, `memo(Row)` one that is not shown anew: functions that make a part of the page of another. */
export const WRAPS = { 'styled-components': /./, 'styled-components/macro': /./, '@emotion/styled': /./, react: /^(memo|forwardRef)\b/, 'mobx-react': /^observer\b/, 'mobx-react-lite': /^observer\b/ };
/** The same, of one that is fetched when it is shown: `lazy(() => import('./Row'))`. */
export const FETCHED = { react: 'lazy.()', vue: 'defineAsyncComponent.()', 'solid-js': 'lazy.()', '@loadable/component': '()', 'next/dynamic': '()' };

/** Holders that are made with a function to read them and one to write them, `computed({ get, set })`: what each goes by, and where the value stands. */
export const ACCESS = { vue: { computed: { get: 'get', set: 'set', field: 'value' } } };
/** What holds a value under a name of its own: `const open = ref(false)`, then `open.value`. The first argument is what it begins with. */
export const HOLDS = {
  vue: { ref: 'value', shallowRef: 'value', customRef: 'value', computed: 'value', toRef: 'value', reactive: '', shallowReactive: '', readonly: '' },
  react: { useRef: 'current', createRef: 'current' },
  'svelte/store': { writable: '', readable: '', derived: '' },
  'svelte-persisted-store': { persisted: '', writable: '' }, 'svelte-local-storage-store': { persisted: '', writable: '' }, '@vueuse/core': { useLocalStorage: 'value', useSessionStorage: 'value', useStorage: 'value' },
};
/** Functions that hand on what they are given, or hold it in another way: which argument. */
export const SAME = { vue: { toRefs: 0, toRef: 0, unref: 0, toValue: 0, toRaw: 0, markRaw: 0, proxyRefs: 0 }, pinia: { storeToRefs: 0 }, 'svelte/store': { get: 0, readonly: 0 }, 'solid-js': { splitProps: 0, mergeProps: 0 }, immer: { produce: 0 }, language: { withDefaults: 0 } };
/** What a part of the page is given by whoever shows it, where that comes from a call. */
export const PROPS = new Set(['defineProps', '$props']);
/**
 * What is set by a function that comes with it: `const [open, setOpen] = useState(false)`. `called`: the first is a function
 * that gives the value; `last`: the function takes the way to a field before what is put there.
 */
export const SETS = { react: { useState: {}, useReducer: {} }, 'solid-js': { createSignal: { called: true } }, 'solid-js/store': { createStore: { last: true }, createMutable: {} }, 'usehooks-ts': { useLocalStorage: {}, useSessionStorage: {} }, 'react-use': { useLocalStorage: {}, useSessionStorage: {} } };
/** Methods React calls by itself on a part of the page that is a class. */
export const LIFE = new Set(['constructor', 'render', 'componentDidMount', 'componentDidUpdate', 'componentWillUnmount', 'componentDidCatch', 'shouldComponentUpdate', 'getSnapshotBeforeUpdate', 'getDerivedStateFromProps', 'getDerivedStateFromError', 'UNSAFE_componentWillMount', 'UNSAFE_componentWillReceiveProps', 'UNSAFE_componentWillUpdate', 'componentWillMount', 'componentWillReceiveProps', 'componentWillUpdate']);

/** What a part of a page tells whoever shows it something with, by what makes it: Vue's macro and its `$emit`, Svelte's dispatcher. */
export const SENDS = { language: ['defineEmits.()', '$emit'], svelte: ['createEventDispatcher.()'] };
/** Which argument a holder begins with, where that is not the first: the first of these that is given. */
export const BEGINS = { 'svelte/store': { derived: [1] }, react: { useReducer: [2, 1] } };

/** Events an element of the browser has: UI Events, Pointer Events, HTML and its media. */
export const EVENTS = new Set(('abort animationend animationiteration animationstart auxclick beforeinput blur cancel canplay canplaythrough change click close compositionend compositionstart compositionupdate contextmenu copy cuechange cut dblclick drag dragend dragenter dragleave dragover dragstart drop durationchange emptied ended error focus focusin focusout formdata gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart lostpointercapture mousedown mouseenter mouseleave mousemove mouseout mouseover mouseup paste pause play playing pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover pointerup progress ratechange reset resize scroll scrollend securitypolicyviolation seeked seeking select selectionchange selectstart slotchange stalled submit suspend timeupdate toggle touchcancel touchend touchmove touchstart transitioncancel transitionend transitionrun transitionstart volumechange waiting wheel').split(' '));

/** Parts of the page that show what is in them on a condition, or once for each of a list. */
export const SHOWS = { 'solid-js': { Show: { when: 'when' }, Match: { when: 'when' }, For: { list: 'each' }, Index: { list: 'each' } } };

/** What is given to every part of the page below, and taken there: by the thing itself, or under a name. */
export const CONTEXTS = { react: { useContext: 'createContext', use: 'createContext' } };
export const NAMED = { vue: { inject: 'provide' }, svelte: { getContext: 'setContext' } };

/** Holders of a value that keep it in the browser: which argument is the name it has there, and which what it begins with. */
const local = { where: 'localStorage', key: 0, first: 1 }, session = { ...local, where: 'sessionStorage' };
export const KEPT = {
  'svelte-persisted-store': { persisted: local, writable: local }, 'svelte-local-storage-store': { persisted: local, writable: local }, '@vueuse/core': { useLocalStorage: local, useStorage: local, useSessionStorage: session },
  'usehooks-ts': { useLocalStorage: local, useSessionStorage: session }, 'react-use': { useLocalStorage: local, useSessionStorage: session },
};
/** What is kept in the browser: the function that reads it, and which argument is its name. */
export const STORED = { 'localStorage.getItem': 'localStorage', 'sessionStorage.getItem': 'sessionStorage' };
/** Parts of the address. */
export const ADDRESS = { search: 'query', hash: 'hash', pathname: 'path', href: 'whole', host: 'host', hostname: 'host', origin: 'host' };
/** Functions of a router: what they give is a part of the address, under its name. */
export const ROUTERS = {
  'react-router-dom': { useParams: 'path', useSearchParams: 'query', useLocation: 'whole' }, 'react-router': { useParams: 'path', useSearchParams: 'query', useLocation: 'whole' },
  'vue-router': { useRoute: 'whole' }, 'next/router': { useRouter: 'whole' }, 'next/navigation': { useParams: 'path', useSearchParams: 'query', usePathname: 'path' }, '@sveltejs/kit': {}, '$app/stores': { page: 'whole' }, '$app/state': { page: 'whole' }, 'svelte-spa-router': { location: 'path', querystring: 'query' },
};
export const CLOCK = ['Date', 'Date.now', 'performance.now', 'Date.()', 'Temporal'];
export const CHANCE = ['Math.random', 'crypto.randomUUID', 'crypto.getRandomValues'];

/** Fields of an event that say which key it was, and those of what it happened on that say what was put in. */
export const KEYS = new Set(['key', 'code', 'keyCode', 'which', 'charCode', 'ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'repeat', 'location']);
export const PUT_IN = new Set(['value', 'checked', 'files', 'selectedIndex', 'selectedOptions', 'valueAsNumber', 'valueAsDate', 'innerText', 'textContent', 'innerHTML', 'selectionStart']);

/** Methods that change the list, the map or the store they are called on. */
export const CHANGES = new Set(['set', 'update', 'push', 'unshift', 'splice', 'add', 'delete', 'clear', 'pop', 'shift', 'next', 'remove', 'reset']);

/** Those of the language that say yes or no. */
export const SAYS = new Set(['includes', 'some', 'every', 'startsWith', 'endsWith', 'test', 'has', 'hasOwnProperty', 'isArray', 'isNaN', 'isFinite', 'isInteger', 'isSafeInteger', 'Boolean', 'matches', 'contains', 'hasAttribute', 'is']);
/** Functions that work a value out by the one they are given, anew whenever what it reads changes. */
export const WORKED = { react: ['useMemo'], vue: ['computed'], 'svelte/store': ['derived'], 'solid-js': ['createMemo'], '@preact/signals-react': ['computed', 'useComputed'], '@angular/core': ['computed'] };

/** Methods of the language that ask what they are given of each entry: only whether that holds counts. */
export const TESTS = new Set(['every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some']);
/** Of those that only read: what they give hangs on the language and the time zone of whoever looks as well. */
export const LOCAL = new Set(['localeCompare', 'toLocaleLowerCase', 'toLocaleString', 'toLocaleUpperCase', 'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds']);
/** Methods and functions of the language that only read what they are given, and give something new. */
export const PURE = new Set([
  'at', 'charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith', 'entries', 'every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'get', 'has', 'includes', 'indexOf', 'join', 'keys', 'lastIndexOf', 'localeCompare', 'map', 'match', 'matchAll', 'normalize', 'padEnd', 'padStart', 'reduce', 'reduceRight', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'some', 'split', 'startsWith', 'substring', 'substr', 'test', 'toFixed', 'toLocaleLowerCase', 'toLocaleString', 'toLocaleUpperCase', 'toLowerCase', 'toReversed', 'toSorted', 'toString', 'toUpperCase', 'trim', 'trimEnd', 'trimStart', 'valueOf', 'values', 'hasOwnProperty', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds', 'toISOString', 'getAttribute', 'contains', 'matches', 'closest', 'hasAttribute',
  'Boolean', 'Number', 'String', 'BigInt', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'isInteger', 'isSafeInteger', 'isArray', 'fromEntries', 'parse', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'abs', 'ceil', 'floor', 'max', 'min', 'pow', 'round', 'sign', 'sqrt', 'trunc', 'hypot', 'log', 'log2', 'log10', 'exp', 'sin', 'cos', 'tan', 'atan2', 'RegExp', 'Set', 'Map', 'Array', 'stringify', 'is', 'of', 'from',
]);
