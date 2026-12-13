import type { TodoStatus } from '@proma/shared'

export type TodoListView = 'all' | 'today' | 'upcoming' | 'completed' | `group:${string}`

export interface TodoViewItem {
  id: string
  status: TodoStatus
  dueAt?: number
  groupId?: string
}

export function selectVisibleTodos<T extends TodoViewItem>(
  todos: T[],
  view: TodoListView,
  todayEnd: number,
  weekEnd: number,
): T[] {
  if (view === 'all') return todos.filter((todo) => todo.status === 'open')
  if (view === 'today') return todos.filter((todo) => todo.status === 'open' && todo.dueAt !== undefined && todo.dueAt <= todayEnd)
  if (view === 'upcoming') return todos.filter((todo) => todo.status === 'open' && todo.dueAt !== undefined && todo.dueAt > todayEnd && todo.dueAt <= weekEnd)
  // 商业版的 Bot 会把放弃的清单写成 abandoned，同样属于终态，与已完成一起归入「已完成」。
  if (view === 'completed') return todos.filter((todo) => todo.status !== 'open')
  const groupId = view.slice('group:'.length)
  return todos.filter((todo) => todo.status === 'open' && todo.groupId === groupId)
}
