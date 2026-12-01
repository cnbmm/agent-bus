/**
 * 幂等键与标识生成。
 * 蓝图 3.6：消息与任务均带唯一 id，重复投递按 id 去重即可安全忽略。
 */
import crypto from 'node:crypto';

/** 生成带前缀的唯一 id，形如 msg_1a2b3c4d5e6f7a8b。 */
export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

/** 生成消息 id。 */
export const newMessageId = () => newId('msg');

/** 生成任务 id。 */
export const newTaskId = () => newId('task');

/** 生成生成任务 id。 */
export const newJobId = () => newId('job');

/** 计算内容 sha256（十六进制小写）。 */
export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 校验 sha256 字符串格式。 */
export function isValidSha256(s) {
  return typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);
}

/** 当前时间的 ISO-8601 字符串。 */
export const nowIso = () => new Date().toISOString();
