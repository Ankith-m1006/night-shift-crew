// Relational string comparison uses UTF-16 code units, independent of locale.
export const compareStrings = (a, b) => a < b ? -1 : a > b ? 1 : 0;
