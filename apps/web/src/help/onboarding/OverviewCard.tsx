import { useEffect } from 'react'
import { useTours } from '../engine/TourHost'
import { chapterTitle } from '../tours/basics'
import { loadOnboarding, useOnboarding } from './api'
import './onboarding.css'

/**
 * «Обзор приложения» on top of «Помощь»: the first-entry overview once more, or on from the start of the chapter where the person
 * left it (ТЗ §10). Only with the tours on.
 */
export function OverviewCard({ meId }: { meId: string }) {
  const tours = useTours()
  const state = useOnboarding()
  const ready = tours?.availability('basics') === true
  useEffect(() => {
    if (ready) void loadOnboarding(meId)
  }, [ready, meId])
  if (!tours || !ready) return null

  const resume = state && (state.status === 'paused' || state.status === 'in_progress') ? state.stepId : null
  const chapter = chapterTitle(resume)
  return (
    <section className="card help-overview" aria-labelledby="help-overview-title">
      <div className="help-overview-text">
        <h2 id="help-overview-title" className="help-overview-title">
          Обзор приложения
        </h2>
        <p>
          Задачи, новая задача, работа с задачей на учебном примере, сотрудники, уведомления и меню — по главам, около пяти минут.
          Обзор ничего не меняет и не отправляет.
        </p>
        {resume && chapter && <p>Продолжим с начала главы «{chapter}».</p>}
      </div>
      <button type="button" className="btn btn-primary help-overview-start" onClick={() => tours.start('basics', resume ? { from: resume } : undefined)}>
        {resume ? 'Продолжить обзор' : 'Показать приложение'}
      </button>
    </section>
  )
}
