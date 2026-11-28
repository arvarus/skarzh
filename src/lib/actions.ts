/**
 * Svelte action: moves the keyboard focus to the element when it appears. Used on the heading of
 * each screen (with `tabindex="-1"`), so that keyboard and screen reader users follow the change.
 */
export function focusOnMount(node: HTMLElement): void {
  node.focus();
}
