/** Client helpers for the ALTCHA widget (src/components/AltchaWidget.astro) inside a form. */
interface AltchaElement extends HTMLElement {
  reset?: () => void;
  verify?: () => void;
}

/** The solved payload, or "" while the widget is still working (or failed). */
export function altchaPayload(form: HTMLFormElement): string {
  return form.querySelector<HTMLInputElement>('input[name="altcha"]')?.value ?? "";
}

/** A payload is accepted once: after a send (or a failure) start a fresh challenge. */
export function resetAltcha(form: HTMLFormElement): void {
  const widget = form.querySelector<AltchaElement>("altcha-widget");
  try {
    widget?.reset?.();
    widget?.verify?.();
  } catch {
    // widget not ready yet; it verifies on load
  }
}
