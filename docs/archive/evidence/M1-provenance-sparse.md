# M1 provenance 稀疏记录：全可信时不落键

**采集日期**：2026-12-02
**对应验收**：AC-DATA-12
**复现**：`node --test packages/cost-router/test/write.test.js`
**结论**：发现并修掉一个缺陷——空 `provenance` 对象曾被写成 `provenance: {}`

## 1. 判据

04-DATA §4 规则 11：

> `provenance` 只登记偏离权威来源的字段；全部可信时整个对象省略，正常行不产生额外存储。

07 的判据把它拆成两句可测的话：

1. 全部字段可信时**不写** `provenance`；
2. 行体积与「没有该字段时」一致。

第 2 句是关键：只做第 1 句的话，`provenance: {}` 也能「通过」，
但它同样产生存储开销，且让下游误以为有降级标注。

## 2. 缺陷

`src/ledger/write.js` 原写法：

```js
...(row.provenance ? { provenance: row.provenance } : {}),
```

`{}` 是真值，因此传进来一个空对象时会落成 `provenance: {}`。
`capabilities()` 读它不会出错（空映射等价于无标注），所以这个缺陷不会被功能测试发现——
只有**比字节数**才能发现。

## 3. 修复

```js
...(row.provenance && Object.keys(row.provenance).length > 0
  ? { provenance: row.provenance }
  : {}),
```

不改成 `Object.keys(...).length > 0` 的单独前置判断，是因为这里只需要决定「加不加这个键」，
提前返回或改写成可变对象反而会增加分支。

## 4. 测试

`write.test.js` 新增 4 项：

| 测试 | 断言 |
|---|---|
| 全部字段可信时整行不出现 `provenance` 键 | `'provenance' in e === false`，且 `LedgerEntry.parse` 后为 `undefined` |
| 空 `provenance` 对象等价于缺省 | 同样不落键；`JSON.stringify` 长度与无标注行**逐字节相等** |
| 有降级标注时原样落盘 | `deepEqual`，并过 schema 的 `ValueProvenance` 判别联合 |
| 落盘后的桶里没有空 `provenance` | 三行混写（无标注 / 空对象 / 有标注），逐行核对键与体积 |

第 4 项走的是 `createBucketSink` 真实路径，而不只是 `toLedgerEntry`，
因此能抓到「转换正确但写入时又补回空对象」的反向回归。

## 5. 实测

```
$ node --test packages/cost-router/test/write.test.js
ℹ tests 32
ℹ pass 32
ℹ fail 0
```

修复前该文件 31 项，其中「空 provenance 对象等价于缺省」失败：

```
AssertionError [ERR_ASSERTION]: 空对象与缺省等价（04-DATA 规则 11）
true !== false
```

## 6. 残余风险

| 风险 | 说明 |
|---|---|
| `capabilities()` 会接受空映射 | 保留。它是纯读函数，拒绝空对象会让历史行无法读取 |
| 旧数据里可能已有 `provenance: {}` | 本项目尚未写真实 storage，不存在存量；将来若有，读取侧等价处理，不需要迁移 |
