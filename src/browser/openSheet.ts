/** An open sheet owns the keyboard, so page shortcuts wait until it is closed. */
export const sheetIsOpen = () => document.querySelector('[data-slot="sheet-content"]') !== null
