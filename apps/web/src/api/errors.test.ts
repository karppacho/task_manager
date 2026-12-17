import { describe, expect, it } from 'vitest'
import { errorMessage, FormError, isUnauthorized, startupMessage } from './errors'
import { ApiRequestError, apiRequestError, ForeignAnswerError, ServerUnavailableError } from './http'

describe('apiRequestError', () => {
  it('keeps the body the server sent', () => {
    const error = apiRequestError(503, { error: 'conflict', message: 'Данные изменились' })
    expect(error).not.toBeInstanceOf(ServerUnavailableError)
    expect(error.body).toEqual({ error: 'conflict', message: 'Данные изменились' })
  })

  it('takes a 502–504 without our JSON for a server that is down (a tunnel answering «EOF»)', () => {
    for (const status of [502, 503, 504]) {
      const error = apiRequestError(status, null)
      expect(error).toBeInstanceOf(ServerUnavailableError)
      expect(error).toBeInstanceOf(ApiRequestError)
      expect(error.status).toBe(status)
    }
  })

  it('falls back on the status for other answers without a body', () => {
    expect(apiRequestError(404, null).code).toBe('not_found')
    expect(apiRequestError(500, '<html>').code).toBe('internal')
    expect(apiRequestError(500, '<html>')).not.toBeInstanceOf(ServerUnavailableError)
  })
})

describe('the server does not answer', () => {
  it('asks to try an action again', () => {
    expect(errorMessage(new ServerUnavailableError(502))).toBe('Сервер не отвечает. Попробуйте ещё раз через несколько секунд.')
  })

  it('says once on the start screen that it will try again by itself', () => {
    expect(startupMessage(new ServerUnavailableError(502))).toBe('Сервер не отвечает. Попробуем снова через несколько секунд.')
    expect(startupMessage(new TypeError('Failed to fetch'))).toBe(
      'Нет связи с сервером. Проверьте интернет — попробуем снова через несколько секунд.',
    )
    expect(startupMessage(new ApiRequestError(500, { error: 'internal' }))).toBe('Ошибка на сервере. Попробуйте ещё раз чуть позже.')
  })
})

describe('a check page answered instead of the server', () => {
  it('says so and what to do, the same in the app and on the start screen', () => {
    const text = 'Вместо сервера ответила страница подтверждения перехода. Откройте её и подтвердите переход — приложение откроется снова.'
    expect(errorMessage(new ForeignAnswerError(200))).toBe(text)
    expect(startupMessage(new ForeignAnswerError(200))).toBe(text)
  })

  it('is not an ended session: the start screen does not send to the login', () => {
    expect(isUnauthorized(new ForeignAnswerError(200))).toBe(false)
  })
})

describe('errorMessage', () => {
  it('keeps the text of a form error', () => {
    expect(errorMessage(new FormError('Введите название.'))).toBe('Введите название.')
  })

  it('says the connection failed when there is no server answer at all', () => {
    expect(errorMessage(new TypeError('Failed to fetch'))).toBe('Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.')
  })

  it('rounds the wait of a throttled request up to minutes', () => {
    const error = new ApiRequestError(429, { error: 'throttled', retryAfterMs: 61_000 })
    expect(errorMessage(error)).toBe('Слишком много попыток. Попробуйте через 2 минуты.')
  })

  it('shows the server text when an outside service did not answer, not «Ошибка на сервере»', () => {
    const text = 'Telegram сейчас не отвечает — тестовое не отправлено. Попробуйте позже.'
    const error = apiRequestError(502, { error: 'unavailable', message: text })
    expect(error).not.toBeInstanceOf(ServerUnavailableError)
    expect(errorMessage(error)).toBe(text)
    expect(errorMessage(new ApiRequestError(502, { error: 'unavailable' }))).toBe('Сервис сейчас не отвечает. Попробуйте позже.')
  })
})

describe('completing a task with subtasks', () => {
  it('names the subtasks that lack their document, with their assignees', () => {
    const error = new ApiRequestError(400, {
      error: 'subtask_document_required',
      message: 'Нельзя завершить задачу вместе с подзадачами',
      subtasks: [
        { id: 'a', title: 'Акт приёмки', responsibleName: 'Иван Петров' },
        { id: 'b', title: 'Фото', responsibleName: 'Ольга Зайцева' },
      ],
    })
    const message = errorMessage(error)
    expect(message).toContain('«Акт приёмки» (Иван Петров)')
    expect(message).toContain('«Фото» (Ольга Зайцева)')
    expect(message).toContain('Приложите файлы')
  })

  it('falls back on a general text when the list is missing', () => {
    expect(errorMessage(new ApiRequestError(400, { error: 'subtask_document_required' }))).toBe(
      'Нельзя завершить задачу вместе с подзадачами: у некоторых обязателен документ, а файлов нет.',
    )
  })

  it('shows the server text of subtasks_open, which differs for the responsible and the author', () => {
    const text = 'Сначала закройте подзадачи или попросите постановщика завершить задачу вместе с ними'
    expect(errorMessage(new ApiRequestError(400, { error: 'subtasks_open', message: text }))).toBe(text)
    expect(errorMessage(new ApiRequestError(400, { error: 'subtasks_open' }))).toBe(`${text}.`)
  })
})
