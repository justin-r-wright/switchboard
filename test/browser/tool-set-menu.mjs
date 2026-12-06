// Evaluate in the settings page with an unused set open. Seed classes named
// empty, almost-full and full with 0, 29 and 30 tool refs, then open Add to class.
export function checkToolSetMenu(width = 375) {
  const viewport = document.documentElement;
  if (window.innerWidth !== width) throw new Error(`Expected a ${width}px viewport`);

  const menu = document.querySelector('.fadd .menu:not([hidden])');
  if (!menu) throw new Error('Open the Add to class menu first');

  const choices = [...menu.querySelectorAll('button')];
  const warning = menu.querySelector('.disabled-reason');
  if (choices.map(button => button.textContent).join(', ') !== 'empty, almost-full, full' ||
      choices.map(button => button.disabled).join(', ') !== 'false, false, true' ||
      warning?.textContent !== 'A class can list up to 30 tools and sets.') {
    throw new Error('Expected the 0-, 29- and 30-ref fixture with one capacity warning');
  }

  const { left, right } = menu.getBoundingClientRect();
  if (left < 0 || right > viewport.clientWidth || viewport.scrollWidth > viewport.clientWidth) {
    throw new Error(`Menu spans x=${left} to ${right} in a ${viewport.clientWidth}px page`);
  }
  for (const item of [...choices, warning]) {
    const range = document.createRange();
    range.selectNodeContents(item);
    const rects = [...range.getClientRects()];
    if (!rects.length || rects.some(rect => rect.left < left || rect.right > right)) {
      throw new Error(`Menu text is clipped: ${item.textContent}`);
    }
  }
  return { width, left, right };
}
