// Shared form-control styling and aria wiring for controls rendered inside <Field>.

/** Shared input styling; pass `invalid` to show the error state. */
export const inputClass = (invalid?: boolean) =>
  `block w-full rounded-lg border bg-white px-3 py-2 text-sm text-ink-900 shadow-sm placeholder:text-ink-400 focus:outline-none focus:ring-2 disabled:bg-canvas ${
    invalid
      ? 'border-red-300 focus:border-red-400 focus:ring-red-100'
      : 'border-line focus:border-brand-500 focus:ring-brand-100'
  }`;

/** aria props for a control rendered inside <Field id=…>. */
export const describedBy = (id: string, error?: string, hasHint?: boolean) => ({
  'aria-invalid': error ? true : undefined,
  'aria-describedby': error ? `${id}-error` : hasHint ? `${id}-hint` : undefined,
});
