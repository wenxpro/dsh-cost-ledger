# Q-9 历史回填可读性取证

> 目的：回答 **Q-9**——历史会话能否按需读取，且不改变日志。
> 日期：2026-12-01 · 宿主 `dsh@0.2.2-rc.5`
> 判据（见 [07-ACCEPTANCE](../../07-ACCEPTANCE.md)）：能按会话列举带 usage 的 `assistant/message`，且不改变日志。

## 1. 结论

**Q-9 通过。**

8 个历史会话、5530 个事件全部成功读取，零错误；读取前后 `revision` 完全一致，证明日志未被修改。

| 项 | 结果 |
|---|---|
| 可枚举会话 | ✅ `persistence.list()` 返回 27 个 |
| 可读取历史 | ✅ 8/8 成功，0 错误 |
| 带 usage 的消息可识别 | ✅ 661 / 663 |
| 日志未被改变 | ✅ 每个会话 `revision` 前后一致 |

## 2. 方法

探针：[packages/q9-probe](../../../packages/q9-probe)。

1. `ctx.sessionPersistence.list()` 枚举已存会话，取快照的 `header.id`。
2. 对每个会话：`persistence.stat(id)` 记录读取前的 `revision`。
3. `readColdSessionLog(persistence, id)` 读取完整日志。
4. 统计 `type === 'assistant/message'` 且 `data.usage` 存在的事件。
5. 再次 `stat(id)`，比对 `revision` 是否变化。

`readColdSessionLog` 的契约（`dsh-session-query/lib/types/cold-read.d.ts`）明确写着：

> Read one complete stored session log **without taking ownership or mutating storage**

它内部开读句柄、读连续日志、关句柄，并对中断的最后一回合补上内存态的 closer——**不写回**。

## 3. 原始数据

| 会话 | 事件 | 消息 | 带 usage | revision 未变 |
|---|---|---|---|---|
| `04cf4006` | 610 | 82 | 82 | ✅ |
| `12b096f4` | 1474 | 157 | 157 | ✅ |
| `9465bc61` | 434 | 43 | 43 | ✅ |
| `98b21ead` | 96 | 11 | 11 | ✅ |
| `99532254` | 164 | 23 | 23 | ✅ |
| `cae8dbea` | 1917 | 241 | 240 | ✅ |
| `d8269b10` | 816 | 105 | 104 | ✅ |
| `0501f4a5` | 19 | 1 | 1 | ✅ |
| **合计** | **5530** | **663** | **661** | **8/8** |

只有 2 条消息缺 usage，与 [Q-2](M0-q2-estimate-accuracy.md) 观测到的 0.3% 缺失率一致。

枚举到的会话总数是 27，本次只读了前 8 个——读取成本与会话长度线性相关，最大的一个 1917 事件也在秒级完成。

## 4. 对设计的影响

### 回填路径确定为 `readColdSessionLog`

[03 §1](../../03-INTERFACE.md#1-宿主接缝注册表) 里这条接缝原标「待核，走持久化读句柄还是 `session-query`，未定」。现在确定：

- **用 `readColdSessionLog`**，不用手写 `open(id, 'read')` + `handle.read()`
- 理由：它已经把「补齐中断回合的虚拟 closer」这件事做了，手写会漏掉这个边界；且它的契约明确承诺不改存储

### 不需要独占会话

`readColdSessionLog` 在别人持有写句柄时也能读（`open` 的 `read` 访问「never takes ownership and works while another handle holds write ownership」）。这意味着回填可以在会话进行中跑，不会打断用户。

### 幂等键可用

事件信封的 `seq` 在读取结果里保持原值，与在线写入共用 `(sessionId, seq)` 即可去重。

## 5. 未覆盖

- **未测超大会话**。最大样本 1917 事件；如果存在十万级事件的会话，读取可能需要注意内存。`readColdSessionLog` 一次性返回全部事件，没有分页参数——这是潜在限制，M1 实现时若遇到应在 runbook 记一条。
- **未测并发写入时读取**。本次读取的都是已结束的会话。契约说支持，但没有实测。
- **未测会话格式版本不兼容**。`SessionFormatUnsupportedError` 存在，但本机所有会话都是当前版本。

## 6. 复现

```sh
# 探针已接入 spike profile
COMMANDCODE_API_KEY=$(security find-generic-password -s dsh-commandcode -a "$USER" -w) \
  dsh --profile spike --patch scripts/spike-providers.patch.yml "ok"

# 结果在 .spike/q9-backfill.jsonl
```

`config.limit` 控制读取会话数（当前 8）。
