import type { ReactNode } from 'react'
import { LOGO_URL, PRODUCT_NAME } from '../brand'

/** Centered product card for the screens before the app: login and invite. */
export function AuthShell({ title, lead, children, stateIcon, className }: {
  title: ReactNode; lead?: ReactNode; children: ReactNode; stateIcon?: ReactNode; className?: string
}) {
  return (
    <div className={['auth', className].filter(Boolean).join(' ')}>
      <div className="card auth-card">
        <div className="auth-brand">
          <img src={LOGO_URL} alt="" width="40" height="40" />
          <div>
            <span className="auth-brand-name">{PRODUCT_NAME}</span>
          </div>
        </div>
        {stateIcon ? (
          <div className="recovery-state-heading">
            {stateIcon}
            <h1 className="auth-title">{title}</h1>
          </div>
        ) : <h1 className="auth-title">{title}</h1>}
        {lead && <p className="auth-lead">{lead}</p>}
        {children}
      </div>
    </div>
  )
}
