// One explicitly opened input owns one scan. Android can deliver two submit
// events for a single Enter before React has removed the modal.
export function keyboardScan(target: "product" | "tracking") {
  const limit = target === "product" ? 120 : 100;
  let open = true;
  return {
    // Leave room to detect overflow instead of searching for a valid prefix.
    maxLength: limit + 1,
    cancel() { open = false; },
    submit(raw: string) {
      if (!open) return undefined;
      open = false;
      // Enter is delivered separately by onSubmitEditing. Never concatenate
      // pasted lines, strip a scanner prefix or convert a code to a number.
      if (raw.length > limit || !raw.trim() || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(raw))
        return null;
      return raw.trim();
    },
  };
}
