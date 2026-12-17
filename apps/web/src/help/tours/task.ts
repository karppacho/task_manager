import { ATTACHMENT_MAX_BYTES, MESSAGE_EDIT_WINDOW_MS, PING_COOLDOWN_MINUTES } from '@task-manager/shared/model'
import type { TourContext, TourDefinition, TourStep } from '../engine/types'
import { IN_OPEN_TASK } from './steps'

// «Показать» of the questions about the open task card (wave D, S2): the ids are those of help.ts. These tours run only over a card
// the person opened themself — «?» in its head, then «Помощь» (a tour never opens a card, a subtask, the parent or a chat; elsewhere
// `IN_OPEN_TASK` says how). The card is the one the person has: a button this task or this person has not is simply not on the
// screen, so such a step is left out when the tour starts (`ifPresent`) and the tour says why there is nothing to point at
// (`fallback`). Nothing here is tapped: every button of the card writes to the server or opens a form, so every step only explains.
// The texts follow the answers of help.ts and the labels on the card; the six steps of «Как работать с задачей?» are
// the onboarding guide, in the order of the card.

/** The tours of the card: «?» in its head is the only way in. Without an open card the question says so instead of «Показать». */
const inOpenTask = (ctx: TourContext): boolean | string => (ctx.openTaskId ? true : IN_OPEN_TASK)

/**
 * The card's variant of a question that also has one in the form of a new task (tasks.ts): over a card this one runs, elsewhere the
 * form's. Not `true` outside a card, so `pickTour` goes on to the form.
 */
const overCard = (ctx: TourContext): boolean => !!ctx.openTaskId

/** A step on a place every card has (its head). */
function explain(id: string, anchor: string, title: string, body: string): TourStep {
  return { id, anchor, kind: 'explain', title, body }
}

/**
 * A step on a button or a block only some cards have, or one the card has in two forms (open and finished): left out when it is not
 * on the screen. With several names the card has one of them.
 */
function whenThere(id: string, anchor: string | readonly string[], title: string, body: string): TourStep {
  return { id, anchor, kind: 'explain', title, body, ifPresent: true }
}

const MAX_MB = Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)
const EDIT_MINUTES = Math.round(MESSAGE_EDIT_WINDOW_MS / 60_000)

// ---- «Как работать с задачей?»: the card from top to bottom. The head and the due date are on every card, even the demo's; the
// blocks under them come with the details of the task (the demo has none). ----

const workOverview: TourDefinition = {
  id: 'work-overview',
  available: inOpenTask,
  steps: () => [
    explain(
      'summary',
      'task.head',
      'Проверьте, что от вас нужно',
      'Вверху — статус и метки задачи: приоритет, «Ожидает принятия», «Просрочено». Ниже — название, ответственный, соисполнители, постановщик и срок. Какие кнопки есть в карточке, зависит от вашей роли в задаче и её статуса.',
    ),
    // The due date is on every card, in one of two places: of an open task, or of a finished one (a card of the read variant, §8).
    whenThere(
      'due',
      'task.due',
      'Следите за сроком',
      'Здесь указан срок задачи. Если не успеваете, ответственный нажимает «Попросить перенос срока» в блоке «Перенос срока» — когда эта кнопка доступна. У горящей задачи срок переносит постановщик.',
    ),
    whenThere(
      'due-done',
      'task.due-done',
      'Срок и закрытие',
      'Здесь указан срок задачи, а в строке «Завершена» или «Отменена» — когда её закрыли. У завершённой задачи срок уже не переносят.',
    ),
    whenThere(
      'subtasks',
      'task.subtasks',
      'Подзадачи',
      'Большую работу делят на подзадачи: у каждой свой ответственный и срок. Они показаны внутри этой задачи, а прогресс — в строке «Прогресс».',
    ),
    whenThere(
      'status',
      'task.status',
      'Отметьте начало и завершение',
      'В блоке «Статус» — кнопки, доступные вам в этой задаче: ответственный нажимает «Взять в работу», а когда всё сделано — «Завершить». Каждое такое действие остаётся в «Истории».',
    ),
    whenThere(
      'status-done',
      'task.status-done',
      'Завершённую задачу можно вернуть',
      'У завершённой задачи нельзя менять поля и переписку. Для доработки постановщик или собственник нажимает «Вернуть в работу». Постановщик также может нажать «Удалить» справа внизу карточки — возвращать её в работу для этого не нужно.',
    ),
    whenThere(
      'ping',
      'task.ping',
      'Можно напомнить исполнителю',
      'Кнопка «Напомнить» отправляет исполнителю напоминание. После отправки приложение покажет, когда можно повторить.',
    ),
    whenThere(
      'checklist',
      'task.checklist',
      'Разделите работу на шаги',
      'Пункты чек-листа показывают, что уже сделано и что осталось. Отмечают их флажками те, кто ведёт задачу, пока она не завершена.',
    ),
    whenThere(
      'files',
      'task.files',
      'Приложите результат',
      'Документы и фото добавляют в блоке «Файлы» кнопкой «Прикрепить». Если отмечено «Нужен документ», без файла задачу не завершить.',
    ),
    whenThere(
      'files-read',
      'task.files-read',
      'Результат остаётся в файлах',
      'К завершённой задаче новые файлы уже не добавить, а приложенные остаются: их можно открыть или скачать.',
    ),
    // The field for a message, or — on a finished task — the note that the chat is for reading: one of the two is on the card.
    whenThere(
      'discussion',
      'task.composer',
      'Обсуждайте задачу здесь',
      'Уточнения и сообщения лучше хранить рядом с задачей: пишите в поле «Сообщение» под перепиской. Ниже — «История»: кто и что делал в задаче.',
    ),
    whenThere(
      'discussion-read',
      'task.chat-readonly',
      'Обсуждение — для чтения',
      'Задача завершена, поэтому переписка по ней только читается. Ниже — «История»: кто и что делал в задаче.',
    ),
  ],
}

// ---- The block «Статус» ----

const workAccept: TourDefinition = {
  id: 'work-accept',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'accept',
      'task.accept',
      'Возьмите задачу в работу',
      'В блоке «Статус» нажмите «Взять в работу» — задача перейдёт в «В работе». Если взять её позже чем через рабочий день после того, как вы её открыли, в рейтинге будет −1 балл.',
    ),
    whenThere(
      'not-yours',
      'task.decline',
      'Не подходит задача?',
      'Нажмите «Отказаться», пока не приняли: понадобится причина. От задачи, которую вы поставили себе, отказаться нельзя.',
    ),
  ],
  fallback: {
    title: 'Здесь нечего принимать',
    body: 'Кнопку «Взять в работу» нажимает ответственный, пока задача ожидает принятия. У этой задачи или у вас её нет: например, задача уже в работе, завершена или вы не ответственный.',
  },
}

const workDecline: TourDefinition = {
  id: 'work-decline',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'decline',
      'task.decline',
      'Откажитесь, если задача не ваша',
      'Нажмите «Отказаться», напишите «Причина отказа» (она обязательна) и подтвердите «Отказаться от задачи». Постановщик решит, что дальше. Отказаться можно только до «Взять в работу»; в рейтинге отказ с причиной даёт 0 баллов.',
    ),
  ],
  fallback: {
    title: 'Отказаться нельзя',
    body: 'Кнопка «Отказаться» есть у ответственного, пока задача ожидает принятия, и только если её поставил не он сам. После «Взять в работу» отказаться уже нельзя.',
  },
}

const workComplete: TourDefinition = {
  id: 'work-complete',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'complete',
      'task.complete',
      'Завершите задачу',
      'В блоке «Статус» нажмите «Завершить». Кнопка есть у ответственного, постановщика и собственника; соисполнители завершить не могут. Пункты чек-листа при завершении отмечаются сами.',
    ),
    whenThere(
      'need-document',
      'task.need-document',
      'Сначала приложите документ',
      'Для этой задачи нужен документ: пока в блоке «Файлы» нет ни одного файла, «Завершить» не сработает. Файл из «Обсуждения» документом не считается.',
    ),
    whenThere(
      'open-subtasks',
      'task.subtasks-open',
      'Мешают подзадачи',
      'Пока подзадачи не закрыты, ответственный не может завершить задачу: закройте их или попросите постановщика. Постановщик и собственник завершают задачу вместе с подзадачами после подтверждения.',
    ),
  ],
  fallback: {
    title: 'Завершить здесь нельзя',
    body: 'Кнопка «Завершить» есть у ответственного, постановщика и собственника. Завершённую задачу возвращает в работу постановщик или собственник. Кнопка «Удалить» справа внизу карточки доступна только постановщику, без предварительного возврата; перед окончательным удалением показан весь состав подзадач.',
  },
}

const workReopenCancel: TourDefinition = {
  id: 'work-reopen-cancel',
  available: inOpenTask,
  steps: () => [
    // «Вернуть в работу» is on a finished task, «Отменить» on one that is not: the person sees one of the two.
    whenThere(
      'reopen',
      'task.reopen',
      'Верните задачу на доработку',
      'В блоке «Статус» нажмите «Вернуть в работу» и напишите, «Что нужно доделать» (комментарий обязателен). Ответственный получит уведомление, а в рейтинге возврат даёт ему −5.',
    ),
    whenThere(
      'cancel',
      'task.cancel',
      'Отмените ненужную задачу',
      'Пока задача не завершена, её закрывает «Отменить»: напишите, «Почему задача больше не нужна». Задача остаётся в «Завершена» с меткой «Отменена», её открытые подзадачи отменяются вместе с ней, а в рейтинге отмена — 0.',
    ),
  ],
  fallback: {
    title: 'Этих кнопок у вас нет',
    body: '«Отменить» и «Вернуть в работу» есть у постановщика и собственника: «Отменить» — пока задача не завершена, «Вернуть в работу» — у завершённой.',
  },
}

const workPing: TourDefinition = {
  id: 'work-ping',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'ping',
      'task.ping',
      'Напомните исполнителю',
      `Нажмите «Напомнить» — исполнителю сразу придёт уведомление «Напоминание» с названием задачи. Повторить можно не раньше чем через ${PING_COOLDOWN_MINUTES} минут: рядом будет написано, когда можно снова.`,
    ),
  ],
  fallback: {
    title: 'Напомнить нельзя',
    body: 'Кнопка «Напомнить» есть у постановщика, собственника и администратора, пока задача не завершена и исполнитель от неё не отказался. Самому себе напомнить нельзя.',
  },
}

// ---- «Перенос срока», the answer to it, the fields to change ----

const workDueRequest: TourDefinition = {
  id: 'work-due-request',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'request-due',
      'task.request-due',
      'Попросите перенести срок',
      'В блоке «Перенос срока» нажмите «Попросить перенос срока», укажите «Новый срок», напишите «Причина» и нажмите «Отправить постановщику». Согласованный перенос даёт в рейтинге −2, а запрос за 3 и более рабочих дня до срока — 0.',
    ),
    // The rules stand on the due date, which every card has (one of the two places): whoever has no button learns here why.
    whenThere(
      'due-rules',
      ['task.due', 'task.due-done'],
      'Когда просить нельзя',
      'Просить перенос может ответственный, если задачу поставил не он сам. Нельзя просить у горящей или завершённой задачи, после отказа и пока не решён прежний запрос. Срок меняет постановщик.',
    ),
  ],
  fallback: {
    title: 'Срока на экране нет',
    body: 'Срок задачи — вверху карточки, в списке под названием. Подождите секунду, пока карточка загрузится, и запустите показ ещё раз.',
  },
}

const workDueDecide: TourDefinition = {
  id: 'work-due-decide',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'decide-due',
      'task.decide-due',
      'Ответьте на просьбу о переносе',
      'В блоке «Перенос срока» указаны новый срок и причина. При желании напишите «Комментарий» и нажмите «Согласовать» или «Отказать». Согласие сразу меняет срок, и ответственный получает уведомление.',
    ),
  ],
  fallback: {
    title: 'Просьбы о переносе нет',
    body: 'Кнопки «Согласовать» и «Отказать» видят постановщик и собственник, когда ответственный просит перенести срок. Сейчас в этой задаче такой просьбы нет, или решать её не вам.',
  },
}

const workEdit: TourDefinition = {
  id: 'work-edit',
  available: inOpenTask,
  // A row carries the anchor of its field only when the person has the pencil for it (InlineFields.tsx).
  steps: () => [
    whenThere(
      'edit-title',
      'task.edit-title',
      'Название и описание',
      'Нажмите карандаш рядом с названием или с «Описание», измените текст и нажмите «Сохранить». Esc или «Отмена» оставляют всё как было. На компьютере карандаш появляется, когда наведёте курсор.',
    ),
    whenThere(
      'edit-responsible',
      'task.edit-responsible',
      'Ответственные',
      'Нажмите карандаш, отметьте сотрудников и нажмите «Добавить». В разделе «Заменить» выберите, кого и кем заменить. Чтобы убрать человека без замены, нажмите «Изменить состав» и снимите отметку. У команды сохранятся статус и прогресс. При замене единственного ответственного задачу нужно взять в работу заново.',
    ),
    whenThere(
      'edit-due',
      'task.edit-due',
      'Срок и приоритет',
      'Так же меняются «Срок» и «Приоритет». Править может постановщик и собственник, пока задача не завершена; у завершённой сначала нужно «Вернуть в работу».',
    ),
  ],
  fallback: {
    title: 'Править эту задачу нельзя',
    body: 'Название, «Описание», «Ответственный», «Срок» и «Приоритет» меняет постановщик или собственник, пока задача не завершена. У завершённой сначала нужно «Вернуть в работу».',
  },
}

const workDeclinedNext: TourDefinition = {
  id: 'work-declined-next',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'banner',
      'task.decline-banner',
      'Плашка об отказе',
      'В плашке видна причина отказа. Решают постановщик и собственник; пока они не решили, задача остаётся на доске с меткой «Отказ».',
    ),
    whenThere(
      'next',
      'task.decline-actions',
      'Что можно сделать',
      '«Назначить другого» — новый ответственный примет задачу заново. «Изменить срок» — тот же исполнитель получит её снова. «Отменить задачу» — нужен комментарий.',
    ),
  ],
  fallback: {
    title: 'Отказа здесь нет',
    body: 'Плашка «Исполнитель отказался» появляется в задаче, от которой ответственный отказался, пока постановщик не решил, что дальше. В этой задаче её нет.',
  },
}

// ---- «Файлы», «Обсуждение», «История» ----

const workFiles: TourDefinition = {
  id: 'work-files',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'attach',
      'task.attach',
      'Прикрепите файл или фото',
      `В блоке «Файлы» нажмите «Прикрепить» и выберите файл — до ${MAX_MB} МБ. На телефоне откроется выбор камеры, фото или файлов, на компьютере файл можно перетащить в блок.`,
    ),
    whenThere(
      'files-rules',
      'task.files',
      'Кто добавляет и удаляет',
      'Файлы добавляет любой, кто видит задачу, пока она не завершена; удалить (✕) может загрузивший, постановщик или собственник. Если документ нужен для завершения, прикладывайте его именно здесь: файл из «Обсуждения» не считается.',
    ),
    whenThere(
      'files-read',
      'task.files-read',
      'Файлы завершённой задачи',
      'К завершённой задаче новые файлы не добавить и приложенные не удалить, но открыть или скачать их можно. Чтобы добавить файл, постановщик или собственник сначала возвращает задачу в работу.',
    ),
  ],
  fallback: {
    title: 'Блока «Файлы» ещё нет',
    body: 'Блок «Файлы» — внизу карточки, над обсуждением. Он появляется, когда карточка загрузилась: подождите секунду и запустите показ ещё раз.',
  },
}

const workDiscuss: TourDefinition = {
  id: 'work-discuss',
  available: inOpenTask,
  steps: () => [
    // The composer is lit, never entered: no focus, nothing typed, and the chat is not marked read for a tour (activity.ts).
    whenThere(
      'write',
      'task.composer',
      'Напишите в обсуждении',
      `В блоке «Обсуждение» введите текст в поле «Сообщение» и нажмите стрелку «Отправить» справа от него (на компьютере — или Enter). Своё сообщение можно изменить или удалить в течение ${EDIT_MINUTES} минут.`,
    ),
    whenThere(
      'mention',
      'task.composer',
      'Позовите коллегу через @',
      'Напечатайте @ и выберите коллегу из списка: он получит уведомление, если видит эту задачу. Если не видит — добавьте его соисполнителем.',
    ),
    whenThere(
      'read-only',
      'task.chat-readonly',
      'Обсуждение — для чтения',
      'Когда задача завершена, новые сообщения написать нельзя: переписка остаётся только для чтения.',
    ),
  ],
  fallback: {
    title: 'Обсуждение ещё не загрузилось',
    body: 'Блок «Обсуждение» — внизу карточки, под ним «История». Подождите секунду, пока карточка загрузится, и запустите показ ещё раз.',
  },
}

const workHistory: TourDefinition = {
  id: 'work-history',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'history',
      'task.history',
      'История — в конце карточки',
      'В блоке «История» видно, кто и когда поставил задачу, взял в работу, завершил, перенёс срок, напомнил или приложил файл, и комментарий к действию. Показаны последние 10 записей, самые новые сверху.',
    ),
  ],
  fallback: {
    title: 'Блока «История» ещё нет',
    body: 'Он появляется внизу карточки, когда она загрузилась и в задаче есть записи о действиях. Подождите секунду и запустите показ ещё раз.',
  },
}

// ---- The variants of the questions that are also about the form of a new task (tasks.ts): here, in the open card ----

const createCoexecutors: TourDefinition = {
  id: 'create-coexecutors',
  available: overCard,
  steps: () => [
    whenThere(
      'coexecutors',
      'task.edit-coexecutors',
      'Соисполнители',
      'Нажмите карандаш рядом с «Соисполнители» (на компьютере он появляется, когда наведёте курсор) и выберите людей — можно нескольких. Менять их могут постановщик, собственник и ответственный. Соисполнители видят задачу и пишут в её обсуждении, но не меняют статус.',
    ),
  ],
  fallback: {
    title: 'Соисполнителей здесь не изменить',
    body: 'Менять соисполнителей могут постановщик, собственник и ответственный, пока задача не завершена. У вас такого карандаша нет, или задача уже завершена.',
  },
}

const createHot: TourDefinition = {
  id: 'create-hot',
  available: overCard,
  steps: () => [
    whenThere(
      'priority',
      'task.edit-priority',
      'Приоритет «Горит»',
      'Нажмите карандаш рядом с «Приоритет» (на компьютере он появляется, когда наведёте курсор) и выберите «Горит» — самый срочный. Ставят и снимают его постановщик, собственник и тот, кому выдано право ставить «Горит» на любые видимые задачи. У горящей задачи ответственный не просит перенос срока, а у одного ответственного горит только одна задача.',
    ),
  ],
  fallback: {
    title: 'Поставить «Горит» здесь нельзя',
    body: 'Приоритет меняют постановщик и собственник, пока задача не завершена; «Горит» — ещё и тот, кому выдано право ставить его на любые видимые задачи. У вас нет карандаша рядом с «Приоритет», или задача уже завершена.',
  },
}

// It has no variant in the form: the conflict is told by the server when a task is saved. In the card there is the request itself.
const createHotConflict: TourDefinition = {
  id: 'create-hot-conflict',
  available: inOpenTask,
  steps: () => [
    whenThere(
      'wait',
      'task.hot-wait',
      'Ждём ответа по «Горит»',
      'У ответственного уже горит другая задача, поэтому запрос «Горит» ушёл её постановщику. Он решит: «Уступить» или «Оставить мою». Тот, кто просил, может забрать запрос кнопкой «Отменить запрос».',
    ),
    whenThere(
      'answer',
      'task.hot-answer',
      'Решите, у кого «Горит»',
      'Другой постановщик просит «Горит» для своей задачи: с этой флаг снимется. «Уступить» отдаёт флаг ему, «Оставить мою» отказывает; комментарий к ответу необязателен.',
    ),
  ],
  fallback: {
    title: 'Запроса здесь нет',
    body: 'Если у ответственного уже горит другая задача, приложение предложит снять флаг или попросить об этом постановщика той задачи. Пока запрос не решён, в обеих карточках есть блок про запрос «Горит»; в этой его сейчас нет.',
  },
}

const createDocument: TourDefinition = {
  id: 'create-document',
  available: overCard,
  steps: () => [
    whenThere(
      'document',
      'task.document',
      'Нужен документ',
      'В строке «Документ» постановщик или собственник включает флажок «Нужен для завершения». Пока в блоке «Файлы» нет ни одного файла, задачу не завершить. Файл из «Обсуждения» документом не считается.',
    ),
  ],
  fallback: {
    title: 'Документ здесь не нужен',
    body: 'Строка «Документ» появляется, если для завершения нужен файл или если вы можете это включить: это делают постановщик и собственник. В этой задаче документ не требуется.',
  },
}

const createSubtasks: TourDefinition = {
  id: 'create-subtasks',
  available: overCard,
  steps: () => [
    whenThere(
      'add-subtask',
      'task.add-subtask',
      'Подзадачи',
      'В блоке «Подзадачи» нажмите «+ Добавить подзадачу»: у неё свой ответственный и срок, как у обычной задачи. Подзадачи бывают одного уровня и показываются внутри родительской задачи.',
    ),
    whenThere(
      'add-checklist',
      'task.checklist-add',
      'Чек-лист',
      'Впишите пункт в «Новый пункт» и нажмите «Добавить»; пункты отмечаются флажками. Прогресс на карточке считается по подзадачам и пунктам чек-листа.',
    ),
  ],
  fallback: {
    title: 'Добавить нельзя',
    body: 'Подзадачи и пункты чек-листа добавляют постановщик, собственник и ответственный, пока задача не завершена. К подзадаче свои подзадачи добавить нельзя.',
  },
}

export const taskTours: readonly TourDefinition[] = [
  workOverview,
  workAccept,
  workDecline,
  workDueRequest,
  workComplete,
  workFiles,
  workDiscuss,
  workHistory,
  workPing,
  workReopenCancel,
  workEdit,
  workDueDecide,
  workDeclinedNext,
  createCoexecutors,
  createHot,
  createHotConflict,
  createDocument,
  createSubtasks,
]
