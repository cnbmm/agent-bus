/**
 * 协议常量 —— 严格对齐蓝图第 3、4 章。
 * 这些枚举是唯一事实源，工具层与 Skill 文档都引用此处语义。
 */

/** 消息类型（蓝图 3.3）。 */
export const MESSAGE_TYPES = Object.freeze([
  'handoff.request',
  'handoff.result',
  'status.update',
  'note',
  'ack',
]);

/** 任务状态机取值（蓝图 3.4）。 */
export const TASK_STATES = Object.freeze([
  'open',
  'claimed',
  'in_progress',
  'done',
  'failed',
  'cancelled',
]);

/** 终态：不再变更。 */
export const TERMINAL_STATES = Object.freeze(['done', 'failed', 'cancelled']);

/**
 * 状态机允许的迁移（蓝图 3.4）：
 *   open → claimed → in_progress → done
 *   任一进行态可转 failed
 *   open/claimed/in_progress 可转 cancelled
 *   终态不再变更
 */
export const STATE_TRANSITIONS = Object.freeze({
  open: ['claimed', 'in_progress', 'failed', 'cancelled'],
  claimed: ['in_progress', 'done', 'failed', 'cancelled'],
  in_progress: ['done', 'failed', 'cancelled'],
  done: [],
  failed: [],
  cancelled: [],
});

/** 任务卡必填字段（蓝图 3.4）。 */
export const TASK_REQUIRED_FIELDS = Object.freeze([
  'id',
  'title',
  'status',
  'created_by',
  'inputs',
  'expected_outputs',
  'acceptance_criteria',
]);

/** 消息信封必填字段（蓝图 3.2）。 */
export const ENVELOPE_REQUIRED_FIELDS = Object.freeze([
  'id',
  'ts',
  'from',
  'to',
  'type',
  'payload',
]);

/** 能力矩阵（get_manifest 返回，蓝图 4.1）。 */
export const TOOL_MATRIX = Object.freeze([
  { domain: 'A', name: 'whoami', description: '返回本端身份与能力清单' },
  { domain: 'A', name: 'get_manifest', description: '返回协议版本与能力矩阵' },
  { domain: 'B', name: 'post_message', description: '投递一条消息到总线' },
  { domain: 'B', name: 'read_messages', description: '按游标增量读取消息' },
  { domain: 'B', name: 'ack_message', description: '确认已处理某消息' },
  { domain: 'C', name: 'put_file', description: '上传文件并返回直链与校验和' },
  { domain: 'C', name: 'get_file', description: '获取文件下载直链' },
  { domain: 'C', name: 'list_files', description: '列出某任务下的文件' },
  { domain: 'C', name: 'delete_file', description: '删除文件（破坏性，需确认）' },
  { domain: 'D', name: 'create_task', description: '创建任务卡' },
  { domain: 'D', name: 'list_tasks', description: '列出任务' },
  { domain: 'D', name: 'get_task', description: '读取任务详情' },
  { domain: 'D', name: 'claim_task', description: '认领任务' },
  { domain: 'D', name: 'update_task', description: '更新任务状态或字段' },
  { domain: 'D', name: 'submit_result', description: '提交产物' },
  { domain: 'D', name: 'cancel_task', description: '取消任务' },
  { domain: 'E', name: 'generate_image', description: '发起图片生成' },
  { domain: 'E', name: 'generate_video', description: '发起视频生成' },
  { domain: 'E', name: 'get_generation_status', description: '查询生成进度' },
]);

/** 判断状态迁移是否合法。 */
export function canTransition(from, to) {
  const allowed = STATE_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export const isTerminal = (s) => TERMINAL_STATES.includes(s);
