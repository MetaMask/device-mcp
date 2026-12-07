import type { UIElement } from '../backends/types.js';

export const ACCEPT_LABELS = [
  'Allow',
  'OK',
  'Yes',
  'Confirm',
  'Accept',
  'Continue',
  'Open',
  'ALLOW',
];

export const DENY_LABELS = [
  'Don\u2019t Allow',
  "Don't Allow",
  'Deny',
  'Cancel',
  'No',
  'Dismiss',
  'Close',
  'Not Now',
  'Maybe Later',
  'DENY',
];

export const NO_ALERT_MESSAGE =
  'No alert on screen; nothing was tapped.\n' +
  'Use device_snapshot to inspect the current UI hierarchy.';

const BUTTON_TYPES = new Set(['Button', 'android.widget.Button']);

/**
 * The button to tap inside an alert: the first label of the accept or deny
 * list that a descendant button's label or text equals, ignoring case.
 *
 * @param alert - The alert container.
 * @param accept - Accept (true) or deny (false).
 * @returns The button.
 * @throws When no descendant button has one of the labels.
 */
export function findAlertButton(alert: UIElement, accept: boolean): UIElement {
  const labels = accept ? ACCEPT_LABELS : DENY_LABELS;
  const buttons = flatten(alert.children ?? []).filter((element) =>
    BUTTON_TYPES.has(element.type),
  );
  for (const label of labels) {
    const wanted = label.toLowerCase();
    const button = buttons.find((element) =>
      [element.label, element.value].some(
        (text) => text?.toLowerCase() === wanted,
      ),
    );
    if (button) {
      return button;
    }
  }
  throw new Error(
    `No alert button found in the alert; nothing was tapped. Tried: ${labels.join(', ')}`,
  );
}

function flatten(elements: UIElement[]): UIElement[] {
  return elements.flatMap((el) => [el, ...flatten(el.children ?? [])]);
}
