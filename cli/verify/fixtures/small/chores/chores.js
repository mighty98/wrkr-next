export const setAll = (chores, on) => chores.map((c) => ({ ...c, done: on }));
