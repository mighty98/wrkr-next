export function count(from, show, over) {
  let left = from;
  const going = setInterval(() => {
    left -= 1;
    if (left > 0) return show(left);
    clearInterval(going);
    over('Time is up');
  }, 1000);
  show(left);
}
