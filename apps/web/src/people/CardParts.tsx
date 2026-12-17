import { Fragment, type ReactNode } from 'react'

// Parts of the employee card shared with the blocks of admin/card (wave C), which EmployeeCard.tsx cannot import back.

/** One row of the card's facts: a label and its value. `data-help` is the anchor a «Помощь» tour points at, if one does. */
export function Fact({ label, children, 'data-help': help }: { label: string; children: ReactNode; 'data-help'?: string }) {
  return (
    <div className="card-fact" data-help={help}>
      <dt className="mono-label">{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/**
 * Several rows in one box of the list, so that a tour lights them together (a `div` of a `dl` may hold several term and
 * definition pairs; two `Fact`s in a wrapper would not be valid).
 */
export function FactRows({ rows, 'data-help': help }: { rows: { label: string; value: ReactNode }[]; 'data-help'?: string }) {
  return (
    <div className="card-fact card-fact-rows" data-help={help}>
      {rows.map(({ label, value }) => (
        <Fragment key={label}>
          <dt className="mono-label">{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </div>
  )
}

/** A value with an «Изменить» chip that swaps it for a small form. */
export function Editable({
  editing,
  setEditing,
  canEdit,
  value,
  form,
}: {
  editing: boolean
  setEditing: (editing: boolean) => void
  canEdit: boolean
  value: ReactNode
  form: ReactNode
}) {
  if (editing) return <>{form}</>
  return (
    <span className="card-value">
      <span>{value}</span>
      {canEdit && (
        <button type="button" className="chip chip-sm" onClick={() => setEditing(true)}>
          Изменить
        </button>
      )}
    </span>
  )
}
