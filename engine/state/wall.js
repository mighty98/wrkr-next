// The login wall, by structure: a page showing a sign-in form. A sign-in
// form has one password field and one other field that identifies the
// account (a name, e-mail address or phone number); a sign-up form has a
// password field and more (two account fields, or a password and its
// confirmation). No words are read.
//
// render.js records whether each render shows a sign-in form (signIn), and
// the coverage tool (engine/static/coverage-from-run.mjs) counts a route that
// shows the sign-in screen as needing sign-in, not reached.

const PASSWORD = 'password';
// Fields that identify an account.
const IDENTIFIER = new Set(['text', 'email', 'tel']);

/** 'sign-in', 'sign-up' or null, from a form's fields ({ type }). */
export function formKind(fields) {
  const passwords = fields.filter((f) => f.type === PASSWORD).length;
  const ids = fields.filter((f) => IDENTIFIER.has(f.type)).length;
  if (passwords === 1 && ids === 1) return 'sign-in';
  if (passwords >= 1 && (ids >= 2 || (passwords === 2 && ids >= 1))) return 'sign-up';
  return null;
}

// In-page: the visible fields of each form that has a visible password field.
const PASSWORD_FORMS = () => {
  const visible = (el) => el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false && el.getClientRects().length > 0;
  return [...document.forms].filter((f) => [...f.elements].some((e) => e.type === 'password' && visible(e)))
    .map((f) => [...f.elements].filter((e) => e.matches('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]), select, textarea') && visible(e) && !e.disabled)
      .map((e) => ({ type: e.localName === 'input' ? e.type || 'text' : e.localName })));
};
/** Does the page show a sign-in form (the login wall)? */
export const showsSignIn = (page) => page.evaluate(PASSWORD_FORMS).then((forms) => forms.some((f) => formKind(f) === 'sign-in'), () => false);
