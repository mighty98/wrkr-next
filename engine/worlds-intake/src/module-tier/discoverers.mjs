/**
 * The module-tier discoverer of each compiled or static language with a module
 * adapter. Each entry is `{discover, source}`: the discoverer and the URL of
 * its own code, which is part of the adapter identity.
 */
import * as dotnet from './dotnet.mjs';
import * as go from './go.mjs';
import * as jvm from './jvm.mjs';
import * as rust from './rust.mjs';
import {php, python, ruby} from './dynamic.mjs';

export const MODULE_TIER_DISCOVERERS = Object.freeze({dotnet: Object.freeze({discover: dotnet.discover, source: dotnet.source}), go: Object.freeze({discover: go.discover, source: go.source}), jvm: Object.freeze({discover: jvm.discover, source: jvm.source}), rust: Object.freeze({discover: rust.discover, source: rust.source}), python, ruby, php});
