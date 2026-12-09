/**
 * planning schema v10 的调色板归一化映射。
 *
 * 商业版 0.23.x 把分组颜色从旧的高饱和色板换成柔和色板，并通过 user_version = 10
 * 一次性改写入库值。Dev 与商业版共享 ~/.proma/planning.db：如果 Dev 不跟进这一步，
 * 遇到已被商业版升级的数据库就会因 user_version 超前而拒绝打开。
 *
 * 映射只作用于 planning_groups / calendar_groups 的 color 列，比较时大小写不敏感。
 * 表结构在 v10 没有变化，因此该迁移可安全重复执行。
 */
export interface PlanningPaletteV10Entry {
  /** v9 及更早版本写入数据库的旧色值。 */
  legacy: string
  /** v10 起使用的色值。 */
  color: string
  /** 界面展示名称；迁移本身不使用。 */
  name: string
}

export const PLANNING_PALETTE_V10: PlanningPaletteV10Entry[] = [
  { legacy: '#2563eb', color: '#8dc5ef', name: '晴空蓝' },
  { legacy: '#7c3aed', color: '#baa3e8', name: '葡萄紫' },
  { legacy: '#db2777', color: '#f2a0b6', name: '蜜桃粉' },
  { legacy: '#dc2626', color: '#f3ac85', name: '杏橙' },
  { legacy: '#d97706', color: '#edc967', name: '芒果黄' },
  { legacy: '#059669', color: '#abd18a', name: '开心果绿' },
  { legacy: '#0891b2', color: '#81cfc2', name: '薄荷青' },
]
