/**
 * JSON for a `<script>` element (`type="application/json"` or `application/ld+json`) rendered
 * with `set:html`. Plain `JSON.stringify` leaves `<` alone, so a value containing `</script>`
 * would close the element and let the rest run as HTML. The escapes below are still valid
 * JSON and parse back to the same value.
 */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
