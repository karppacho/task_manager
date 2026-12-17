import { describe, expect, it } from 'vitest'
import { MIN_PASSWORD, localPasswordProblem } from './passwordRules'

// What the pages that set a password (the invitation and «Новый пароль») say before the server does.

describe('localPasswordProblem', () => {
  it('accepts a long enough password that repeats and is not the login', () => {
    expect(localPasswordProblem('correct horse battery', 'correct horse battery', 'ivanov')).toBeNull()
    expect(localPasswordProblem('x'.repeat(MIN_PASSWORD), 'x'.repeat(MIN_PASSWORD), 'ivanov')).toBeNull()
  })

  it('says the password is too short, counting characters and not bytes', () => {
    expect(localPasswordProblem('x'.repeat(MIN_PASSWORD - 1), 'x'.repeat(MIN_PASSWORD - 1), 'ivanov')).toBe(`Пароль должен быть не короче ${MIN_PASSWORD} символов.`)
    expect(localPasswordProblem('', '', 'ivanov')).toContain('не короче')
  })

  it('says the password is the login, whatever its case and the spaces around it', () => {
    const login = 'ivanov.petrov'
    expect(localPasswordProblem('IVANOV.PETROV', 'IVANOV.PETROV', login)).toBe('Пароль не должен совпадать с логином.')
    expect(localPasswordProblem(`  ${login}  `, `  ${login}  `, login)).toBe('Пароль не должен совпадать с логином.')
  })

  it('says the two do not match, after the other two have passed', () => {
    expect(localPasswordProblem('correct horse battery', 'correct horse batteri', 'ivanov')).toBe('Пароли не совпадают.')
    expect(localPasswordProblem('short', 'other', 'ivanov')).toContain('не короче')
  })
})
