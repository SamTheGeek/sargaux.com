/** Text Postgres can store: no NUL, and no half of a surrogate pair. Either one makes a write fail. */
export const isStorableText = (value: string): boolean => !value.includes('\0') && value.isWellFormed();
