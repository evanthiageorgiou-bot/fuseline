/** Tiny element factory: h('div.a.b', { title: 'x' }, child, 'text'). */
type Child = Node | string;
export const h = <K extends keyof HTMLElementTagNameMap = 'div'>(spec: K | `${K}.${string}`, attrs: Record<string, string | EventListener> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] => {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag as K);
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'function') el.addEventListener(k, v);
    else el.setAttribute(k, v);
  }
  el.append(...kids);
  return el;
};

const texts = new WeakMap<Element, string>();
/** Writes text only when it changed, so an idle HUD costs no layout. */
export const setText = (el: Element, t: string): void => {
  if (texts.get(el) === t) return;
  texts.set(el, t);
  el.textContent = t;
};
const styles = new WeakMap<HTMLElement, Map<string, string>>();
export const setStyle = (el: HTMLElement, k: string, v: string): void => {
  let m = styles.get(el);
  if (!m) styles.set(el, (m = new Map()));
  if (m.get(k) === v) return;
  m.set(k, v);
  el.style.setProperty(k, v);
};
export const setClass = (el: Element, c: string, on: boolean): void => {
  if (el.classList.contains(c) !== on) el.classList.toggle(c, on);
};
