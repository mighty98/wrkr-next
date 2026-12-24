// How the engine knows that a relationship in the code is real.
//   exact    followed through imports, types and values: the symbol is the one, not a namesake
//   checked  a check found the real file and what it exports
//   lexical  the same name was found: it may be another symbol
export const RESOLUTION = Object.freeze({ exact: 'exact', checked: 'checked', lexical: 'lexical' });
