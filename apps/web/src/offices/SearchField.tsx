/**
 * The search of «Отделы» in the header of «Задачи», where the board has its own (decision 02.11): a pill with a magnifier, as
 * everywhere. PlacesTab gives it the query of the level on screen.
 */
export function SearchField({ value, onChange, placeholder, label }: { value: string; onChange: (value: string) => void; placeholder: string; label: string }) {
  return (
    // The same anchor as the board's search: the place in the header is one (its slot has no box of its own).
    <label className="search" data-help="tasks.search">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4-4" />
      </svg>
      <input type="search" placeholder={placeholder} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  )
}
