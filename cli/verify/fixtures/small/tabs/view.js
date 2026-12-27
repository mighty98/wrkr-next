const ON = 'on';   // the class of the one that is chosen
/** How the two look. */
export const style = `.tab { background: white; border: 1px solid gray } .tab.${ON} { background: navy; color: white }`;
/** The classes of a tab. */
export const classes = (nth, at) => (nth === at ? `tab ${ON}` : 'tab');
