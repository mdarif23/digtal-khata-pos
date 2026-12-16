// Expo and SQLite can put the native reason in either field. Never display
// a raw database error, which may include part of the statement or path.
export function isStorageError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String(error.code) : "";
  return /sqlite|disk (?:i\/o error|is full)|database or disk is full|no space left|ENOSPC/i.test(
    code + " " + error.message,
  );
}
