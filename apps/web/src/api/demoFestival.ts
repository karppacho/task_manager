import {
  ADMIN_RIGHT_KEYS,
  STARTER_POSITIONS,
  STARTER_UNITS,
  type Priority,
  type Task,
  type TaskStatus,
  type UserDto,
  type WorkspaceDto,
} from '@task-manager/shared/model'
import { shiftIsoDate } from '../dates'

// A fictional design festival. All names, venues, conversations and deadlines belong to the demo.
const venues = [
  ['Студия «Бумага»', 'Творческий квартал, корпус А'],
  ['Зал «Призма»', 'Творческий квартал, корпус Б'],
  ['Павильон «Маяк»', 'Творческий квартал, корпус В'],
] as const
const projects = ['Выставка', 'Лекторий', 'Маркет'] as const
type Project = (typeof projects)[number]
type Unit = (typeof STARTER_UNITS)[number]
type Job = (typeof STARTER_POSITIONS)[number]
type Team = { lead: string; job: Job; venue: number; members: [login: string, name: string, title?: string][] }

const teams: Record<Unit, Team> = {
  Дизайн: { lead: 'anna', job: 'Руководитель дизайна', venue: 0, members: [
    ['anna', 'Анна Волкова'], ['lev', 'Лев Зорин', 'Иллюстратор'], ['nika', 'Ника Левина', 'Дизайнер навигации'],
  ] },
  'Служба поддержки': { lead: 'ilya', job: 'Руководитель службы поддержки', venue: 1, members: [
    ['ilya', 'Илья Миронов'], ['zoya', 'Зоя Белова', 'Координатор гостей'],
  ] },
  Закупки: { lead: 'oleg', job: 'Руководитель закупок', venue: 2, members: [
    ['oleg', 'Олег Громов'], ['lina', 'Лина Котова', 'Менеджер поставок'],
  ] },
  'Технический отдел': { lead: 'timur', job: 'Руководитель технического отдела', venue: 1, members: [
    ['timur', 'Тимур Орлов'], ['pavel', 'Павел Лучин', 'Звукорежиссёр'], ['vera', 'Вера Лукина', 'Художник по свету'],
  ] },
  Маркетинг: { lead: 'olga', job: 'Директор по маркетингу', venue: 0, members: [
    ['olga', 'Ольга Ланская'], ['alex', 'Алексей Белов', 'Редактор'],
  ] },
  ИТ: { lead: 'maks', job: 'Директор ИТ', venue: 0, members: [
    ['maks', 'Максим Морозов'], ['liza', 'Елизавета Ким', 'Разработчик'],
  ] },
  Бухгалтерия: { lead: 'sofia', job: 'Главный бухгалтер', venue: 2, members: [['sofia', 'Софья Лесная']] },
  HR: { lead: 'maria', job: 'HR-директор', venue: 1, members: [
    ['maria', 'Мария Светлова'], ['dina', 'Дина Новикова', 'Координатор волонтёров'],
  ] },
  'Операционное управление': { lead: 'roman', job: 'Операционный директор', venue: 2, members: [
    ['roman', 'Роман Тихонов'], ['alina', 'Алина Соколова', 'Куратор маркета'],
  ] },
}

export type Dialogue = [author: string, text: string][]
interface Brief {
  id: string
  title: string
  description: string
  project?: Project
  author: string
  responsible: string
  partners?: string[]
  helpers?: string[]
  observers?: string[]
  status: TaskStatus
  priority?: Priority
  // Days relative to the day of opening the demo, in Moscow time.
  created: number
  due: number
  time?: string
  finished?: number
  result?: string
  parent?: string
  checklist?: [done: number, ...labels: string[]]
  discussion?: Dialogue
  cancelled?: boolean
  needsFile?: boolean
}

// «Мои задачи» shows personal plans, separate from tasks assigned by a manager.
const plans: [person: string, title: string, description: string, due: number][] = [
  ['anna', 'Собрать образцы для цветопробы', 'Взять три вида бумаги и контрольную шкалу.', 0],
  ['lev', 'Отобрать эскизы для открытой студии', 'Показать путь от карандашного наброска до оттиска.', 6],
  ['nika', 'Проверить контраст указателей', 'Посмотреть на таблички у входа при вечернем освещении.', 3],
  ['ilya', 'Сверить список гостей с регистрацией', 'Разобрать повторные заявки перед рассылкой билетов.', 0],
  ['zoya', 'Составить памятку по возврату билетов', 'Записать порядок действий при отмене сеанса.', 4],
  ['oleg', 'Забрать образцы упаковки', 'Проверить два размера конвертов для авторских открыток.', 0],
  ['lina', 'Уточнить график курьеров', 'Отметить свободные окна в расписании мастерских.', 5],
  ['timur', 'Собрать резервный комплект кабелей', 'Промаркировать переходники и удлинители для сцены.', 0],
  ['pavel', 'Сохранить настройки микшера', 'Записать отдельные профили для лекции и дискуссии.', 2],
  ['vera', 'Проверить запасные лампы', 'Подобрать лампы одной цветовой температуры.', 1],
  ['olga', 'Подобрать кадры для анонса', 'Выбрать три фотографии монтажа для утренней публикации.', 2],
  ['alex', 'Сверить словарь терминов', 'Проверить единое написание названий техник в каталоге.', 3],
  ['maks', 'Протестировать гостевую сеть', 'Замерить сигнал на входе и в дальнем ряду лектория.', 0],
  ['liza', 'Проверить доступность расписания', 'Пройти страницу с клавиатуры и проверить фокус на кнопках.', 2],
  ['sofia', 'Подготовить реестр оплат', 'Отметить подтверждённые счета и даты платежей.', 5],
  ['maria', 'Заказать ленты для бейджей', 'Сверить цвета и предусмотреть запас для новых волонтёров.', 1],
  ['dina', 'Собрать сумку координатора', 'Положить карты, маркеры и запасные бейджи.', 4],
  ['roman', 'Пройти маршрут разгрузки', 'Замерить ширину дверей для самых широких стоек.', 1],
  ['alina', 'Сделать памятку для участников', 'Собрать в одном месте часы заезда и схему павильона.', 3],
]

export const festivalTasks: Brief[] = [
  {
    id: 'T-101', title: 'Утвердить афишу фестиваля «Свет и бумага»',
    description: 'Подготовить печатную афишу и мобильную обложку. На обоих макетах должны читаться название, даты и вход в павильон.',
    project: 'Выставка', author: 'owner', responsible: 'anna', helpers: ['lev'], observers: ['olga'],
    status: 'in_progress', priority: 'hot', created: -5, due: 0, time: '19:00',
    checklist: [3, 'Выбрать иллюстрацию', 'Согласовать палитру', 'Проверить поля под обрез', 'Передать макет в печать'],
    discussion: [
      ['lev', 'Примерил оба эскиза к формату А2. На светлом фоне лучше видна фактура бумаги.'],
      ['olga', 'Для обложки оставим крупное название. Расписание вынесем на второй экран.'],
      ['anna', 'Светлый вариант готов. Добавила номер павильона и проверила, как выглядит с телефона.'],
      ['owner', 'Оставляем этот вариант. Перед печатью сверьте ещё раз время открытия с программой.'],
    ],
  },
  {
    id: 'T-102', title: 'Собрать схему прохода между залами',
    description: 'Отметить стойку регистрации, гардероб, лифт и короткий путь от выставки до лектория.',
    project: 'Выставка', author: 'anna', responsible: 'nika', observers: ['ilya'],
    status: 'in_progress', created: -3, due: 2, time: '12:00',
    checklist: [2, 'Замерить проходы', 'Нанести основные точки', 'Проверить маршрут с волонтёрами'],
    discussion: [['ilya', 'Гости часто спрашивают о лифте у гардероба.'], ['nika', 'Добавила отдельный знак и подпись на схему.']],
  },
  {
    id: 'T-103', title: 'Нарисовать серию открыток для маркета',
    description: 'Собрать три сюжета по мотивам экспозиции для печати на хлопковой бумаге.',
    project: 'Маркет', author: 'anna', responsible: 'lev', status: 'new', created: -1, due: 8,
    checklist: [0, 'Линогравюра', 'Коллаж', 'Бумажная пластика'],
  },
  {
    id: 'T-104', title: 'Передать типографии макеты бейджей',
    description: 'У гостей, спикеров и организаторов разные цвета ленты. Проверить читаемость имён с расстояния в два метра.',
    author: 'owner', responsible: 'anna', status: 'review', created: -7, due: 1,
    result: 'Пробный тираж проверили в зале. Типография получила три макета и подтвердила печать.',
    checklist: [3, 'Сверить список ролей', 'Проверить контраст', 'Принять цветопробу'],
    discussion: [['owner', 'У спикеров оставим место под название лекции?'], ['anna', 'Да, под именем есть вторая строка.']],
  },
  {
    id: 'T-105', title: 'Разобрать очередь заявок на лекции',
    description: 'Подтвердить места из листа ожидания и предложить повторный сеанс остальным гостям.',
    project: 'Лекторий', author: 'owner', responsible: 'ilya', helpers: ['zoya'],
    status: 'in_progress', priority: 'hot', created: -4, due: 1, time: '12:00',
    checklist: [2, 'Убрать дубли', 'Проверить вместимость', 'Пригласить гостей из очереди', 'Отправить напоминание'],
    discussion: [['zoya', 'После сверки осталось 18 свободных мест.'], ['ilya', 'Приглашаем по порядку, на подтверждение даём сутки.']],
  },
  {
    id: 'T-106', title: 'Подготовить ответы для стойки информации',
    description: 'Написать короткие ответы про детские билеты, парковку и доступ в мастерские.',
    author: 'ilya', responsible: 'zoya', status: 'in_progress', priority: 'high', created: -6, due: -1,
    checklist: [2, 'Условия входа', 'Парковка велосипедов', 'Расписание мастерских'],
    discussion: [['zoya', 'Осталось подтвердить время последней мастерской.']],
  },
  {
    id: 'T-107', title: 'Открыть регистрацию на экскурсии',
    description: 'Проверить группы по 12 человек и оставить два окна для школьных классов.',
    project: 'Выставка', author: 'owner', responsible: 'ilya', partners: ['maks'],
    status: 'new', priority: 'high', created: -1, due: 5,
    checklist: [0, 'Завести сеансы', 'Проверить лимиты', 'Опубликовать форму'],
    discussion: [['owner', 'Начнём с утренних групп. После обеда в зале идёт монтаж.']],
  },
  {
    id: 'T-108', title: 'Заказать бумагу для мастерских',
    description: 'Сравнить образцы двух плотностей. Выбрать бумагу, которая выдержит акварель и тиснение.',
    project: 'Маркет', author: 'owner', responsible: 'oleg', helpers: ['lina'], status: 'in_progress',
    priority: 'high', created: -8, due: -2, needsFile: true,
    checklist: [2, 'Получить образцы', 'Протестировать краски', 'Подтвердить тираж', 'Приложить счёт'],
    discussion: [['lina', 'Для тиснения подошла плотность 300 г/м².'], ['oleg', 'Берём её. Поставщик уточняет остаток на складе.']],
  },
  {
    id: 'T-109', title: 'Согласовать доставку стендов',
    description: 'Разнести разгрузку по времени и оставить свободным вход для участников маркета.',
    project: 'Маркет', author: 'oleg', responsible: 'lina', status: 'new', created: -1, due: 6,
  },
  {
    id: 'T-110', title: 'Провести техническую репетицию лектория',
    description: 'Пройти весь сценарий от заставки до вопросов из зала. Проверить запись с двух микрофонов и трансляцию.',
    project: 'Лекторий', author: 'owner', responsible: 'timur', partners: ['maks'], helpers: ['pavel', 'vera'],
    status: 'in_progress', priority: 'hot', created: -6, due: 1, time: '16:30',
    checklist: [2, 'Загрузить слайды', 'Пройти сценарий', 'Прослушать запись', 'Проверить резервный канал'],
    discussion: [['pavel', 'Петлички готовы. Возьму запасные батарейки.'], ['maks', 'Открыл тестовую комнату для спикеров.'], ['timur', 'Встречаемся в «Призме» за полчаса до прогона.']],
  },
  {
    id: 'T-111', parent: 'T-110', title: 'Настроить микрофоны для дискуссии',
    description: 'Выставить одинаковый уровень голоса для ведущего и двух спикеров.',
    project: 'Лекторий', author: 'timur', responsible: 'pavel', status: 'done', created: -5, due: -1, finished: -2,
    result: 'Записали тестовый фрагмент с трёх мест. Громкость выровнена.',
  },
  {
    id: 'T-112', parent: 'T-110', title: 'Настроить свет для видеозаписи',
    description: 'Убрать блики на экране и подсветить место ведущего.',
    project: 'Лекторий', author: 'timur', responsible: 'vera', status: 'in_progress', created: -3, due: 0,
    checklist: [1, 'Сохранить световую сцену', 'Проверить через камеру'],
  },
  {
    id: 'T-113', parent: 'T-110', title: 'Проверить резервную звуковую дорожку',
    description: 'Сохранить минуту записи на внешний рекордер и сравнить с основной дорожкой.',
    project: 'Лекторий', author: 'timur', responsible: 'pavel', status: 'new', created: -1, due: 1, time: '11:00',
  },
  {
    id: 'T-114', title: 'Подсветить витрины с авторскими книгами',
    description: 'Согласовать с куратором угол освещения и проверить тени от переплётов.',
    project: 'Выставка', author: 'timur', responsible: 'vera', status: 'in_progress', created: -5, due: 4,
    checklist: [1, 'Установить светильники', 'Выставить угол', 'Сверить с куратором'],
  },
  {
    id: 'T-115', title: 'Записать аудиогид для первого зала',
    description: 'Смонтировать четыре короткие главы и выровнять громкость переходов.',
    project: 'Выставка', author: 'timur', responsible: 'pavel', status: 'review', created: -8, due: 2,
    result: 'Четыре главы готовы. Общая длительность 11 минут, фоновые шумы убраны.',
  },
  {
    id: 'T-116', title: 'Запустить серию писем для гостей',
    description: 'Разделить рассылку для слушателей лекций и посетителей выставки. Проверить ссылки на программу.',
    project: 'Лекторий', author: 'owner', responsible: 'olga', partners: ['ilya'],
    status: 'in_progress', priority: 'high', created: -5, due: 2,
    checklist: [2, 'Разделить аудиторию', 'Согласовать темы', 'Проверить ссылки', 'Отправить тест'],
    discussion: [['olga', 'Сделали две темы письма для разных групп.'], ['ilya', 'Добавлю ссылку на перенос сеанса в оба варианта.']],
  },
  {
    id: 'T-117', title: 'Взять интервью у художника выставки',
    description: 'Собрать историю первой работы и попросить совет начинающим иллюстраторам.',
    project: 'Выставка', author: 'olga', responsible: 'alex', status: 'in_progress', created: -4, due: 3,
    checklist: [1, 'Подготовить вопросы', 'Записать разговор', 'Согласовать цитаты'],
  },
  {
    id: 'T-118', title: 'Согласовать программу открытия',
    description: 'Уместить приветствие, знакомство с авторами и короткую экскурсию в 45 минут.',
    project: 'Выставка', author: 'owner', responsible: 'olga', observers: ['roman'], status: 'review', created: -6, due: 0,
    result: 'Программа занимает 42 минуты. Ведущий и все четыре автора подтвердили участие.',
    discussion: [['roman', 'На переход в соседний зал нужно минимум пять минут.'], ['olga', 'Учла переход и оставила три минуты в запасе.']],
  },
  {
    id: 'T-119', title: 'Добавить электронный билет в личный кабинет',
    description: 'Показать QR-код и время сеанса на одном экране. Билет должен открываться без сети.',
    project: 'Лекторий', author: 'owner', responsible: 'maks', helpers: ['liza'], status: 'in_progress', created: -9, due: 4,
    checklist: [2, 'Сверстать билет', 'Подключить QR-код', 'Проверить офлайн-режим'],
    discussion: [['liza', 'На слабом соединении загружаем код первым.'], ['maks', 'Завтра проверим на входе вместе с волонтёрами.']],
  },
  {
    id: 'T-120', title: 'Проверить форму записи с телефона',
    description: 'Пройти путь гостя от выбора лекции до письма с подтверждением на двух размерах экрана.',
    project: 'Лекторий', author: 'maks', responsible: 'liza', status: 'in_progress', created: -2, due: 0,
    checklist: [2, 'Выбор времени', 'Ввод данных', 'Получение письма'],
  },
  {
    id: 'T-121', title: 'Настроить счётчик свободных мест',
    description: 'Обновлять остаток мест на странице лекции после подтверждения или отмены брони.',
    project: 'Лекторий', author: 'maks', responsible: 'liza', status: 'new', created: -1, due: 7, priority: 'low',
  },
  {
    id: 'T-122', title: 'Сверить расходы на монтаж',
    description: 'Разнести аренду, доставку и монтаж по площадкам. Отметить суммы, по которым ждём документы.',
    project: 'Выставка', author: 'owner', responsible: 'sofia', observers: ['oleg'], status: 'in_progress', created: -4, due: 3,
    checklist: [2, 'Аренда', 'Доставка', 'Монтаж'],
  },
  {
    id: 'T-123', title: 'Проверить смету лектория',
    description: 'Уточнить стоимость оборудования и проверить резерв на дополнительную трансляцию.',
    project: 'Лекторий', author: 'owner', responsible: 'sofia', status: 'review', created: -5, due: 1,
    result: 'Аренду второго проектора исключили. Резерв на трансляцию сохранили в пределах сметы.',
    discussion: [['owner', 'Хватит ли одного проектора для зала?'], ['sofia', 'Да, проверили с технической командой.']],
  },
  {
    id: 'T-124', title: 'Распределить смены волонтёров',
    description: 'На входе нужны два человека в каждой смене. Отдельно назначить сопровождающего для групп.',
    author: 'owner', responsible: 'maria', helpers: ['dina'], status: 'in_progress', created: -7, due: 1,
    checklist: [2, 'Собрать пожелания', 'Закрыть утреннюю смену', 'Подтвердить вечернюю смену'],
    discussion: [['dina', 'Утром будут восемь человек, двое из них могут остаться до вечера.'], ['maria', 'Тогда ставим их на встречу школьных групп.']],
  },
  {
    id: 'T-125', title: 'Провести вводную встречу для волонтёров',
    description: 'Раздать бейджи и пройти с командой путь гостя от регистрации до гардероба.',
    author: 'maria', responsible: 'dina', status: 'new', created: -1, due: 5, time: '10:00',
    checklist: [0, 'Подготовить бейджи', 'Раздать карты', 'Провести экскурсию'],
  },
  {
    id: 'T-126', title: 'Разместить участников на плане маркета',
    description: 'Составить схему на 24 стола. Керамику поставить у стены, книжные стенды — ближе ко входу.',
    project: 'Маркет', author: 'owner', responsible: 'roman', partners: ['oleg'], helpers: ['alina'],
    status: 'in_progress', priority: 'high', created: -7, due: 2,
    discussion: [['alina', 'Двое участников привозят собственные стойки.'], ['roman', 'Поставим их в торце ряда, там есть место для очереди.']],
  },
  {
    id: 'T-127', parent: 'T-126', title: 'Подтвердить размеры стендов',
    description: 'Собрать ширину и глубину каждой стойки, отметить нестандартные конструкции.',
    project: 'Маркет', author: 'roman', responsible: 'alina', status: 'done', created: -6, due: -2, finished: -3,
    result: 'Все 24 участника ответили. Две широкие стойки отметила на схеме.',
  },
  {
    id: 'T-128', parent: 'T-126', title: 'Пронумеровать места на плане',
    description: 'Добавить номера на план и подготовить таблички для участников.',
    project: 'Маркет', author: 'roman', responsible: 'alina', status: 'in_progress', created: -3, due: 1,
  },
  {
    id: 'T-129', title: 'Собрать каталог участников маркета',
    description: 'Сверить названия мастерских, подписи к снимкам и описания техник.',
    project: 'Маркет', author: 'roman', responsible: 'alina', helpers: ['alex'], status: 'in_progress', created: -10, due: -1,
    checklist: [2, 'Собрать описания', 'Проверить названия', 'Получить последние фотографии'],
    discussion: [['alex', 'Все тексты вычитаны. Не хватает двух кадров из мастерской.']],
  },
  {
    id: 'T-130', title: 'Проверить готовность площадок к открытию',
    description: 'Пройти по маршруту гостя вместе с координаторами трёх площадок и собрать последние замечания.',
    author: 'owner', responsible: 'owner', helpers: ['roman'], status: 'in_progress', priority: 'high', created: -3, due: 0, time: '18:30',
    checklist: [1, 'Студия «Бумага»', 'Зал «Призма»', 'Павильон «Маяк»'],
    discussion: [['roman', 'В студии закончили расстановку. В «Призме» сейчас проверяют свет.'], ['owner', 'Начнём обход с маркета, затем зайдём в лекторий.']],
  },
  {
    id: 'T-131', title: 'Подготовить приветствие для гостей',
    description: 'Рассказать, как связаны три площадки фестиваля, и представить кураторов программы.',
    project: 'Выставка', author: 'owner', responsible: 'owner', status: 'in_progress', created: -2, due: 3,
    checklist: [1, 'Собрать тезисы', 'Уточнить порядок выступлений', 'Провести репетицию'],
  },
  {
    id: 'T-132', title: 'Спланировать встречу по итогам фестиваля',
    description: 'Сравнить посещаемость площадок, отклики гостей и предложения партнёров для следующего сезона.',
    author: 'owner', responsible: 'owner', status: 'in_progress', priority: 'low', created: -1, due: 14,
  },
  {
    id: 'T-133', title: 'Собрать подборку работ для пресс-кита',
    description: 'Выбрать шесть иллюстраций в разных техниках и подписать имена авторов.',
    project: 'Выставка', author: 'olga', responsible: 'alex', status: 'new', created: -1, due: 7,
  },
  {
    id: 'T-134', title: 'Организовать хранение покупок гостей',
    description: 'Выделить стойку у выхода и согласовать порядок выдачи крупных покупок по номеркам.',
    project: 'Маркет', author: 'owner', responsible: 'roman', status: 'new', created: -2, due: 9,
  },
  {
    id: 'T-135', title: 'Подтвердить состав спикеров',
    description: 'Проверить названия докладов и время каждого выступления.',
    project: 'Лекторий', author: 'owner', responsible: 'olga', status: 'done', created: -12, due: -4, finished: -5,
    checklist: [3, 'Сверить доклады', 'Утвердить время', 'Получить подтверждения'],
    result: 'Все восемь спикеров подтвердили участие. Расписание передано редактору.',
  },
  {
    id: 'T-136', title: 'Забронировать оборудование для печати',
    description: 'Подтвердить аренду двух ручных прессов и доставку расходных материалов.',
    project: 'Маркет', author: 'owner', responsible: 'oleg', status: 'done', created: -11, due: -4, finished: -3,
    result: 'Оба пресса зарезервированы, доставку объединили с заказом красок.',
  },
  {
    id: 'T-137', title: 'Принять пробную печать каталога',
    description: 'Проверить цвет, порядок страниц и плотность обложки.',
    project: 'Выставка', author: 'anna', responsible: 'nika', status: 'done', created: -8, due: -1, finished: -1,
    result: 'Цветопроба принята. Подписи к работам совпадают с экспозицией.',
  },
  {
    id: 'T-138', title: 'Найти второй зал для вечерней лекции',
    description: 'Отменили поиск после переноса лекции в большой зал «Призма».',
    project: 'Лекторий', author: 'owner', responsible: 'roman', status: 'done', created: -9, due: 4, finished: -4, cancelled: true,
  },
  ...plans.map(([person, title, description, due], i): Brief => ({
    id: `T-${201 + i}`, title, description, author: person, responsible: person,
    status: 'in_progress', priority: 'low', created: -2, due,
  })),
]

const directoryId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

export function festivalWorkspace(today: string): WorkspaceDto {
  const positions = STARTER_POSITIONS.map((name, i) => ({ id: directoryId(200 + i), name }))
  const offices = venues.map(([name, address], i) => ({ id: directoryId(100 + i), name, address, divisionIds: [directoryId(i + 1)] }))
  const divisions = projects.map((name, i) => ({ id: directoryId(i + 1), name, sort: i, archivedAt: null, officeIds: [offices[i].id] }))
  const units = STARTER_UNITS.map((name, i) => ({
    id: directoryId(300 + i), name, headUserId: teams[name].lead, divisionScope: 'all' as const, divisionIds: [],
  }))
  const owner: UserDto = {
    id: 'owner', login: 'owner', firstName: 'Валерия', lastName: 'Ясная', role: 'owner', managerId: null,
    jobTitle: 'Собственник', positionId: null, unitId: null, officeId: offices[0].id,
    phone: null, email: null, lastLoginAt: null, isAdmin: true, disabled: false, avatarVersion: null,
    divisionScope: 'all', divisionIds: [], headedUnitIds: [], workSchedule: null,
  }
  const users: UserDto[] = [owner]
  for (const unit of units) {
    const team = teams[unit.name]
    for (const [id, name, title] of team.members) {
      const [firstName, lastName] = name.split(' ')
      const lead = id === team.lead
      const assigned = divisions.filter(division => festivalTasks.some(task =>
        task.project === division.name && [task.author, task.responsible, ...(task.partners ?? []), ...(task.helpers ?? []), ...(task.observers ?? [])].includes(id)))
      users.push({
        ...owner, id, login: id, firstName, lastName, role: 'member', isAdmin: false,
        managerId: lead ? owner.id : team.lead, jobTitle: title ?? team.job,
        positionId: lead ? positions.find(item => item.name === team.job)!.id : null,
        unitId: unit.id, officeId: offices[team.venue].id, headedUnitIds: lead ? [unit.id] : [],
        divisionScope: lead ? 'all' : 'selected',
        divisionIds: lead ? [] : [...new Set([divisions[team.venue].id, ...assigned.map(item => item.id)])],
      })
    }
  }
  const at = (offset: number, hour: number) => `${shiftIsoDate(today, offset)}T${String(hour).padStart(2, '0')}:00:00.000+03:00`
  const tasks = festivalTasks.map((seed): Task => {
    const children = festivalTasks.filter(item => item.parent === seed.id)
    const division = divisions.find(item => item.name === seed.project)
    const completedAt = seed.finished === undefined ? null : at(seed.finished, 16)
    const submitted = seed.status === 'review' || (completedAt && !seed.cancelled)
    const submittedAt = submitted ? at(seed.finished ?? -1, 14) : null
    return {
      id: seed.id, parentId: seed.parent ?? null, title: seed.title, description: seed.description,
      authorId: seed.author, responsibleId: seed.responsible,
      responsibleIds: [seed.responsible, ...(seed.partners ?? [])],
      coexecutorIds: seed.helpers ?? [], observerIds: seed.observers ?? [],
      divisionScope: division ? 'division' : 'company', divisionId: division?.id ?? null,
      status: seed.status, priority: seed.priority ?? 'medium', dueDate: shiftIsoDate(today, seed.due),
      dueTime: seed.time ?? null, startDate: null, cancelled: seed.cancelled ?? false,
      requiresDocument: seed.needsFile ?? false, requireResultComment: !!seed.result,
      resultComment: seed.result ?? null, lastSubmittedAt: submittedAt,
      createdAt: at(seed.created, 9), updatedAt: completedAt ?? submittedAt ?? (seed.discussion ? at(-1, 12) : at(seed.created, 11)),
      completedAt, seenAt: null, startedAt: seed.status === 'new' ? null : at(seed.created, 10),
      declinedAt: null, declineComment: null, attachmentCount: 0,
      checklist: { done: seed.checklist?.[0] ?? 0, total: seed.checklist ? seed.checklist.length - 1 : 0 },
      subtasks: { done: children.filter(item => item.status === 'done').length, total: children.length },
      commentCount: seed.discussion?.length ?? 0,
    }
  })
  return { me: { ...owner, rights: [...ADMIN_RIGHT_KEYS] }, users, positions, units, offices, divisions, tasks }
}
