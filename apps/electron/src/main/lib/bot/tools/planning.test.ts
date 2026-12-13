import { describe, expect, test } from 'bun:test'
import type { CalendarEvent, Todo } from '@proma/shared'
import { createPlanningTools, PLANNING_TOOL_NAMES, type BotPlanningAccess, type BotPlanningHost, type BotPlanningStore } from './planning'

interface FakeState {
  todos: Todo[]
  events: CalendarEvent[]
  changes: string[][]
  clock: number
}

function todo(id: string, patch: Partial<Todo> = {}): Todo {
  return { id, title: `任务 ${id}`, status: 'open', priority: 'medium', tags: [], reminders: [], sessionLinks: [], createdAt: 1, updatedAt: 1, ...patch } as Todo
}

function event(id: string, patch: Partial<CalendarEvent> = {}): CalendarEvent {
  return { id, title: `日程 ${id}`, startAt: 10_000, allDay: false, tags: [], reminders: [], createdAt: 1, updatedAt: 1, ...patch } as CalendarEvent
}

function fakeHost(access: BotPlanningAccess, seed: { todos?: Todo[], events?: CalendarEvent[] } = {}): { host: BotPlanningHost, state: FakeState } {
  const state: FakeState = { todos: seed.todos ?? [], events: seed.events ?? [], changes: [], clock: 1_000 }
  const store: BotPlanningStore = {
    getTodo: (id) => state.todos.find((item) => item.id === id),
    listTodos: (query) => state.todos.filter((item) => (query.status === undefined || item.status === query.status)
      && (query.dueBefore === undefined || (item.dueAt !== undefined && item.dueAt <= query.dueBefore))),
    createTodo: (input) => {
      state.clock += 1
      const item = todo(`todo-${state.todos.length + 1}`, { ...input, createdAt: state.clock, updatedAt: state.clock })
      state.todos.push(item)
      return item
    },
    updateTodo: (input) => {
      const item = state.todos.find((candidate) => candidate.id === input.id)
      if (!item) return undefined
      if (input.title !== undefined) item.title = input.title
      if (input.status !== undefined) item.status = input.status
      if (input.priority !== undefined) item.priority = input.priority
      if (input.dueAt !== undefined) item.dueAt = input.dueAt === null ? undefined : input.dueAt
      state.clock += 1
      item.updatedAt = state.clock
      return item
    },
    deleteTodo: (id) => {
      const index = state.todos.findIndex((item) => item.id === id)
      if (index < 0) return false
      state.todos.splice(index, 1)
      return true
    },
    getCalendarEvent: (id) => state.events.find((item) => item.id === id),
    listCalendarEvents: (query) => state.events.filter((item) => (query.from === undefined || (item.endAt ?? item.startAt) > query.from)
      && (query.to === undefined || item.startAt < query.to)),
    createCalendarEvent: (input) => {
      state.clock += 1
      const item = event(`event-${state.events.length + 1}`, { ...input, createdAt: state.clock, updatedAt: state.clock })
      state.events.push(item)
      return item
    },
    updateCalendarEvent: (input) => {
      const item = state.events.find((candidate) => candidate.id === input.id)
      if (!item) return undefined
      if (input.title !== undefined) item.title = input.title
      if (input.startAt !== undefined) item.startAt = input.startAt
      if (input.endAt !== undefined) item.endAt = input.endAt === null ? undefined : input.endAt
      state.clock += 1
      item.updatedAt = state.clock
      return item
    },
    deleteCalendarEvent: (id) => {
      const index = state.events.findIndex((item) => item.id === id)
      if (index < 0) return false
      state.events.splice(index, 1)
      return true
    },
  }
  return {
    state,
    host: { store, settings: () => access, changed: (resources) => state.changes.push([...resources]) },
  }
}

type Tool = ReturnType<typeof createPlanningTools>[number]

function tool(tools: Tool[], name: string): Tool {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`缺少工具 ${name}`)
  return found
}

/** 运行时只用到前三个参数，SDK 类型里的后两个可选上下文这里不需要。 */
interface CallableTool {
  execute(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}

async function run(target: Tool, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const output = await (target as unknown as CallableTool).execute('call-1', args, new AbortController().signal) as { content: Array<{ text: string }>, details: Record<string, unknown> }
  return JSON.parse(output.content[0]!.text) as Record<string, unknown>
}

describe('Bot 清单与日程工具', () => {
  test('Given 两个开关都关 When 生成工具 Then 不注册任何 planning 工具', () => {
    const { host } = fakeHost({ todosEnabled: false, calendarEnabled: false })
    expect(createPlanningTools(host)).toEqual([])
  })

  test('Given 只开清单 When 生成工具 Then 只有查询与管理清单', () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: false })
    const names = createPlanningTools(host).map((item) => item.name)
    expect(names).toEqual([PLANNING_TOOL_NAMES[0], PLANNING_TOOL_NAMES[1]])
  })

  test('Given 查询时关键词与状态 When 执行 Then 只返回匹配项并带引用', async () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: true }, {
      todos: [todo('a', { title: '写周报' }), todo('b', { title: '写月报', status: 'completed' }), todo('c', { title: '买牛奶' })],
    })
    const result = await run(tool(createPlanningTools(host), 'planning_query'), { type: 'todo', keyword: '写', status: 'open' })
    expect(result.total).toBe(1)
    expect((result.items as Array<{ id: string }>).map((item) => item.id)).toEqual(['a'])
  })
})

describe('Bot 管理清单', () => {
  test('Given 创建清单 When 只传日期 When 执行 Then 截止时间落在当天 23:59:59.999 并广播', async () => {
    const { host, state } = fakeHost({ todosEnabled: true, calendarEnabled: true })
    const result = await run(tool(createPlanningTools(host), 'planning_todo'), { action: 'create', title: '交房租', dueAt: '2026-12-20' })
    const item = state.todos[0]!
    expect(item.dueAt).toBe(new Date('2026-12-20T23:59').setSeconds(59, 999))
    expect((result.items as Array<{ id: string }>)[0]!.id).toBe(item.id)
    expect(state.changes[0]).toEqual(['todos', 'reminders'])
  })

  test('Given 缺少 expectedUpdatedAt When 更新 Then 拒绝并要求重新查询', async () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: true }, { todos: [todo('a')] })
      expect(run(tool(createPlanningTools(host), 'planning_todo'), { action: 'update', id: 'a', title: '新标题', expectedUpdatedAt: 99 }))
      .rejects.toThrow('事项已更新')
  })

  test('Given 版本一致 When 放弃清单 Then 写入 abandoned', async () => {
    const { host, state } = fakeHost({ todosEnabled: true, calendarEnabled: true }, { todos: [todo('a')] })
    await run(tool(createPlanningTools(host), 'planning_todo'), { action: 'update', id: 'a', status: 'abandoned', expectedUpdatedAt: 1 })
    expect(state.todos[0]!.status).toBe('abandoned')
  })

  test('Given 系统来源只读 When 修改 Then 提示去桌面端处理', async () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: true }, {
      todos: [todo('a', { nativeOrigin: { connectionId: 'c', targetTitle: '提醒事项', sourceTitle: '系统', canWrite: true } })],
    })
    expect(run(tool(createPlanningTools(host), 'planning_todo'), { action: 'update', id: 'a', title: 'x', expectedUpdatedAt: 1 }))
      .rejects.toThrow('桌面端')
  })

  test('Given 开关被关掉 When 调用 Then 拒绝执行', async () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: true }, { todos: [todo('a')] })
    const tools = createPlanningTools(host)
    const mutable = host.settings as () => BotPlanningAccess
    expect(mutable).toBeDefined()
    ;(host as { settings: () => BotPlanningAccess }).settings = () => ({ todosEnabled: false, calendarEnabled: false })
    expect(run(tool(tools, 'planning_todo'), { action: 'create', title: 'x' })).rejects.toThrow('已关闭')
  })
})

describe('Bot 管理日程', () => {
  test('Given 时间段冲突 When 创建且未允许重叠 Then 不保存并返回冲突项', async () => {
    const start = new Date('2026-12-20T10:00').getTime()
    const { host, state } = fakeHost({ todosEnabled: true, calendarEnabled: true }, {
      events: [event('busy', { startAt: start, endAt: start + 3_600_000 })],
    })
    const result = await run(tool(createPlanningTools(host), 'planning_calendar'), {
      action: 'create', title: '评审', startAt: '2026-12-20T10:30',
    })
    expect(result.saved).toBe(false)
    expect((result.items as Array<{ id: string }>).map((item) => item.id)).toEqual(['busy'])
    expect(state.events).toHaveLength(1)
  })

  test('Given 用户确认要重叠 When allowOverlap Then 保存成功', async () => {
    const start = new Date('2026-12-20T10:00').getTime()
    const { host, state } = fakeHost({ todosEnabled: true, calendarEnabled: true }, {
      events: [event('busy', { startAt: start, endAt: start + 3_600_000 })],
    })
    const result = await run(tool(createPlanningTools(host), 'planning_calendar'), {
      action: 'create', title: '评审', startAt: '2026-12-20T10:30', allowOverlap: true,
    })
    expect(result.saved).toBe(true)
    expect(state.events).toHaveLength(2)
  })

  test('Given 只改开始时间 When 更新 Then 保留原时长', async () => {
    const start = new Date('2026-12-20T10:00').getTime()
    const { host, state } = fakeHost({ todosEnabled: true, calendarEnabled: true }, {
      events: [event('a', { startAt: start, endAt: start + 3_600_000, title: '评审' })],
    })
    await run(tool(createPlanningTools(host), 'planning_calendar'), {
      action: 'update', id: 'a', startAt: '2026-12-20T14:00', expectedUpdatedAt: 1, allowOverlap: true,
    })
    expect(state.events[0]!.startAt).toBe(new Date('2026-12-20T14:00').getTime())
    expect(state.events[0]!.endAt).toBe(new Date('2026-12-20T15:00').getTime())
  })

  test('Given 关联清单不存在 When 创建日程 Then 报错', async () => {
    const { host } = fakeHost({ todosEnabled: true, calendarEnabled: true })
    expect(run(tool(createPlanningTools(host), 'planning_calendar'), {
      action: 'create', title: 'x', startAt: '2026-12-20T10:00', todoId: 'missing',
    })).rejects.toThrow('关联清单不存在')
  })
})
