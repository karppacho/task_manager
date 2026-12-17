/** Saved links in the structure directory, kept separate from editing actions. */
export function SavedValues({ values, empty }: { values: readonly string[]; empty: string }) {
  return values.length > 0
    ? <span className="structure-saved-values">{values.map((value, index) => <span key={index}>{value}</span>)}</span>
    : <span className="muted">{empty}</span>
}
