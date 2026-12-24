// Plain-English explanations per rule: what the check observed, why that
// fails (or may fail) the criterion, and how to fix it. Templated, no model.
//
// The wrkr rules are written here. axe-core rules use axe's own metadata (help,
// description, helpUrl, read from the page at scan time) plus a fix line for
// the rules seen most often; any other axe rule falls back to axe's text.

export const WRKR_RULES = {
  'wrkr/focus-not-visible': {
    title: 'Keyboard focus is not visible',
    why: 'The wrkr tabbed to this element and compared screenshots of it before and after it received focus: the pixels were identical, so a keyboard user cannot see where they are.',
    fix: 'Give the element a visible focus indicator, e.g. `:focus-visible { outline: 2px solid currentColor; outline-offset: 2px }`, and do not remove outlines with `outline: none` without a replacement.',
  },
  'wrkr/focus-obscured': {
    title: 'Focused element is hidden behind other content',
    why: 'When this element received keyboard focus, every sampled point of its box was covered by other author content (often a sticky header, footer, cookie banner or chat widget).',
    fix: 'Make sure focused elements scroll clear of fixed content, e.g. `scroll-padding-top` / `scroll-padding-bottom` on the scrolling container equal to the fixed bar height, or make the overlay non-modal and dismissible.',
  },
  'wrkr/focus-removed-on-focus': {
    title: 'Focus is thrown away as soon as it arrives',
    why: 'The element received focus and then focus left it with nothing focused (for example `onfocus="this.blur()"`, failure technique F55). Keyboard users can never operate it.',
    fix: 'Remove the script that blurs the element on focus. If the control should not be used, disable it (`disabled`) or remove it from the tab order instead.',
  },
  'wrkr/keyboard-trap': {
    title: 'Keyboard trap',
    why: 'Once focus reached this element, neither Tab nor Shift+Tab moved it anywhere else.',
    fix: 'Let Tab and Shift+Tab leave the component. If a widget deliberately keeps focus (a modal dialog), it must offer a documented key (Escape) that releases it, and tell the user.',
  },
  'wrkr/keyboard-trap-cycle': {
    title: 'Keyboard trap: focus cycles among a few controls',
    why: 'Tab kept going round the same few controls (their scripts hand focus to each other) and never reached the rest of the page; Shift+Tab, Escape and any key the page advises did not get out either.',
    fix: 'Remove the scripts that move focus when these controls lose it (`onblur` handlers calling `focus()`). If a widget deliberately keeps focus (a modal dialog), mark it as one (`<dialog>` or `aria-modal="true"`), let Escape close it, and tell the user.',
  },
  'wrkr/reflow-horizontal-scroll': {
    title: 'Content forces horizontal scrolling at 320 CSS px',
    why: 'At a 320 CSS pixel wide viewport (the width WCAG uses for 400% zoom) this element is wider than the viewport, so the page scrolls in two directions.',
    fix: 'Let the element shrink: avoid fixed widths and `min-width` larger than the viewport, allow text to wrap (`overflow-wrap: anywhere`), and use responsive layouts (flex-wrap, grid with `minmax`). Content that needs two dimensions (data tables, maps) is an exception: such items are listed for review.',
  },
  'wrkr/contrast-on-pixels': {
    title: 'Text contrast too low against what is actually behind it',
    why: 'The wrkr rendered the area behind the text with the text hidden and measured the contrast between the text colour and every sampled background pixel (images and gradients included). The worst ratio is below the minimum.',
    fix: 'Darken or lighten the text, or put it on a solid (or overlayed) background so that every part of it meets 4.5:1 (3:1 for large text).',
  },
  'wrkr/contrast-enhanced-on-pixels': {
    title: 'Text contrast below the enhanced level (AAA) against what is behind it',
    why: 'The wrkr rendered the area behind the text with the text hidden and measured its contrast against the background pixels (images and gradients included). It meets the minimum (AA) but not the enhanced level: 7:1, or 4.5:1 for large text.',
    fix: 'Only if you target WCAG AAA: darken or lighten the text, or put it on a solid (or overlayed) background so that every part of it meets 7:1 (4.5:1 for large text).',
  },
  'wrkr/text-spacing-clipped': {
    title: 'Text is cut off when users increase text spacing',
    why: 'With the WCAG 1.4.12 spacing applied (line height 1.5, paragraph spacing 2, letter spacing 0.12, word spacing 0.16, all relative to font size) this content overflows a box that hides overflow, so part of it disappears.',
    fix: 'Do not fix the height of text containers; use `min-height` and let boxes grow, and avoid `overflow: hidden` on text.',
  },
  'wrkr/text-resize-clipped': {
    title: 'Text may be cut off at 200% text size',
    why: 'When text was resized to 200% this content became clipped. Whether the clipped content loses information needs a person to judge.',
    fix: 'Size containers in relative units (`em`, `rem`) or let them grow with their content; avoid fixed pixel heights with hidden overflow.',
  },
  'wrkr/hover-content': {
    title: 'Content shown on hover or focus cannot be dismissed, hovered or kept',
    why: 'Content that appears on pointer hover must be dismissible without moving the pointer (Escape), hoverable (the pointer can move onto it) and persistent until dismissed. The wrkr opened it and one of these did not hold (see detail).',
    fix: 'Close the popup on Escape, keep it open while the pointer is over the trigger or the popup itself, and do not hide it on a timer.',
  },
  'wrkr/layer-opens-without-focus': {
    title: 'A dialog or menu opens but focus stays behind',
    why: 'Activating the control opened a new layer of content, but keyboard focus did not move into it, so keyboard and screen-reader users are left at the trigger, behind the layer.',
    fix: 'Move focus into the layer when it opens (its first focusable element or its heading with `tabindex="-1"`), and return focus to the trigger when it closes. A native `<dialog>` opened with `showModal()` does this.',
  },
  'wrkr/page-language-mismatch': {
    title: 'The page language is declared wrongly',
    why: 'The language detected from the page text does not match the `lang` attribute on `<html>`, so screen readers pronounce the content with the wrong voice and rules.',
    fix: 'Set `<html lang="…">` to the language the page is written in.',
  },
  'wrkr/language-of-part': {
    title: 'A passage may be in a different language than declared',
    why: 'The text of this block reads as another language than the one it inherits. If it is, screen readers will mispronounce it.',
    fix: 'Mark the passage with its language, e.g. `<p lang="fr">`. Proper names and technical terms do not need it.',
  },
  'wrkr/select-changes-context': {
    title: 'Choosing an option changes the page without warning',
    why: 'Changing the selected option of this list navigated or replaced the content immediately. Keyboard users who arrow through options trigger the change before they reach the option they want.',
    fix: 'Apply the selection with a separate button, or warn the user before the control that changing it navigates.',
  },
  'wrkr/animated-gif-no-pause': {
    title: 'Animation runs longer than 5 seconds with no way to stop it',
    why: 'This animated image plays for more than 5 seconds (see detail) and there is no control to pause or stop it, which distracts people with attention or vestibular disorders.',
    fix: 'Stop the animation within 5 seconds, show a still image with a play button, or provide a pause control. Honour `prefers-reduced-motion`.',
  },
  'wrkr/image-text-not-in-alt': {
    title: 'Image shows text its text alternative leaves out',
    why: 'The image shows words or numbers (read by OCR, see detail) that its text alternative does not give: it says something else, is empty, or gives only part of the text. Screen reader users and people who enlarge text miss what everyone else reads.',
    fix: 'Put the text the image shows into its `alt` (or next to the image), or better, use real text styled with CSS instead of an image of text.',
  },
  'wrkr/error-shown-by-colour-only': {
    title: 'Field in error marked by colour only',
    why: 'The form says there are errors, and this field is told apart from the others only by its colours (border, background). People who cannot see the colour, and screen reader users, cannot tell which field is wrong.',
    fix: 'Next to the field, say in text what is wrong (e.g. "Enter your postcode"), link it from the error summary, and set `aria-invalid="true"` on the field.',
  },
  'wrkr/error-field-not-identified': {
    title: 'Error message does not say which field is wrong',
    why: 'The form shows an error message, but no field is marked, named or described as the one in error, so nobody can tell what to fix.',
    fix: 'List each field in error in the summary (linked to the field), put an error message next to each such field, and set `aria-invalid="true"` on it.',
  },
  'wrkr/same-name-different-target': {
    title: 'Links with the same name go to different places',
    why: 'Several links on the page share this accessible name but point to different destinations. Out of context (in a screen reader\'s link list) they are indistinguishable.',
    fix: 'Make each link name unique, or add the distinguishing context to the name, e.g. visually hidden text or `aria-label="Read more about pricing"`.',
  },
  'wrkr/autoplay-audio': {
    title: 'Audio plays automatically',
    why: 'Media on this page starts playing sound on its own. Its sound competes with the screen reader\'s speech.',
    fix: 'Do not autoplay audio, or stop it within 3 seconds, or offer a control at the start of the page to pause or mute it.',
  },
  'wrkr/alt-is-filename': {
    title: 'Image alternative text is a file name',
    why: 'The `alt` text of this image is a file name or a camera-generated name, which tells the user nothing about the image.',
    fix: 'Write `alt` text that conveys what the image shows or does in context, or use `alt=""` if it is purely decorative.',
  },
  'wrkr/alt-is-generic': {
    title: 'Image alternative text may be meaningless',
    why: 'The `alt` text is a generic word such as "image" or "photo". It might be adequate (rarely), so a person must judge.',
    fix: 'Describe the purpose or content of the image, or use `alt=""` if it is decorative.',
  },
  'wrkr/decorative-image-with-title': {
    title: 'Decorative image has a title',
    why: 'This image is marked decorative (`alt=""`) yet has a `title`, which some screen readers announce. Either it carries meaning (then it needs alt text) or the title is noise.',
    fix: 'If the image is meaningful, move the text into `alt`; if it is decorative, remove the `title`.',
  },
  'wrkr/autocomplete-missing': {
    title: 'Personal-data field may need an autocomplete purpose',
    why: 'This field appears to collect information about the user (name, email, address, phone…) but has no `autocomplete` token, so browsers and assistive tools cannot fill it or show its purpose with icons.',
    fix: 'Add the matching token, e.g. `autocomplete="email"`, `autocomplete="given-name"`. If the field is not about the user, no change is needed.',
  },
  'wrkr/click-not-keyboard-accessible': {
    title: 'Clickable element cannot be reached with the keyboard',
    why: 'This element has a click (pointer) handler but is not focusable, so keyboard users cannot reach or activate it.',
    fix: 'Use a native `<button>` or `<a href>`. If you must keep the element, add `tabindex="0"`, a role, and Enter/Space key handling.',
  },
  'wrkr/click-without-role': {
    title: 'Clickable element has no role',
    why: 'This element reacts to clicks but is exposed to assistive technology as plain content, so screen-reader users are not told it is interactive.',
    fix: 'Use a native `<button>` or `<a href>`, or add the appropriate `role` (button, link, tab…) together with keyboard support.',
  },
  'wrkr/role-not-focusable': {
    title: 'Interactive role but not focusable',
    why: 'This element has an interactive ARIA role (e.g. button, tab, checkbox) but cannot receive keyboard focus.',
    fix: 'Add `tabindex="0"` (or use the native element) and handle Enter/Space.',
  },
  'wrkr/custom-control-ignores-keys': {
    title: 'Custom control does not respond to the keyboard',
    why: 'This element is focusable and acts as a control, but no key handler is attached to it or its ancestors, so it cannot be operated from the keyboard. (When the page listens for keys on the document, the wrkr cannot attribute the handler and lists the element for review instead.)',
    fix: 'Handle Enter and Space (and arrow keys where the ARIA pattern requires them), or use the native element, which does this for you.',
  },
  'wrkr/positive-tabindex': {
    title: 'Positive tabindex changes the focus order',
    why: '`tabindex` greater than 0 moves this element ahead of everything else in the tab order. That usually makes the focus order differ from the reading order.',
    fix: 'Use `tabindex="0"` (or none) and order the DOM in the order it should be read and tabbed.',
  },
  'wrkr/heading-level-skipped': {
    title: 'Heading level skipped',
    why: 'This heading is more than one level below the previous heading (e.g. h2 then h4). Screen-reader users navigating by headings may think content is missing. Whether the structure is still correct needs a person.',
    fix: 'Use heading levels that reflect the outline (h2 under h1, h3 under h2…); style headings with CSS rather than choosing levels by size.',
  },
  'wrkr/main-heading-misplaced': {
    title: 'Main heading is not at the start of the main content',
    why: 'The `h1` is not the first heading, or more than half of the page text comes before it, so it may not describe the page\'s main content.',
    fix: 'Put one `h1` naming the page at the start of the main content.',
  },
  'wrkr/link-purpose-unclear': {
    title: 'Link text does not say where it goes',
    why: 'The accessible name of this link is generic ("click here", "more", "read more"). When there is no surrounding sentence that explains it, the purpose cannot be determined; when there is, a person must judge whether that context is enough.',
    fix: 'Make the link text describe the destination, e.g. "Read the 2026 annual report", or add context with `aria-label` / `aria-describedby`.',
  },
  'wrkr/page-title-not-descriptive': {
    title: 'Page title does not describe the page',
    why: 'The `<title>` is a placeholder such as "Untitled" or "Home page", so users cannot tell pages or tabs apart.',
    fix: 'Give every page a unique title that names its topic, e.g. "Tickets – City Lights".',
  },
  'wrkr/instructions-rely-on-senses': {
    title: 'Instructions may rely on shape, colour, size or location',
    why: 'This text refers to something only by how it looks or where it is ("the red button", "on the right"). Users who cannot see the layout cannot follow it.',
    fix: 'Name the thing as well, e.g. "Select Submit (the red button)".',
  },
  'wrkr/field-boundary-contrast': {
    title: 'Form field boundary is not visible enough',
    why: 'Neither the border nor the fill of this input reaches 3:1 contrast against the surrounding background, so people with low vision cannot see where to click or type.',
    fix: 'Give the field a border (or fill) with at least 3:1 contrast against its surroundings.',
  },
  'wrkr/placeholder-only-label': {
    title: 'Field is labelled only by placeholder text',
    why: 'The only label of this field is its placeholder, which disappears as soon as the user types and is usually low-contrast.',
    fix: 'Add a visible `<label for>` (the placeholder can stay as an example).',
  },
  'wrkr/target-too-small': {
    title: 'Click target smaller than 24 × 24 px and crowded',
    why: 'This target is smaller than 24 by 24 CSS pixels and a 24 px circle centred on it overlaps another target, so people with tremor or limited dexterity hit the wrong one.',
    fix: 'Make the target at least 24 × 24 CSS px (padding counts), or space targets so the 24 px circles do not overlap.',
  },
  'wrkr/aria-labelledby-missing-target': {
    title: 'aria-labelledby points at nothing',
    why: 'Every id referenced by `aria-labelledby` is missing from the page, so the element gets no accessible name from it.',
    fix: 'Reference the id of an element that exists and contains the label text, or use `aria-label`.',
  },
  'wrkr/aria-describedby-missing-target': {
    title: 'aria-describedby points at nothing',
    why: 'Every id referenced by `aria-describedby` is missing, so the intended description (often error or help text) is never announced.',
    fix: 'Reference the id of the element that holds the description.',
  },
  'wrkr/label-for-missing-control': {
    title: 'Label points at a control that does not exist',
    why: 'The `for` attribute of this label names an id that no element has, so the label is not associated with any field.',
    fix: 'Set `for` to the `id` of the field it labels.',
  },
  'wrkr/table-without-headers': {
    title: 'Data table without header cells',
    why: 'The browser exposes this table as a data table, but it has no `<th>` (or header role), so screen readers cannot announce which row and column a cell belongs to. Small or layout-like tables are listed for review.',
    fix: 'Mark header cells with `<th scope="col">` / `<th scope="row">`. If the table is only for layout, use CSS layout instead or `role="presentation"`.',
  },
  'wrkr/duplicate-id-referenced': {
    title: 'Duplicate id used by a label or ARIA reference',
    why: 'Several elements share this `id`, and a label or ARIA attribute refers to it, so the reference resolves to the first one only and the others lose their label or description.',
    fix: 'Make ids unique (generate them per component instance).',
  },
  'wrkr/video-without-captions': {
    title: 'Video may lack captions',
    why: 'This video has no captions or subtitles track. If it has speech or meaningful sound, deaf users miss it (captions can also be burned in, which a person must check).',
    fix: 'Add `<track kind="captions" src="…" srclang="…">` or captions in the player.',
  },
  'wrkr/button-ignores-space': {
    title: 'Button does not respond to Space',
    why: 'Best practice (ARIA Authoring Practices), not a WCAG failure: Enter works, so the control is keyboard operable. This element says it is a button (role="button"), and screen reader users expect Space to press it too; Enter does something, Space does nothing. Reported only with --best-practice.',
    fix: 'Use a real `<button>`, or handle Space (on keyup) as well as Enter; a link that navigates should keep the link role.',
  },
  'wrkr/audio-needs-transcript': {
    title: 'Audio may lack a transcript',
    why: 'Prerecorded audio needs a text alternative (a transcript) for people who cannot hear it. Whether one is provided nearby, and is equivalent, needs a person.',
    fix: 'Publish a transcript next to the player, or link to it from there.',
  },
  'wrkr/field-labels-not-unique': {
    title: 'Fields share the same label',
    why: 'Several fields in one form have the same label, so the label cannot tell a user (or a screen reader listing the fields) which one is which.',
    fix: 'Give each field a label that says what it is for (e.g. "Your name", "Guest name"), or group them in fieldsets with legends.',
  },
  'wrkr/text-styled-as-heading': {
    title: 'Text looks like a heading but is not marked up as one',
    why: 'This short text is much larger (or larger and bold) than the body text and is followed by content, so it looks like a heading. Screen reader users navigate by headings and will not find it.',
    fix: 'If it heads the content after it, use a heading element (`<h2>`…`<h6>`) at the right level and style that.',
  },
  'wrkr/list-not-marked-up': {
    title: 'Lines look like a list but are not marked up as one',
    why: 'Consecutive lines start with a bullet character, a number or a small bullet image. Screen readers do not announce them as a list or say how many items it has.',
    fix: 'Use `<ul>` or `<ol>` with `<li>` items, and style the markers with CSS.',
  },
  'wrkr/moving-content-no-pause': {
    title: 'Scrolling text cannot be paused or stopped',
    why: 'A `<marquee>` moves its content for more than 5 seconds and offers no way to pause, stop or hide it (failure F16). Moving text is hard or impossible to read for many people and distracts from the rest of the page.',
    fix: 'Show the content as static text. If it must move, use CSS animation with a visible pause button, and honour `prefers-reduced-motion`.',
  },
  'wrkr/colour-only-groups': {
    title: 'Items may be told apart by colour alone',
    why: 'Items in this list or table fall into groups that differ only in text colour, and the text before them gives the colours a meaning. People who cannot tell those colours apart cannot tell which item is which.',
    fix: 'Add a cue that is not colour: a word ("poisonous"), an icon with a text alternative, or separate lists with headings.',
  },
  'wrkr/frame-title-unrelated': {
    title: 'Frame title may not describe the frame',
    why: 'The frame\'s `title` shares no word with the title or main heading of the page inside it, so it may not tell screen reader users what the frame holds.',
    fix: 'Give the frame a title that names its content, e.g. "Map of the venue".',
  },
  'wrkr/content-disappears-on-timer': {
    title: 'Message disappears on a timer',
    why: 'This text appears after a user action and a timer removes it again within 20 seconds, with nothing done by the user. Many people cannot read it in that time, and screen reader users may never reach it.',
    fix: 'Keep the message until the user dismisses it, or let the user turn off or extend the time limit.',
  },
  'wrkr/image-alt-not-equivalent': {
    title: 'Text alternative does not match the image',
    why: 'A judge that looked at this image and its text alternative found that the alternative does not serve the same purpose: it is wrong, describes how the image looks instead of what it says, or leaves out what the image conveys. Screen reader users get only the alternative.',
    fix: 'Write the alternative from what the image conveys on this page: the words of an image of text, the name in a logo, the data or point of a chart.',
  },
  'wrkr/emphasis-not-marked-up': {
    title: 'Emphasis shown by style only',
    why: 'This text is made bold or italic with CSS or a presentational tag, and a judge found the styling carries meaning (stress, importance). Assistive technology does not convey it.',
    fix: 'Use `em` for stress and `strong` for importance, and style those.',
  },
  'wrkr/list-item-outside-list': {
    title: 'List item is not inside a list',
    why: 'An `<li>` is shown with a list marker but is not inside `<ul>`, `<ol>` or `<menu>`, so the browser cannot expose a list: screen readers do not announce the list or how many items it has.',
    fix: 'Wrap the items in `<ul>` or `<ol>`, or use another element if they are not a list.',
  },
  'wrkr/link-name-not-text': {
    title: 'Link text has no words',
    why: 'The link\'s accessible name is only punctuation or symbols (such as "." or "»"), which tells a screen reader user nothing about where it goes.',
    fix: 'Put the words that describe the destination inside the link.',
  },
  'wrkr/link-colour-only-on-hover': {
    title: 'Link is told apart from its text by colour only',
    why: 'The link has no underline or other non-colour mark; its colour has at least 3:1 contrast with the text around it, but technique G183 also needs a cue other than colour when the pointer is on it, and hovering it adds none (failure F73).',
    fix: 'Underline links in running text, or at least add an underline (or another non-colour cue) on hover and focus.',
  },
  'wrkr/control-has-several-labels': {
    title: 'Field has more than one label',
    why: 'Several `<label>` elements point at this field. Assistive technologies differ in which they announce, so the name may be incomplete.',
    fix: 'Use one label; put extra hints in `aria-describedby`.',
  },
  'wrkr/css-generated-text': {
    title: 'Meaningful text inserted with CSS',
    why: 'This element gets words from CSS `content`. CSS text is not reliably exposed to assistive technology and disappears when styles are off.',
    fix: 'Put meaningful text in the HTML; keep CSS `content` for decoration.',
  },
  'wrkr/reflow-region-scrolls-sideways': {
    title: 'A region needs sideways scrolling at 320 px wide',
    why: 'At 320 CSS pixels wide (400% zoom on a laptop) this box makes people scroll sideways to read its lines, even though the page itself fits. Reading then means scrolling back and forth for every line.',
    fix: 'Let the text wrap inside the box (no fixed widths, `white-space: nowrap` or wide preformatted lines). Data tables, maps and code that truly need two dimensions are exempt.',
  },
  'wrkr/hover-only-controls': {
    title: 'Controls appear on hover but not on keyboard focus',
    why: 'Links or buttons show up only when the pointer hovers here. Someone using a keyboard never sees them, so they cannot reach or use them.',
    fix: 'Show the same controls on `:focus-within` as on `:hover`, or keep them visible all the time.',
  },
  'wrkr/layer-control-unreachable': {
    title: 'A control in a menu or dialog cannot be reached by keyboard',
    why: 'This control, inside a layer that opens (a menu, popover or dialog), never received focus by Tab, yet clicking it does something. Keyboard users cannot use it.',
    fix: 'Use a real `<button>` or `<a href>`, or give it `tabindex="0"` with Enter and Space handlers, and keep it in the tab order while the layer is open.',
  },
  'wrkr/character-key-shortcut': {
    title: 'Single-key shortcut with no way to turn it off',
    why: 'Pressing one character key (a letter, number or symbol) triggers an action here. Speech-input users fire these by accident when they dictate, and nothing on the page turns them off or remaps them.',
    fix: 'Let people turn single-key shortcuts off or remap them to use a modifier (Ctrl, Alt), or make them work only while the control that owns them has focus.',
  },
  'wrkr/motion-no-control-alternative': {
    title: 'Something works only by moving the device',
    why: 'This responds to shaking or tilting the device, and no button or control on the page does the same. People who cannot move their device, or who have it mounted, cannot use it.',
    fix: 'Offer a button or other control that does the same thing as the motion.',
  },
  'wrkr/motion-cannot-be-turned-off': {
    title: 'Responding to device motion cannot be turned off',
    why: 'This responds to shaking or tilting the device and nothing on the page stops it, so a tremor or a bump on a bus can trigger it by accident.',
    fix: 'Add a setting that turns motion responses off.',
  },
  'wrkr/image-of-text': {
    title: 'Text is shown as an image',
    why: 'This image contains readable text. Image text cannot be resized, recoloured or re-spaced by the reader, gets blurry when zoomed, and screen readers get only what the alt text says.',
    fix: 'Use real text styled with CSS. If the lettering itself is essential (a logo), keep the image and put the same words in its alt text.',
  },
  'wrkr/paste-blocked-on-login': {
    title: 'Paste is blocked in a sign-in field',
    why: 'This field cancels paste, so a password manager or a copied password cannot fill it. Sign-in then depends on remembering and typing it, a cognitive test.',
    fix: 'Remove the paste block (the `paste` handler that calls `preventDefault()`, or `onpaste="return false"`).',
  },
  'wrkr/activates-on-pointer-down': {
    title: 'Pressing acts before the pointer is released',
    why: 'This control acts as soon as it is pressed, so someone who presses by mistake cannot slide off to cancel, as they can with a normal button.',
    fix: 'Act on `click` (or `pointerup`) instead of `mousedown`/`pointerdown`/`touchstart`, unless acting on press is essential (a piano key).',
  },
  'wrkr/flashes-above-threshold': {
    title: 'Content flashes more than 3 times a second',
    why: 'An area large enough to matter flashes more than three times in one second. That can cause seizures in people with photosensitive epilepsy.',
    fix: 'Slow the flashing to 3 or fewer a second, make the flashing area much smaller, or reduce the contrast of the flash.',
  },
  'wrkr/gesture-without-single-pointer': {
    title: 'Works only with a swipe, drag or multi-finger gesture',
    why: 'This needs a path gesture (a swipe or drag) or more than one finger, and no simple tap or click nearby does the same. People using one finger, a head pointer or a mouth stick cannot do it.',
    fix: 'Add buttons (previous and next, plus and minus) that do the same with a single tap or click.',
  },
  'wrkr/redundant-entry': {
    title: 'Asks again for something already entered',
    why: 'This step asks for information the user already gave earlier in the same process. Re-entering it is tiring and error-prone, especially for people with memory or motor impairments.',
    fix: 'Fill it in from what was entered before, or offer it to pick (for example "same as billing address"). Asking again is fine only when it is essential or needed for security.',
  },
  'wrkr/commitment-not-confirmed': {
    title: 'A binding submission has no chance to check or undo',
    why: 'Submitting this commits the user (money, a contract or their data), and the page shows no review, confirmation or undo step. A typo can cost them.',
    fix: 'Add at least one: a review-and-confirm step before the submission, a way to undo it afterwards, or a check of the input that lets them correct it.',
  },
};

// Fix lines for frequently seen axe rules (the rest use axe's own help text).
// How to fix the IBM Equal Access rules that axe has no rule for (the ones it reports beside axe).
export const IBM_FIX = {
  input_label_visible: 'Give the field a visible <label> (or visible text tied to it with aria-labelledby). A placeholder disappears as soon as someone types, so it is not a label.',
  input_placeholder_label_visible: 'Add a visible label; keep the placeholder only as an example of the expected input.',
  label_name_visible: 'Make the accessible name start with (or contain) the visible label text, so voice users can say what they see.',
  aria_content_in_landmark: 'Put all content inside a landmark (header, nav, main, footer, or a region with a name).',
  element_tabbable_visible: 'Keep every element that takes keyboard focus visible when it has focus.',
  element_tabbable_unobscured: 'Make sure a sticky header, footer or dialog does not cover the element that has focus.',
  target_spacing_sufficient: 'Make the target at least 24 by 24 CSS pixels, or leave that much space around it.',
  input_autocomplete_valid: 'Use a valid autocomplete token (for example email, name, cc-number) that matches what the field asks for.',
  text_contrast_sufficient: 'Raise the contrast between the text and its background to at least 4.5:1 (3:1 for large text).',
  style_color_misuse: 'Do not use color alone to carry meaning: add text, an icon or a pattern as well.',
  error_message_exists: 'Show a text message that says what is wrong with the field and how to correct it.',
};

export const AXE_FIX = {
  'color-contrast': 'Change the text or background colour so the ratio is at least 4.5:1 (3:1 for large text: 24px, or 18.66px bold).',
  'image-alt': 'Add an `alt` attribute: text that conveys the image\'s content or purpose, or `alt=""` if it is decorative.',
  'input-image-alt': 'Give the image button an `alt` that names its action, e.g. `alt="Search"`.',
  'area-alt': 'Give each `<area>` an `alt` naming its destination.',
  'label': 'Associate a visible `<label for="id">` with the field, or wrap the field in the label.',
  'select-name': 'Associate a `<label>` with the select.',
  'link-name': 'Put text inside the link, or give an icon link an `aria-label` / an image inside it an `alt`.',
  'button-name': 'Put text inside the button, or give an icon button an `aria-label`.',
  'html-has-lang': 'Add `lang` to `<html>`, e.g. `<html lang="en">`.',
  'html-lang-valid': 'Use a valid BCP 47 language tag in `lang`, e.g. `en`, `fr-CA`.',
  'document-title': 'Add a `<title>` that describes the page.',
  'frame-title': 'Give the iframe a `title` describing its content.',
  'duplicate-id-aria': 'Make ids referenced by ARIA attributes unique.',
  'list': 'Only put `<li>` (or script/template) elements directly inside `<ul>` / `<ol>`.',
  'listitem': 'Place `<li>` elements inside a `<ul>` or `<ol>`.',
  'heading-order': 'Use heading levels in order without skipping.',
  'page-has-heading-one': 'Add one `<h1>` that names the page.',
  'landmark-one-main': 'Wrap the main content in `<main>`.',
  'meta-viewport': 'Remove `user-scalable=no` and `maximum-scale` below 2 from the viewport meta tag.',
  'td-headers-attr': 'Make every id in a cell\'s `headers` attribute refer to a header cell in the same table.',
  'th-has-data-cells': 'Remove header cells that label no data cells, or restructure the table.',
  'aria-allowed-attr': 'Remove ARIA attributes the element\'s role does not support.',
  'aria-required-attr': 'Add the ARIA attributes the role requires (e.g. `aria-checked` for `role="checkbox"`).',
  'aria-valid-attr-value': 'Fix the attribute value so it is valid for that ARIA attribute (ids must exist, tokens must be allowed).',
  'aria-hidden-focus': 'Do not hide focusable elements with `aria-hidden="true"`; remove them from the tab order or un-hide them.',
  'nested-interactive': 'Do not put interactive elements inside other interactive elements; make them siblings.',
  'scrollable-region-focusable': 'Make scrollable regions focusable (`tabindex="0"`) with a name, or ensure they contain focusable content.',
  'link-in-text-block': 'Distinguish links in text by more than colour (underline), or give them 3:1 contrast with the surrounding text plus a non-colour cue on focus and hover.',
  'blink': 'Remove `<blink>`.',
  'marquee': 'Replace `<marquee>` with static content or content the user can pause.',
  'object-alt': 'Give the `<object>` a text alternative.',
  'svg-img-alt': 'Give `role="img"` SVGs a name with `<title>` or `aria-label`.',
  'role-img-alt': 'Give `role="img"` elements a name with `aria-label`.',
  'empty-heading': 'Put text in the heading, or remove the heading element.',
  'empty-table-header': 'Put text in the header cell.',
  'tabindex': 'Use `tabindex="0"` or `-1`; order the DOM instead of using positive values.',
  'region': 'Place content inside landmarks (`<header>`, `<nav>`, `<main>`, `<footer>`).',
  'autocomplete-valid': 'Use a valid `autocomplete` token for the field\'s purpose.',
  'form-field-multiple-labels': 'Use one label per field.',
  'label-title-only': 'Add a visible label; `title` alone is not enough.',
  'presentation-role-conflict': 'Remove focusability or global ARIA attributes from elements with `role="none"` / `presentation`.',
  'valid-lang': 'Use valid language tags in `lang` attributes.',
  'video-caption': 'Add a captions track to the video.',
  'bypass': 'Add a "skip to main content" link, landmarks or headings so users can bypass repeated blocks.',
};

// The computed styles worth showing for a rule: the properties the check
// measures (or that decide the outcome).
const STYLE_SETS = {
  contrast: ['color', 'background-color', 'background-image', 'opacity', 'font-size', 'font-weight', 'text-shadow'],
  focus: ['outline-style', 'outline-width', 'outline-color', 'outline-offset', 'box-shadow', 'border-color', 'background-color', 'text-decoration-line'],
  obscured: ['position', 'z-index', 'scroll-margin-top', 'scroll-margin-bottom'],
  box: ['display', 'position', 'width', 'height', 'min-width', 'max-width', 'white-space', 'overflow-x', 'flex-wrap'],
  clip: ['height', 'max-height', 'overflow', 'overflow-y', 'line-height', 'font-size', 'white-space', 'text-overflow'],
  target: ['width', 'height', 'padding', 'margin', 'display', 'font-size'],
  field: ['border-top-color', 'border-top-width', 'border-top-style', 'background-color', 'box-shadow'],
  visibility: ['display', 'visibility', 'opacity', 'position', 'clip-path'],
  generated: ['content'],
};
const RULE_STYLES = {
  'wrkr/contrast-on-pixels': 'contrast', 'axe/color-contrast': 'contrast', 'axe/color-contrast-enhanced': 'contrast', 'axe/link-in-text-block': 'contrast',
  'wrkr/focus-not-visible': 'focus', 'wrkr/focus-obscured': 'obscured',
  'wrkr/reflow-horizontal-scroll': 'box',
  'wrkr/text-spacing-clipped': 'clip', 'wrkr/text-resize-clipped': 'clip',
  'wrkr/target-too-small': 'target', 'axe/target-size': 'target',
  'wrkr/field-boundary-contrast': 'field',
  'wrkr/css-generated-text': 'generated',
};
export const stylesFor = (rule) => STYLE_SETS[RULE_STYLES[rule] ?? 'visibility'];
export const ALL_STYLE_PROPS = [...new Set(Object.values(STYLE_SETS).flat())];

// Explanation for one rule, given axe's metadata for axe rules.
export function explain(rule, axeMeta = {}) {
  if (WRKR_RULES[rule]) return { ...WRKR_RULES[rule], source: 'the wrkr' };
  if (rule.startsWith('ibm/')) {
    // IBM Equal Access: its own title and message (kept by engine/check.js), never credited to axe.
    const id = rule.slice(4), m = axeMeta[rule];
    const words = id.replace(/_/g, ' ');
    return {
      title: m?.help ?? `${words[0].toUpperCase()}${words.slice(1)}`,
      why: `${m?.description ? `${m.description.replace(/\.?$/, '.')} ` : ''}(IBM Equal Access rule \`${id}\`.)`,
      fix: IBM_FIX[id] ?? (m?.help ? `${m.help}.` : 'See the rule documentation.'),
      url: m?.helpUrl ?? undefined,
      source: 'IBM Equal Access',
    };
  }
  if (rule.startsWith('wrkr/')) {
    // A rule of ours with no entry above: never credit it to axe (report/rules.test.mjs keeps the table complete).
    const words = rule.slice(5).replace(/-/g, ' ');
    return { title: `${words[0].toUpperCase()}${words.slice(1)}`, why: `wrkr rule \`${rule}\`.`, fix: 'See the detail of the finding.', source: 'the wrkr' };
  }
  const id = rule.replace(/^axe\//, '');
  const m = axeMeta[id];
  return {
    title: m?.help ?? id,
    why: m ? `${m.description} (axe-core rule \`${id}\`).` : `axe-core rule \`${id}\`.`,
    fix: AXE_FIX[id] ?? (m ? `${m.help}.` : 'See the rule documentation.'),
    url: m?.helpUrl,
    source: 'axe-core',
  };
}
