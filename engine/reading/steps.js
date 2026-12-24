// What can be done on a page, step by step: the one list that the runner (cli/verify/drive.js) works off and every
// reader who writes a test is told. `on` is what a person reads on the thing.
export const STEPS = {
  goto: 'open an address of the app; on is the path. The first step',
  click: 'on is the text or label of a button, a link, a tab or anything else with a text',
  dblclick: 'as click, twice',
  rightclick: 'as click, for a context menu',
  hover: 'put the pointer on it',
  focus: 'go to it with the Tab key, to press a key there',
  fill: 'type value into a field; on is its label or placeholder. This replaces what was there',
  select: 'choose value, the text of an option, in a drop-down list; on is its label',
  check: 'tick a box; on is its label',
  press: 'press a key; on is its name, such as Enter, Escape or Control+S',
  back: 'the back button of the browser',
  reload: 'load the page again',
  say_yes: 'from here on, answer every question the browser itself asks with yes',
};
