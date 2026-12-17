# M1 domain 版本兼容：真实 backend 集成

**采集日期**：2026-12-02
**对应验收**：AC-COMPAT-01
**复现**：`node --test packages/cost-router/test/compat-integration.test.js`
**结论**：三条判据用真实 JSON backend 验到；per-record 的高版本行为与直觉不同

## 1. 与既有证据的关系

`M1-compat-versioning.md` 只做到**契约层**（`defineDomain` 的声明规则）。
本份补上**集成层**：用真实 `JsonStorageBackend` + `DomainFacility` 跑完整加载路径。

两份不重复：

| 层 | 验什么 | 文件 |
|---|---|---|
| 契约 | `version` / `compatibleVersions` 的声明规则、宿主拒绝非法声明 | `M1-compat-versioning.md` |
| 集成 | 磁盘上有旧/高版本数据时，`open()` 的实际行为 | 本文件 |

## 2. 三条判据

| 判据 | 结果 |
|---|---|
| 已登记旧版本可读 | ✅ `compatibleVersions: [1]` 时 v1 记录可读 |
| 不被重写 | ✅ 读后磁盘版本戳仍是 `1`；写入新记录用当前版本 `2` |
| 更高版本被拒绝 | ⚠ **取决于布局**（见 §3） |

## 3. per-record 的高版本是「静默屏蔽」，不是报错

契约（`dsh-storage/lib/types/backend.d.ts:31-33`）：

> Backends with a unit-wide stamp reject an existing version outside
> `descriptor.version` and `compatibleVersions` with `version-mismatch`;
> **document-based per-record layouts read an unaccepted document as absent.**

实测：

```
① 旧版本可读: {"id":"a"}
① 未重写（磁盘仍是 version:1）: true
② 打开成功但高版本文档不可见: ["a"]
   低版本仍在: true | 高版本被屏蔽: true
③ single 布局高版本被拒绝: version-mismatch
```

`cost_router` 是 **per-record** 布局（ADR-0013），所以对它是「屏蔽」而非「拒绝」。
这不是缺陷，是宿主的设计：单条坏记录不该炸掉整个单元。

**但这意味着一个真实风险**：如果将来有人写了 v2 格式的记录，当前代码会
**安静地看不到它**，不会报错。测试里专门断言了「文件仍在，只是读不到」，
避免有人把它误当成「数据被删了」而去修删除逻辑。

## 4. 一处必须说清的取舍：测试依赖宿主包

集成测试需要 `@deepseek-ai/dsh-storage-json`，而它：

- 不在本仓库 `package.json` 里；
- registry 上只有 `0.0.1-rc.1`（与宿主的 `0.2.2-rc.5` 不同代）。

把它加进 `dependencies` 会制造版本分裂。因此测试按优先级解析：

```
1. 本包自己的 node_modules
2. $DSH_HOME/profiles/node_modules
3. 当前工作目录的 node_modules
```

**找不到就整组显式 SKIP**：

```
$ HOME=/nonexistent DSH_HOME=/nonexistent node --test test/compat-integration.test.js
ℹ tests 11
ℹ skipped 11
```

一条说明 + 10 条用例全部跳过，0 失败。**不静默通过**——那会让「没跑」
看起来像「跑过了」。本地开发环境能解析到包，所以 10 项实际执行。

## 5. 覆盖

`compat-integration.test.js` 10 项：

| 组 | 内容 |
|---|---|
| 旧版本可读 | `compatibleVersions` 内可读；读后磁盘未重写；写新记录只改那一条；最小旧行能被当前 schema 解析 |
| per-record 高版本 | 被屏蔽但文件仍在（断言文件存在且版本戳未变） |
| single 布局 | 高版本报 `version-mismatch`；兼容版本可读 |
| 记录形状 | 默认 `invalidRecords` 拒绝整个 open；`backup-and-skip` 时坏记录移走、好记录保留 |

## 6. `cost_router` 域本身的实测

测试用同形状的探针域（`compat_probe`），另有一次直接对真域的探针：

```
打开成功 | 版本: 1 | 表: buckets,snapshots,sessions,audit
buckets 写入并读回: {"hour":"2026120219","sealed":false,"entries":[]}
audit 写入并读回: {"month":"202612","entries":[]}
```

四张表都能在真实 JSON backend 上打开、写入、读回。

## 7. 尚未覆盖

| 项 | 说明 |
|---|---|
| 四张表全部字段往返 | 只验了空桶与空审计；`LedgerEntry` / `PriceSnapshot` / `SessionProfile` 的完整记录未逐个过 backend |
| 真实升级路径 | 从 v1 升到 v2 需要真的改 schema 并写迁移函数，当前没有 v2 |
| 旧快照（`formatVersion: 1`）降级转换 | 04 §6 要求的 `substituted` 路径未实现 |
