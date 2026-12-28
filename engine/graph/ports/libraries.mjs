// What the functions of HTTP libraries do: facts, like a type file. A library is known by where a value was imported
// from, never by what a variable is called. One that is not here is not guessed at: see `unknown` in callers.mjs.
//
// A library is { [name imported]: thing }, 'default' for the module itself. A thing is
//   request  { url, method, body, json, gives }: this is a request. `url`, `method` and `body` say where each is written:
//            '0' the first argument, '1.body' the field `body` of the second, 'kw.json' a named argument;
//            `verb` the method that is meant; `gives` the way from the result to the answer's content
//   makes    calling it gives another thing; `base` where the start of every address is written
//   has      what can be taken out of it by name
//   sets     fields that, set anywhere, count for every request made with it

const VERBS = ['get', 'head', 'delete', 'options', 'post', 'put', 'patch'];
const verbs = (make, names = VERBS) => Object.fromEntries(names.map((v) => [v, { request: { verb: v.toUpperCase(), ...make(v) } }]));
const carries = (v) => v === 'post' || v === 'put' || v === 'patch';

const FETCH = { request: { url: '0', method: '1.method', verb: 'GET', body: '1.body', gives: [['json', CALL()], ['text', CALL()]] } };
function CALL() { return '()'; }
/** Any one thing of a list. */
export const ITEM = '[]';

const axios = {
  request: { url: ['0.url', '0'], method: ['0.method', '1.method'], verb: 'GET', body: ['0.data', '1.data'], base: ['0.baseURL', '1.baseURL'], gives: [['data']] },
  sets: { base: ['defaults', 'baseURL'] },
  has: { ...verbs((v) => ({ url: '0', base: carries(v) ? '2.baseURL' : '1.baseURL', body: carries(v) ? '1' : '1.data', gives: [['data']] })) },
};
axios.has.request = { request: { ...axios.request, url: '0.url', method: '0.method', body: '0.data', base: '0.baseURL' } };
axios.has.create = { makes: axios, base: '0.baseURL' };
axios.has.default = axios;

/** `got(url, { method, json })` and `got.post(url, { json })`: ky, got, ofetch. */
const short = (body, base, gives) => {
  const thing = { request: { url: '0', method: '1.method', verb: 'GET', body, base: `1.${base}`, gives } };
  thing.has = verbs(() => ({ url: '0', body, base: `1.${base}`, gives }));
  for (const n of ['create', 'extend']) thing.has[n] = { makes: thing, base: `0.${base}` };
  return thing;
};
const ky = short(['1.json', '1.body'], 'prefixUrl', [['json', CALL()]]);
const got = short(['1.json', '1.body'], 'prefixUrl', [['json', CALL()], ['body']]);
const ofetch = short('1.body', 'baseURL', [[]]);

const jquery = {
  has: {
    ajax: { request: { url: ['0.url', '0'], method: ['0.method', '0.type', '1.method', '1.type'], verb: 'GET', body: ['0.data', '1.data'], gives: [[]] } },
    get: { request: { url: '0', verb: 'GET', gives: [[]] } }, getJSON: { request: { url: '0', verb: 'GET', gives: [[]] } },
    post: { request: { url: '0', verb: 'POST', body: '1', gives: [[]] } },
  },
};

const angular = { has: { ...verbs((v) => ({ url: '0', body: carries(v) ? '1' : '1.body', gives: [] })), request: { request: { method: '0', url: '1', body: '2.body', gives: [] } } } };

/** requests and httpx: `requests.post(url, json=body)`, and the same on a session. */
const pythonic = { ...verbs((v) => ({ url: ['0', 'kw.url'], body: ['kw.json', 'kw.data', ...(carries(v) ? ['1'] : [])], gives: [['json', CALL()]] })), request: { request: { method: ['0', 'kw.method'], url: ['1', 'kw.url'], body: ['kw.json', 'kw.data'], gives: [['json', CALL()]] } } };
const client = { makes: { has: pythonic }, base: 'kw.base_url' };

const goRequest = (url, method, body, verb) => ({ request: { url, method, body, verb, gives: [] } });
const goClient = { Get: goRequest('0', undefined, undefined, 'GET'), Head: goRequest('0', undefined, undefined, 'HEAD'), Post: goRequest('0', undefined, '2', 'POST'), PostForm: goRequest('0', undefined, '1', 'POST') };

export const LIBRARIES = {
  ecma: {
    axios: { default: axios, axios },
    ky: { default: ky }, got: { default: got, got }, ofetch: { ofetch, $fetch: ofetch },
    'node-fetch': { default: FETCH }, 'cross-fetch': { default: FETCH, fetch: FETCH }, 'isomorphic-fetch': { default: FETCH }, undici: { fetch: FETCH },
    'rxjs/fetch': { fromFetch: FETCH },
    jquery: { default: jquery },
    '@angular/common/http': { HttpClient: angular },
  },
  python: {
    requests: { default: { has: { ...pythonic, Session: client, session: client } } },
    httpx: { default: { has: { ...pythonic, Client: client, AsyncClient: client } } },
  },
  go: {
    'net/http': { default: { has: { ...goClient, NewRequest: goRequest('1', '0', '2'), NewRequestWithContext: goRequest('2', '1', '3') } }, Client: { has: goClient } },
  },
};

/** Is this type of a library one that a table says something of? */
export const isKnown = (lang, { from, name }) => !!LIBRARIES[lang]?.[from]?.[name] || !!TYPED[lang]?.[from]?.includes(name);
/** Types that are looked for by name elsewhere: what a request is in Go. */
const TYPED = { go: { 'net/http': ['Request', 'ResponseWriter'] } };

/** What a language has without an import. In a browser every one of these is also on `window`. */
export const SURROUNDINGS = { ecma: { fetch: FETCH, $fetch: ofetch, jQuery: jquery, $: jquery } };
export const EVERYWHERE = { ecma: ['window', 'globalThis', 'self'] };

/** Functions that give back what they are given: { [module]: { [name]: argument } }, no module for the language's own. */
export const KEEPS = {
  python: { typing: { cast: 1 } },
  ecma: { null: { 'Promise.resolve': 0, 'Promise.all': 0, 'Object.freeze': 0, structuredClone: 0 }, react: { useCallback: 0, memo: 0, forwardRef: 0 }, rxjs: { lastValueFrom: 0, firstValueFrom: 0, from: 0 }, '@tanstack/react-query': { queryOptions: 0, infiniteQueryOptions: 0 } },
};
/** Functions that give back what the function they are given gives. */
export const GIVES = { ecma: { react: { useMemo: 0 } } };
/** Functions that hand on what they are given in another form. */
export const SAME = {
  ecma: { null: { 'JSON.stringify': 0, 'JSON.parse': 0 } },
  python: { json: { dumps: 0, loads: 0 }, orjson: { dumps: 0, loads: 0 }, simplejson: { dumps: 0, loads: 0 } },
  go: { 'encoding/json': { Marshal: 0 }, bytes: { NewReader: 0, NewBuffer: 0, NewBufferString: 0 }, io: { ReadAll: 0, NopCloser: 0, LimitReader: 0 }, 'io/ioutil': { ReadAll: 0 } },
};

/** Methods that give back what the call before them was given. */
export const BACK = { go: { bytes: { 'NewBuffer.().Bytes': true, 'NewBuffer.().String': true } } };

/**
 * Functions that are given to a library, and what it calls them with. `fn` and `to` say where in the call each is
 * written, as above; an object is made of the places its fields are in. `later`: names on what the call gives that call
 * the function with their own arguments. `gives` is where in what the call gives the function's own result is, unless one
 * named by `turns` makes something else of it; `told` are functions that get that result as their first argument.
 */
const query = { fn: '0.queryFn', to: [{ queryKey: '0.queryKey' }], gives: ['data'], turns: '0.select' };
const reactQuery = {
  useQuery: query, useSuspenseQuery: query, usePrefetchQuery: query, useInfiniteQuery: { ...query, gives: ['data', 'pages', ITEM] },
  useMutation: { fn: '0.mutationFn', later: ['mutate', 'mutateAsync'], gives: [], told: '0.onSuccess' },
};
const later = (gives) => ({ fn: '0', to: [], gives });
const swr = { fn: '1', to: ['0'], gives: ['data'] };
export const HANDS = {
  ecma: { '@tanstack/react-query': reactQuery, 'react-query': reactQuery, swr: { default: swr }, 'swr/immutable': { default: swr }, 'swr/mutation': { default: { ...swr, gives: [], later: ['trigger'] } }, 'react-use': { useAsync: later(['value']), useAsyncRetry: later(['value']), useAsyncFn: later([0, 'value']) }, 'react-use/lib/useAsync': { default: later(['value']) }, 'react-use/lib/useAsyncFn': { default: later([0, 'value']) } },
};

/**
 * What an answer becomes in the hands of a language or a library, for whoever follows it (flow.mjs).
 *   LISTS    methods of a list: the same list, one of its things, a list made of what a function gives for each, the things
 *            of its lists, it and more, one thing made of all, or nothing that matters. The function gets each thing first, or second where all are made into one
 *   WAITS    the same for a promise and what else is waited for: the same value, or what the function makes of it
 *   STREAMS  what stands between a value and whoever waits for it in `pipe`: the same value, or what a function makes of it
 *   STATES   what is given to a function comes back: `const [order, setOrder] = useState()`, `this.setState({ order })`
 *   LOOKS    functions that say something of a value and do not keep it
 */
export const LISTS = {
  ecma: { __proto__: null, filter: 'same', slice: 'same', sort: 'same', reverse: 'same', toSorted: 'same', toReversed: 'same', find: 'one', findLast: 'one', at: 'one', pop: 'one', shift: 'one', map: 'each', flatMap: 'each flat', flat: 'flat', reduce: 'all', reduceRight: 'all', concat: 'join', forEach: 'no', some: 'no', every: 'no', findIndex: 'no', findLastIndex: 'no' },
};
export const WAITS = { ecma: { __proto__: null, then: 'made', catch: 'same', finally: 'same', toPromise: 'same' } };
/** What of the language puts fields into an object that is there: functions, into their first argument, and methods, into what they are called on. 'all': the fields of the rest; 'one': the one that is named; 'any': nothing is said of what it is; 'out': the one that is named is taken out, or any. */
export const FILLS = { ecma: { of: { __proto__: null, 'Object.assign': 'all', 'Reflect.set': 'one', 'Object.defineProperty': 'any', 'Object.defineProperties': 'any' }, on: { __proto__: null } }, python: { of: { __proto__: null }, on: { __proto__: null, update: 'all', setdefault: 'one', pop: 'out', popitem: 'out', clear: 'out' } } };
/** Methods that put something into a list. */
export const PUTS = { ecma: { __proto__: null, push: true, unshift: true }, python: { __proto__: null, append: true } };
const streams = { map: 'made', mergeMap: 'made', switchMap: 'made', concatMap: 'made', exhaustMap: 'made', tap: 'same', filter: 'same', finalize: 'same', share: 'same', shareReplay: 'same', take: 'same', first: 'same', last: 'same', takeUntil: 'same', takeWhile: 'same', retry: 'same', retryWhen: 'same', delay: 'same', debounceTime: 'same', distinctUntilChanged: 'same', timeout: 'same', catchError: 'same', throwIfEmpty: 'same', observeOn: 'same', subscribeOn: 'same' };
export const STREAMS = { ecma: { rxjs: streams, 'rxjs/operators': streams } };
export const STATES = { ecma: { react: { useState: true } } };
export const STATEFUL = { ecma: { react: { Component: { field: 'state', set: 'setState' }, PureComponent: { field: 'state', set: 'setState' } } } };
export const LOOKS = { ecma: { null: ['Array.isArray', 'Boolean', 'String', 'Number', 'isNaN', 'console.log', 'console.warn', 'console.error', 'console.debug', 'console.info', 'Promise.allSettled'], react: ['useEffect', 'useLayoutEffect', 'useInsertionEffect'] } };
/** Types of a library that only hold another one: a promise by any other name. */
export const HOLDERS = { ecma: { rxjs: { Observable: 0, Subject: 0 } } };

/** Functions that read a text into something of the program: the argument with the text (`made`: the first one of the call that made the reader), and the one that is filled. */
export const DECODES = {
  go: {
    'encoding/json': { 'NewDecoder.().Decode': { from: 'made', into: 0 }, Unmarshal: { from: 0, into: 1 } },
  },
};
