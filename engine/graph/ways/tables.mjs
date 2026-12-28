// What libraries do that begins a way: facts, like a type file. A library is known by where a value was imported from.

const element = { path: 'path', shows: ['element', 'component', 'render', 'Component', 'lazy', 'children'] };
/**
 * What shows a part of the page for an address. `parts`: elements that do, with the name the address is given by and those of
 * what is shown. `calls`: functions that take a list of them: argument `at`, under `in` when that is an object.
 */
const react = { parts: { Route: element }, calls: Object.fromEntries(['createBrowserRouter', 'createHashRouter', 'createMemoryRouter', 'useRoutes', 'createRoutesStub'].map((n) => [n, element])) };
const vue = { path: 'path', shows: ['component', 'components'], in: 'routes' };
export const SCREENS = {
  'react-router-dom': react, 'react-router': react, wouter: { parts: { Route: element } }, preact: {}, 'preact-router': { parts: { Route: element } }, '@solidjs/router': { parts: { Route: element } }, 'solid-app-router': { parts: { Route: element } },
  'svelte-spa-router': { parts: { Router: { map: 'routes' } } },
  'vue-router': { calls: { createRouter: vue, default: vue } }, '@angular/router': { calls: {} },
};

/** What somebody changes in an element that writes to a name by itself; the others are its size and its place. */
export const PUT_IN = new Set(['value', 'checked', 'group', 'files', 'open', 'innerHTML', 'innerText', 'textContent']);

/** Parts of a library that lead to another page when somebody presses them. */
export const LINKS = { 'react-router-dom': ['Link', 'NavLink'], 'react-router': ['Link', 'NavLink'], 'next/link': ['Link', 'default'], wouter: ['Link'], '@solidjs/router': ['A', 'Link'], gatsby: ['Link'], '@remix-run/react': ['Link', 'NavLink'], '@inertiajs/react': ['Link'], '@inertiajs/vue3': ['Link'] };

/** Methods that tell a library a command by its name: argparse; commander, yargs and cac; thor and rake are of their language. */
export const COMMANDS = { python: ['add_parser'], ecma: ['command'] };
/** Commands that are a file: its name is the command, `runs` the method of the class in it. */
export const COMMAND_FILES = { django: { from: 'django.core.management', at: /(?:^|\/)management\/commands\/(\w+)\.py$/, runs: 'handle' } };

/** Functions that run what they are given at a time somebody writes down. */
export const JOBS = { ecma: { 'node-cron': ['default.schedule', 'schedule'], cron: ['CronJob', 'CronJob.from'], 'node-schedule': ['default.scheduleJob', 'scheduleJob'], croner: ['Cron'], bree: ['default'], agenda: ['default'] } };
